// ── Legwork tiles — path network loading ─────────────
// Pre-cached city tiles (primary) + live Overpass queries (fallback) build up
// state.graph, state.pathFeatures, state.pathLayer. resetGraphIfCityChanged
// wipes them when the user teleports to a different city.
// Globals consumed (defined elsewhere):
//   routing.js — nodeKey, haversine, dijkstra, closestNode, routingProfile,
//                compactToGeoJSON, osmToGeoJSON, poiFromOsmElement, onewayEdgeCosts,
//                PackedGraph, quantise6
//   storage.js — cacheGet, cacheSet, cachePruneStale, PATHS_TTL
//   app.js     — state, showBanner, showBannerWithRetry, fetchWithTimeout, escapeText,
//                track, _routeGen
//   external   — L (Leaflet)

// Pre-baked tiles live in the separate legwork-tiles repo (keeps this repo light).
// Same origin (fractionasian.github.io), so no CORS. Source: github.com/fractionasian/legwork-tiles
var TILES_BASE = "https://fractionasian.github.io/legwork-tiles/";
// Layer 2 shared cache (Cloudflare Worker). On an IDB miss, loadPaths fetches
// the path graph from here; if the Worker is unreachable it falls through to a
// direct Overpass POST (Layer 3), so this is strictly additive — never a
// regression. Swap the subdomain to the real deployed Worker at deploy time.
var WORKER_BASE = "https://legwork-tiles.peterbnguyen.workers.dev";
var _manifest = null;
var _manifestFetchedAt = 0;
var MANIFEST_TTL = 30 * 60 * 1000; // 30 min — re-fetch so a server-side tile rebuild is picked up mid-session

async function fetchManifest() {
    if (_manifest && Date.now() - _manifestFetchedAt < MANIFEST_TTL) return _manifest;
    try {
        var resp = await fetchWithTimeout(TILES_BASE + "manifest.json", null, 10000);
        if (!resp.ok) return _manifest; // keep any stale copy rather than nulling on a transient failure
        _manifest = await resp.json();
        _manifestFetchedAt = Date.now();
        // Sweep stale cache rows once per manifest version: tile entries are
        // keyed with the version baked in, and nothing else ever deletes
        // them — a rebuild orphaned every cached tile (~7 MB per city
        // visited), forever, until QuotaExceededError. Fire-and-forget.
        if (_manifest && _manifest.version && _manifest.version !== _lastPrunedVersion) {
            _lastPrunedVersion = _manifest.version;
            cachePruneStale(_manifest.version).then(function (n) {
                if (n > 0) console.log("Pruned " + n + " stale cache entries");
            }).catch(function () {});
        }
        return _manifest;
    } catch (e) { return _manifest; }
}
var _lastPrunedVersion = null;

function findCityForLocation(manifest, lat, lon) {
    if (!manifest || !manifest.cities) return null;
    var ids = Object.keys(manifest.cities);
    for (var i = 0; i < ids.length; i++) {
        var city = manifest.cities[ids[i]];
        var b = city.bounds; // [south, west, north, east]
        if (lat >= b[0] && lat <= b[2] && lon >= b[1] && lon <= b[3]) {
            return { id: ids[i], city: city };
        }
    }
    return null;
}

async function isInTiledCity(lat, lon) {
    var manifest = await fetchManifest();
    return !!(manifest && findCityForLocation(manifest, lat, lon));
}

function tilesInRadius(city, lat, lon, radiusKm) {
    var radiusDeg = radiusKm / 111; // rough km-to-degrees
    var selected = [];
    for (var i = 0; i < city.tiles.length; i++) {
        var t = city.tiles[i];
        var b = t.bounds; // [south, west, north, east]
        var tCenterLat = (b[0] + b[2]) / 2;
        var tCenterLon = (b[1] + b[3]) / 2;
        var dlat = tCenterLat - lat;
        var dlon = (tCenterLon - lon) * Math.cos(lat * Math.PI / 180);
        var dist = Math.sqrt(dlat * dlat + dlon * dlon);
        if (dist < radiusDeg) selected.push(t);
    }
    return selected;
}

// In-memory record of tile payloads already merged into the live graph.
// loadTilesInViewport refires on every pan (500 ms moveend debounce) with
// mostly the same tiles; without this memo each pan re-read multi-MB payloads
// out of IndexedDB on the main thread only for applyPaths to discard every
// feature as already-seen. Cleared on graph reset (city change).
var _appliedTiles = {};

// Apply cached tiles immediately, fetch missing ones in parallel, update banner.
async function loadTilesFromList(cityId, manifestVersion, tiles, opts) {
    var toFetch = [];
    var cachedCount = 0;
    var lookups = [];
    for (var i = 0; i < tiles.length; i++) {
        var key = "tile:" + cityId + ":" + tiles[i].file + ":" + manifestVersion;
        if (_appliedTiles[key]) { cachedCount++; continue; } // already in the graph
        lookups.push({ tile: tiles[i], key: key });
    }
    // Parallel IDB reads — the old per-tile await serialised up to 40
    // transactions per viewport change.
    var results = await Promise.all(lookups.map(function (l) { return cacheGet(l.key); }));
    for (var j = 0; j < lookups.length; j++) {
        if (results[j]) {
            applyPaths(results[j], { skipRender: true });
            _appliedTiles[lookups[j].key] = true;
            cachedCount++;
        } else {
            toFetch.push(lookups[j].tile);
        }
    }

    if (toFetch.length === 0) return { fetched: 0, cached: cachedCount, failed: 0 };

    if (opts && opts.banner !== false) {
        var suburbs = [];
        for (var k = 0; k < toFetch.length; k++) {
            for (var s = 0; s < toFetch[k].suburbs.length; s++) {
                if (suburbs.indexOf(toFetch[k].suburbs[s]) === -1) suburbs.push(toFetch[k].suburbs[s]);
            }
        }
        var trimmed = suburbs.length > 5 ? suburbs.slice(0, 5).join(", ") + "..." : suburbs.join(", ");
        showBanner("Loading " + trimmed + "...", "loading");
    }

    var loaded = 0;
    var failed = 0;
    var total = toFetch.length;
    var showProgress = opts && opts.progress;
    function fetchTile(tile) {
        // ?v= makes each build a distinct URL. Without it the service worker's
        // stale-first tile cache answered a post-rebuild fetch with the OLD
        // file, which was then stored in IndexedDB under the NEW version key
        // and kept until the next rebuild.
        var url = TILES_BASE + "tiles/" + cityId + "/" + tile.file + "?v=" + encodeURIComponent(manifestVersion);
        return fetchWithTimeout(url, null, 15000).then(function (resp) {
            if (!resp.ok) throw new Error("HTTP " + resp.status);
            return resp.json();
        }).then(function (data) {
            // compactToGeoJSON now accepts both v1 (Array) and v2 ({v,features,nodeAttrs}) tile formats.
            var geojson = compactToGeoJSON(data);
            applyPaths(geojson, { skipRender: true });
            var cacheKey = "tile:" + cityId + ":" + tile.file + ":" + manifestVersion;
            _appliedTiles[cacheKey] = true;
            cacheSet(cacheKey, geojson);
            loaded++;
            if (showProgress && loaded < total) {
                showBanner("Loaded " + loaded + "/" + total + " areas...", "loading");
            }
        });
    }
    // One retry per failed tile. A tile that silently failed used to leave a
    // hole in the graph (odd detours, no message) while the load still
    // reported success, because any one tile loading counted as done.
    var promises = toFetch.map(function (tile) {
        return fetchTile(tile).catch(function (e) {
            console.warn("Tile fetch failed, retrying: " + tile.file, e.message);
            return new Promise(function (r) { setTimeout(r, TILE_RETRY_MS); }).then(function () {
                return fetchTile(tile);
            }).catch(function (e2) {
                failed++;
                console.warn("Tile fetch failed: " + tile.file, e2.message);
            });
        });
    });

    await Promise.all(promises);
    return { fetched: loaded, cached: cachedCount, failed: failed };
}

var TILE_RETRY_MS = 1500;

// radiusKm (optional, default 5): the loop chip asks for more ground before a long
// loop (loopGroundKm in routing.js). Tiles already in the graph cost nothing.
async function loadTilesForLocation(lat, lon, radiusKm) {
    var manifest = await fetchManifest();
    if (!manifest) return false;

    var match = findCityForLocation(manifest, lat, lon);
    if (!match) return false;

    var tiles = tilesInRadius(match.city, lat, lon, radiusKm || 5);
    if (tiles.length === 0) return false;

    var result = await loadTilesFromList(match.id, manifest.version, tiles, { progress: true });
    // Some tiles loaded but others failed even after a retry: route on what
    // loaded, but say so, since the gaps show up as odd detours.
    if (result.failed > 0 && result.fetched + result.cached > 0) {
        showBanner("Some nearby paths didn't load, so routes here may detour. Check your connection and reload to try again.");
    } else {
        showBanner("");
    }
    console.log("Loaded " + result.fetched + "/" + tiles.length + " tiles for " + match.city.name +
        " (" + result.cached + " from cache)");
    // 0 fetched + 0 cached = every tile fetch failed (offline, tile host down).
    // Reporting success here suppressed the Overpass fallback and made
    // downstream routing blame geography ("No path nearby") for a network
    // failure.
    return result.fetched + result.cached > 0;
}

async function loadTilesInViewport() {
    var manifest = await fetchManifest();
    if (!manifest || !state.map) return;

    var bounds = state.map.getBounds();
    var center = bounds.getCenter();
    var match = findCityForLocation(manifest, center.lat, center.lng);
    if (!match) return;

    var city = match.city;
    var south = bounds.getSouth(), north = bounds.getNorth();
    var west = bounds.getWest(), east = bounds.getEast();

    var candidates = [];
    for (var i = 0; i < city.tiles.length; i++) {
        var tb = city.tiles[i].bounds; // [south, west, north, east]
        if (tb[2] < south || tb[0] > north || tb[3] < west || tb[1] > east) continue;
        // The 40-tile cap budgets NEW work only. Counting already-applied
        // tiles meant a zoomed-out viewport with >40 intersecting tiles
        // loaded the same first 40 on every moveend and never reached the
        // rest.
        if (_appliedTiles["tile:" + match.id + ":" + city.tiles[i].file + ":" + manifest.version]) continue;
        candidates.push(city.tiles[i]);
        if (candidates.length >= 40) break; // cap per viewport-change event
    }
    if (candidates.length === 0) return;

    var result = await loadTilesFromList(match.id, manifest.version, candidates, {});
    var bannerEl = document.getElementById("info-banner");
    if (bannerEl.dataset.type === "loading") showBanner("");
    if (result.fetched > 0) console.log("Viewport preloaded " + result.fetched + " tiles");
}

async function loadTilesOrPaths(lat, lon, opts) {
    var tilesLoaded = await loadTilesForLocation(lat, lon);
    if (tilesLoaded) return true;
    return await loadPaths(lat, lon, opts); // boolean — false if all retries exhausted
}

// Clear the routing graph + cached path features when the user teleports to a
// new city (via search, locate, or saved-route restore). Without this the graph
// accumulates every city the user has touched in one session and both memory
// and rendered overlay grow unbounded.
var _currentCityId = null;
async function resetGraphIfCityChanged(lat, lon) {
    var manifest = await fetchManifest();
    if (!manifest) return;
    var match = findCityForLocation(manifest, lat, lon);
    // Unknown locations get a coarse 0.5° bucket id (same bucketing as the
    // telemetry below) instead of null — with null, moving between two
    // UNTILED towns compared null === null and never reset, accumulating both
    // towns' graphs and re-creating exactly the cross-town gap-fill surface
    // this function exists to prevent.
    var newId = match ? match.id
        : "unknown:" + (Math.round(lat * 2) / 2).toFixed(1) + "," + (Math.round(lon * 2) / 2).toFixed(1);
    if (newId === _currentCityId) return;
    _currentCityId = newId;
    // Warm the suburb polygons for the city the user just entered, so the
    // synchronous lookup in route-built has them by the time a route settles
    // (3 s debounce, and this fires on arrival). Fire-and-forget: a failure
    // costs the suburb dimension and nothing else.
    if (match) primeSuburbs(newId);
    // Fire a custom Umami event at the semantic moment "user resolved into a
    // (new) city bucket". Drives the curated cities.json list — hot unknown
    // buckets become candidates for the next pre-cache build. Coarse 0.5°
    // bucketing on unknowns keeps it privacy-preserving.
    try {
        if (match) {
            track("city-resolved", { city: newId });
        } else {
            // newId already carries the 0.5-degree bucket for an unknown
            // location; strip the "unknown:" prefix rather than recomputing it,
            // so the two can never drift apart.
            track("city-unknown", { bucket: newId.slice("unknown:".length) });
        }
    } catch (e) { /* never let telemetry break the app */ }
    state.graph = null; // the graph owns its spatial index, so this drops that too
    state.pathFeatures = null;
    state.seenIds = {};
    state.nodeAttrs = {};
    _appliedTiles = {}; // graph is gone — tiles must re-apply on next load
    if (state.pathLayer) {
        state.map.removeLayer(state.pathLayer);
        state.pathLayer = null;
    }
    // POIs are per-city too — clear and let refreshPois repopulate.
    if (state.poiMarkers) {
        for (var i = 0; i < state.poiMarkers.length; i++) state.map.removeLayer(state.poiMarkers[i]);
        state.poiMarkers = [];
    }
}

function setupOsmIssueLink() {
    var el = document.getElementById("osm-issue-link");
    if (!el) return;
    el.addEventListener("click", function () {
        if (!state.map) return;
        var c = state.map.getCenter();
        var z = Math.max(state.map.getZoom(), 16);
        el.href = "https://www.openstreetmap.org/edit#map=" + z + "/" + c.lat.toFixed(5) + "/" + c.lng.toFixed(5);
    });
}

// ── Points of interest (toilets, drinking water) ──────
// One Overpass call per ~10km area, cached 7 days in IDB. Keyed by coarse
// lat/lon so panning within the same area hits the cache.
var POIS_TTL = 7 * 24 * 3600 * 1000;
var _poiMemoKey = null, _poiMemoVal = null;

async function loadPois(lat, lon) {
    var radius = 10000;

    // Pre-baked city POIs first (true offline): build-tiles publishes one
    // pois.json per covered city and flags it in the manifest. The whole
    // city's set is cached in IDB keyed by manifest version (stale versions
    // swept by cachePruneStale), so once fetched it works with no signal —
    // same offline story as the path tiles. Distance-filtered here so the
    // marker count matches what the live 10 km query would return.
    var manifest = await fetchManifest();
    var match = manifest ? findCityForLocation(manifest, lat, lon) : null;
    if (match && match.city.pois) {
        var cityKey = "poiscity:" + match.id + ":" + manifest.version;
        // Single-entry memo: refreshPois now re-runs on every route change for
        // the corridor filter, and re-reading a ~230 KB city POI blob out of
        // IDB each time is pure waste. The key carries city + manifest version,
        // so a move or a rebuild misses naturally.
        var all = _poiMemoKey === cityKey ? _poiMemoVal : await cacheGet(cityKey);
        if (!all) {
            try {
                var poiResp = await fetchWithTimeout(
                    TILES_BASE + "tiles/" + match.id + "/" + match.city.pois.file +
                    "?v=" + encodeURIComponent(manifest.version), null, 15000);
                if (poiResp.ok) {
                    all = await poiResp.json();
                    cacheSet(cityKey, all);
                }
            } catch (e) { /* fall through to the live Overpass path */ }
        }
        if (all) {
            _poiMemoKey = cityKey;
            _poiMemoVal = all;
            var near = [];
            for (var p = 0; p < all.length; p++) {
                if (haversine(lat, lon, all[p].lat, all[p].lon) <= radius) near.push(all[p]);
            }
            return near;
        }
    }

    // Live Overpass fallback (untiled areas, or the baked file unreachable
    // and not yet cached). Snap the query centre (and key) to a ~5.5 km
    // grid: the old 0.01° key meant panning ~1 km minted a new key and
    // refired the full 10 km Overpass query for a ~90%-overlapping result
    // set; 0.05° buckets always overlap the fetch disc, so one fetch covers
    // the whole bucket. (Key generation bumped pois2 → pois3; stale
    // generations are swept by cachePruneStale.)
    var cLat = Math.round(lat / 0.05) * 0.05;
    var cLon = Math.round(lon / 0.05) * 0.05;
    lat = cLat; lon = cLon;
    var key = "pois3:" + cLat.toFixed(2) + ":" + cLon.toFixed(2);
    var cached = await cacheGet(key, POIS_TTL);
    if (cached) return cached;

    // nwr = node/way/relation. Many toilet blocks are tagged on a building
    // polygon (way) rather than a single point. `out center` returns a
    // computed centroid for non-node elements so we get a lat/lon either way.
    var query = '[out:json][timeout:25];(' +
        'nwr["amenity"="toilets"](around:' + radius + ',' + lat + ',' + lon + ');' +
        'nwr["amenity"="drinking_water"](around:' + radius + ',' + lat + ',' + lon + ');' +
        ');out center;';

    try {
        var resp = await fetchWithTimeout("https://overpass-api.de/api/interpreter", {
            method: "POST",
            body: "data=" + encodeURIComponent(query),
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
        }, 30000);
        if (!resp.ok) return null;
        var raw = await resp.json();
        var pois = [];
        for (var i = 0; i < (raw.elements || []).length; i++) {
            var poi = poiFromOsmElement(raw.elements[i]);
            if (poi) pois.push(poi);
        }
        cacheSet(key, pois);
        return pois;
    } catch (e) {
        console.warn("POI fetch failed:", e.message);
        return null;
    }
}

// ── Overpass fallback ─────────────────────────────────
function radiusFromZoom() {
    if (!state.map) return 2000;
    var z = state.map.getZoom();
    // Cyclists plan longer routes — fetch a wider graph at every zoom.
    if (state.profile === "bike") {
        if (z >= 16) return 1500;
        if (z >= 14) return 4000;
        if (z >= 12) return 10000;
        return 20000;
    }
    if (z >= 16) return 1000;
    if (z >= 14) return 2000;
    if (z >= 12) return 5000;
    return 10000;
}

// Fetch raw Overpass JSON from the Layer-2 Worker cache. Returns the parsed
// object on success, or null to signal "fall back to direct Overpass". Never
// throws — a null return is the only failure signal the caller needs.
// True when the ALREADY-FETCHED manifest puts this point inside a catalogue
// city. Reaching the graph from such a point means the pre-baked tiles exist and
// we could not load them — a network failure, not a request for new coverage.
//
// Reads `_manifest` synchronously and never triggers a fetch. When the manifest
// is missing we genuinely do not know, so this returns false and the request is
// counted as demand: over-counting is the honest direction, since a manifest we
// could not load is also coverage we could not deliver.
function graphPointIsCovered(lat, lon) {
    try {
        if (!_manifest) return false;
        return !!findCityForLocation(_manifest, lat, lon);
    } catch (e) {
        return false;
    }
}

async function loadGraphFromWorker(lat, lon, radius) {
    try {
        var url = WORKER_BASE + "/v1/graph?lat=" + lat.toFixed(3) +
            "&lon=" + lon.toFixed(3) + "&radius=" + radius +
            (graphPointIsCovered(lat, lon) ? "&covered=1" : "");
        var resp = await fetchWithTimeout(url, null, 60000);
        if (!resp.ok) return null; // 400/502/etc → fall back
        return await resp.json();
    } catch (e) {
        console.warn("Worker graph fetch failed, falling back to Overpass:", e.message);
        return null;
    }
}

// opts.isStale (optional): returns true once nobody is waiting on this load —
// the gap-fill passes one that trips when a newer route supersedes it. A stale
// load stops retrying and leaves the banner to whoever owns it now; otherwise
// its "retry N/3" lands on top of the newer, already-drawn route.
// opts.radius (optional, metres): overrides the zoom-based radius; the loop chip
// passes loopLiveRadiusM so a generated loop has the ground it needs.
async function loadPaths(lat, lon, opts) {
    var isStale = (opts && opts.isStale) || function () { return false; };
    var radius = (opts && opts.radius) || radiusFromZoom();
    // paths: → paths2: added node tags; paths2: → paths3: added
    // track/bridleway/byway to the query; paths3: → paths4: rounded
    // coordinates to the tiles' 5 dp so live and pre-baked graphs join.
    // Stale generations are swept by cachePruneStale.
    var cacheKey = "paths4:" + lat.toFixed(3) + ":" + lon.toFixed(3) + ":" + radius;

    // A gap-fill step can go stale while loadTilesOrPaths awaits the tile
    // check, before this runs — don't post "Loading paths" over the newer route.
    if (isStale()) return false;
    var posted = "Loading paths";
    showBanner(posted, "loading");
    // Clear only a banner this load put up; a newer one belongs to someone else.
    var abandon = function () {
        var el = document.getElementById("info-banner");
        if (el.dataset.type === "loading" && el.textContent === posted) showBanner("");
        return false;
    };

    var cached = await cacheGet(cacheKey, PATHS_TTL);
    if (cached) {
        applyPaths(cached, { skipRender: true });
        if (isStale()) { abandon(); return true; }
        showBanner("");
        return true;
    }

    var query = '[out:json][timeout:30];\n(\n' +
        '  way["highway"="footway"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="cycleway"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="path"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        // track/bridleway/byway: baked tiles include them and ROAD_WEIGHT
        // weights them, but the live fallback query never fetched them — same
        // map, different network depending on pre-baked vs fallback. Mirrored
        // in the Worker's HIGHWAY_TYPES (worker/src/lib.js) — keep in sync.
        '  way["highway"="track"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="bridleway"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="byway"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="residential"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="living_street"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="pedestrian"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="service"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="unclassified"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="tertiary"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="tertiary_link"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="secondary"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="secondary_link"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="primary"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="primary_link"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="trunk"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="trunk_link"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="crossing"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        '  way["highway"="steps"](around:' + radius + ',' + lat + ',' + lon + ');\n' +
        // `out body qt` on the node recurse (vs skel) brings node tags through
        // — needed for barrier/crossing/traffic-signal weighting in applyPaths.
        ');\nout body;\n>;\nout body qt;';

    // Layer 2 first: try the shared Worker cache ONCE, up front. A null result
    // (Worker unreachable, non-2xx, or a thrown fetch) falls through to the
    // direct Overpass POST in the retry loop below. A populated result is a
    // faithful copy of what Overpass itself would return — the Worker only ever
    // caches real Overpass responses — so a truthy-but-empty {elements:[]} for a
    // genuinely path-less area is correct and intentionally NOT a fallback
    // trigger: the direct path would return the same empty set. (lat/lon are
    // sent at .toFixed(3) ≈ 110 m, the Worker's cache-key bucket granularity.)
    var raw = await loadGraphFromWorker(lat, lon, radius);

    var maxRetries = 3, delay = 2000;
    for (var attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            if (!raw) {
                var resp = await fetchWithTimeout("https://overpass-api.de/api/interpreter", {
                    method: "POST",
                    body: "data=" + encodeURIComponent(query),
                    headers: { "Content-Type": "application/x-www-form-urlencoded" },
                }, 60000);
                if (!resp.ok) throw new Error("HTTP " + resp.status);
                raw = await resp.json();
            }
            var geojson = osmToGeoJSON(raw);
            await cacheSet(cacheKey, geojson);
            // Applied even when stale: the paths are real and the next route can use them.
            applyPaths(geojson, { skipRender: true });
            if (isStale()) { abandon(); return true; }
            showBanner("");
            return true;
        } catch (e) {
            // If the Worker returned truthy-but-malformed JSON, osmToGeoJSON
            // threw with raw still set — without clearing it, every retry would
            // re-parse the same bad object instead of falling back to Overpass.
            raw = null;
            if (isStale()) return abandon();
            if (attempt < maxRetries) {
                posted = "Loading paths (retry " + (attempt + 1) + "/" + maxRetries + ")...";
                showBanner(posted, "loading");
                await new Promise(function (r) { setTimeout(r, delay * Math.pow(2, attempt)); });
                if (isStale()) return abandon();
                continue;
            }
            showBannerWithRetry("Failed to load paths: " + e.message, function () {
                loadPaths(lat, lon);
            });
            // Signal failure so callers (loadTilesOrPaths → fillGapAndRetry) don't
            // treat an exhausted retry as a successful graph extension.
            return false;
        }
    }
    return false;
}

// ── Path styling + graph extension ────────────────────
var pathStyles = {
    run: ["footway", "cycleway", "path", "pedestrian", "steps"],
    style: function (feature) {
        if (pathStyles.run.indexOf(feature.properties.highway) !== -1) return { color: "#6ee7b7", weight: 2, opacity: 0.35 };
        return { color: "#6ee7b7", weight: 1, opacity: 0.08 };
    },
    tooltip: function (feature, layer) {
        var p = feature.properties;
        var parts = [];
        if (p.name) parts.push(p.name);
        else parts.push(p.highway || "path");
        if (p.surface) parts.push(p.surface);
        // escapeText: bindTooltip renders a string via innerHTML, and
        // name/surface are world-editable OSM tags. (This path only runs if a
        // render call ever drops skipRender — currently none does — but an
        // un-escaped OSM-fed sink must not sit armed.)
        layer.bindTooltip(escapeText(parts.join(" · ")), { sticky: true });
    },
};

// The routing graph, created on first use. A new graph (first tile, city change, profile
// rebuild) is re-fed every node attribute seen so far, so they survive a rebuild.
function ensureGraph() {
    if (!state.graph) {
        state.graph = new PackedGraph();
        if (TURN_COST) state.graph.ensureBearings();
        var ks = Object.keys(state.nodeAttrs || {});
        for (var i = 0; i < ks.length; i++) state.graph.setAttrs(ks[i], state.nodeAttrs[ks[i]]);
    }
    return state.graph;
}

function applyPaths(geojson, opts) {
    if (!state.seenIds) state.seenIds = {};
    if (!state.nodeAttrs) state.nodeAttrs = {};

    // Merge any node attrs the geojson carries. Live Overpass paths populate
    // this sidecar; cached compact tiles don't yet (pre-rebuild), so the
    // default-empty dict means node-level prefs simply don't fire for them.
    if (geojson.nodeAttrs) {
        var keys = Object.keys(geojson.nodeAttrs);
        for (var ni = 0; ni < keys.length; ni++) {
            state.nodeAttrs[keys[ni]] = geojson.nodeAttrs[keys[ni]];
            if (state.graph) state.graph.setAttrs(keys[ni], geojson.nodeAttrs[keys[ni]]);
        }
    }

    var newFeatures = [];
    var batch = {};
    for (var i = 0; i < geojson.features.length; i++) {
        var id = geojson.features[i].properties.id;
        if (!state.seenIds[id] && !batch[id]) {
            batch[id] = true;
            newFeatures.push(geojson.features[i]);
        }
    }

    if (newFeatures.length === 0) return; // and leave state.graph unset: "graph exists" means "paths are loaded"

    var g = ensureGraph(); // feeds a new graph every node attribute merged above

    var profile = routingProfile(state.profile || "run");
    for (var f = 0; f < newFeatures.length; f++) {
        var props = newFeatures[f].properties;
        var coords = newFeatures[f].geometry.coordinates;
        var hw = props.highway || "";
        // Combine base road weight + way-level preferences (P1 named trails, P5 soft surfaces).
        var baseWeight = (profile.roadWeight[hw] || profile.defaultWeight) * profile.wayPref(hw, props.surface || "", props.name || "");
        var main = MAIN_ROADS[hw] ? 1 : 0; // for the loop crossing check; never weighs the route
        var elev = props.elev; // metres per vertex — only on tiles baked with elevation
        for (var c = 1; c < coords.length; c++) {
            var lat1 = coords[c-1][1], lon1 = coords[c-1][0];
            var lat2 = coords[c][1], lon2 = coords[c][0];
            var u = g.node(quantise6(lat1), quantise6(lon1)), v = g.node(quantise6(lat2), quantise6(lon2));
            if (u === v) continue; // two coords rounding to the same node = zero-length self-edge
            if (g.connected(u, v)) {
                // Already in the graph (either direction). If this way is a main road, the
                // segment is one whichever way loaded first: mark it, cost unchanged.
                if (main) g.markMain(u, v);
                continue;
            }
            // Node-level preferences (P2 traffic signals, P3 marked crossings, P4 barriers)
            // apply to both endpoints; the worst penalty / best bonus dominates via product.
            var nodeMult = profile.nodePref(g.attrsOf(u)) * profile.nodePref(g.attrsOf(v));
            var d = haversine(lat1, lon1, lat2, lon2) * baseWeight * nodeMult;
            // OSM way order is the "forward" direction (u → v). Only the
            // bike profile honours one-ways; see onewayEdgeCosts (routing.js).
            var cost = onewayEdgeCosts(profile.oneway ? props.ow : 0, d);
            // Rise in metres each way; the climb weight is applied at search time. Both
            // ends of a vertex get the same height from every way and tile, so a
            // junction never disagrees with itself.
            var rise = elev ? elev[c] - elev[c-1] : 0;
            g.addEdge(u, v, cost.fwd, rise > 0 ? rise : 0, main);
            if (cost.rev !== null) g.addEdge(v, u, cost.rev, rise < 0 ? -rise : 0, main);
        }
    }

    // A plain loop, not push.apply: apply passes every way as an argument and
    // a big live-Overpass load blew the engine's call-stack limit.
    if (!state.pathFeatures) state.pathFeatures = { type: "FeatureCollection", features: [] };
    var all = state.pathFeatures.features;
    for (var m = 0; m < newFeatures.length; m++) all.push(newFeatures[m]);

    if (!(opts && opts.skipRender)) {
        if (!state.pathLayer) {
            state.pathLayer = L.geoJSON(null, {
                style: pathStyles.style,
                onEachFeature: pathStyles.tooltip,
            }).addTo(state.map);
        }
        var newGeo = { type: "FeatureCollection", features: newFeatures };
        state.pathLayer.addData(newGeo);
    }

    // Mark the ways seen, and keep them, only once they are in the graph.
    // Marked first, a load that threw part-way left them "seen", so its retry
    // added nothing and the hole stayed for the session.
    for (var s2 = 0; s2 < newFeatures.length; s2++) state.seenIds[newFeatures[s2].properties.id] = true;

    console.log("Graph: " + g.nNodes + " nodes (+" + newFeatures.length + " ways)");
}

// Re-weight the existing graph against state.profile without re-fetching.
// Used by the cycling toggle: tile features stay, only edge costs change.
function rebuildGraphForProfile() {
    if (!state.pathFeatures) return;
    var snapshot = state.pathFeatures;
    state.graph = null;
    state.seenIds = null;
    state.pathFeatures = null;
    applyPaths(snapshot, { skipRender: true });
}

// ── Gap filling ───────────────────────────────────────
// gen (optional): the updateRoute generation this fill is for. Once a newer
// route has started, the fill stops loading and stops touching the banner —
// the caller discards a superseded result anyway.
async function fillGapAndRetry(fromWp, toWp, gen) {
    var isStale = function () { return gen !== undefined && gen !== _routeGen; };
    var dist = haversine(fromWp.lat, fromWp.lon, toWp.lat, toWp.lon);
    var steps = Math.max(1, Math.ceil(dist / 1500)); // one load every ~1.5km
    var loaded = false;

    showBanner("Expanding route coverage...", "loading");
    for (var s = 0; s <= steps; s++) {
        if (isStale()) return null;
        var t = steps === 0 ? 0.5 : s / steps;
        var midLat = fromWp.lat + t * (toWp.lat - fromWp.lat);
        var midLon = fromWp.lon + t * (toWp.lon - fromWp.lon);
        if (steps > 1) showBanner("Expanding route coverage (" + (s + 1) + "/" + (steps + 1) + ")...", "loading");
        // Only count a step as loaded if it actually extended the graph — a
        // failed/exhausted load must not let us proceed to route on stale data.
        if (await loadTilesOrPaths(midLat, midLon, { isStale: isStale })) loaded = true;
    }
    if (isStale()) return null;

    if (!loaded) return null;

    // Re-snap endpoints to the (possibly rebuilt) graph — but only within the
    // same 200 m rule resolveWaypointNode enforces. Unconditional reassignment
    // could route a leg from a node kilometres away without moving the pin,
    // silently desyncing the drawn route from the marker.
    var newFromKey = nodeKeyWithinSnap(fromWp);
    var newToKey = nodeKeyWithinSnap(toWp);
    if (newFromKey) fromWp.nodeKey = newFromKey;
    if (newToKey) toWp.nodeKey = newToKey;

    return dijkstra(state.graph, fromWp.nodeKey, toWp.nodeKey);
}

function nodeKeyWithinSnap(wp) {
    var nk = closestNode(state.graph, wp.lat, wp.lon);
    if (!nk) return null;
    var parts = nk.split(",");
    var dist = haversine(wp.lat, wp.lon, parseFloat(parts[0]), parseFloat(parts[1]));
    return dist <= 200 ? nk : null;
}
