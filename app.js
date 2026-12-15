// ── Legwork — Static Running Route Planner ─────────────
// All API calls go directly to free external services.
// No backend required. Runs on GitHub Pages.
//
// Load order (see index.html): routing.js → storage.js → tiles.js → app.js.
// Pure domain code lives in routing.js; IndexedDB wrappers in storage.js; tile
// + Overpass loading and graph extension in tiles.js.

// iOS Safari only applies CSS :active when a touchstart listener exists on the
// element or an ancestor. Without this, buttons show no press colour on iPhone
// (the grey tap box is turned off in style.css). Passive, so it never delays scrolling.
document.addEventListener("touchstart", function () {}, { passive: true });

// ── State ──────────────────────────────────────────────
var state = {
    map: null,
    pathLayer: null,
    waypoints: [],
    routeSegments: [],
    // Closing-leg geometry for loop mode. Lives in state (not just on the
    // closingLine layer): colourRouteByGradient removes that layer when it
    // repaints the hotline, and every later distance/export/midpoint read
    // needs the coords to survive that.
    closingCoords: null,
    returnCoords: null, // bike out-and-back: the return routed on its own (null = mirror)
    routeLines: [],
    closingLine: null,
    returnLine: null,
    mode: "loop",
    elevationChart: null,
    pathFeatures: null,
    graph: null,
    gradientLines: [],
    routeOutline: null,
    distanceMarkers: [],
    totalDistMetres: 0,
    midpointMarkers: [],  // draggable midpoints for inserting waypoints
    useMiles: false,
    lastElevationData: [], // cached elevation results for GPX export
    scrubDot: null,        // transient map dot driven by the elevation scrub
    scrubData: null,       // {points, distances, unitMetres, unitLabel} for the scrub
    poiMarkers: [],
    showToilets: false,
    showWater: false,
    profile: "run",
};
// Read per-type toggle state. Migrate the old unified lw:showPois flag if present.
try {
    var _legacyPois = localStorage.getItem("lw:showPois");
    if (_legacyPois !== null) {
        var _on = _legacyPois === "1";
        state.showToilets = _on;
        state.showWater = _on;
        localStorage.setItem("lw:showToilets", _on ? "1" : "0");
        localStorage.setItem("lw:showWater", _on ? "1" : "0");
        localStorage.removeItem("lw:showPois");
    } else {
        state.showToilets = localStorage.getItem("lw:showToilets") === "1";
        state.showWater = localStorage.getItem("lw:showWater") === "1";
    }
    var _savedProfile = localStorage.getItem("lw:profile");
    if (_savedProfile === "bike" || _savedProfile === "run") state.profile = _savedProfile;
} catch (e) {}
function anyPoisVisible() { return state.showToilets || state.showWater; }
// Climb-aware routing and the turn cost are on by default (routing.js sets the values).
// ?climb=N and ?turn=N override them, 0 switches one off; what the numbers mean is in
// docs/design/climb-aware-routing.md. Read once here so every tile applied afterwards is
// weighted the same.
try {
    var _climbParam = new URLSearchParams(window.location.search).get("climb");
    if (_climbParam !== null) setClimbWeight(_climbParam);
    // ?turn=15 charges 15 weighted metres per turn, so routes take one long diagonal
    // and a single corner instead of a staircase.
    var _turnParam = new URLSearchParams(window.location.search).get("turn");
    if (_turnParam !== null) setTurnCost(_turnParam);
} catch (e) {}

// ── Analytics ──────────────────────────────────────────
// Fire-and-forget beacon to our own Worker (POST /v1/event). Never throws,
// never blocks a user action, never surfaces an error — a failed beacon must be
// invisible. sendBeacon survives the page navigating away (export and share
// both can); the keepalive fetch is the fallback for browsers without it.
//
// text/plain is deliberate, NOT sloppiness: it is one of the three CORS-
// safelisted content types, so the beacon skips the preflight entirely.
// application/json is not safelisted and would force an OPTIONS round trip on
// every event. The Worker reads request.text() and parses it itself, so the
// content type is not load-bearing server-side.
function track(name, props) {
    try {
        var payload = JSON.stringify({ name: name, props: props || {} });
        var url = WORKER_BASE + "/v1/event";
        if (navigator.sendBeacon) {
            navigator.sendBeacon(url, new Blob([payload], { type: "text/plain;charset=UTF-8" }));
            return;
        }
        fetch(url, {
            method: "POST",
            headers: { "content-type": "text/plain;charset=UTF-8" },
            body: payload,
            keepalive: true,
        }).catch(function () {});
    } catch (e) {
        // Analytics must never break the app. Swallowed deliberately.
    }
}

// Mirrors kmBucket() in worker/src/analytics-lib.js. Duplicated deliberately:
// app.js has no build step and cannot import from the Worker. If you change one,
// change the other — the Worker validates against the same four strings and
// SILENTLY DROPS an event whose bucket doesn't match (no error anywhere).
function kmBucketClient(metres) {
    var m = Number(metres);
    if (!(m > 0)) return "0-5";
    if (m < 5000) return "0-5";
    if (m < 10000) return "5-10";
    if (m < 20000) return "10-20";
    return "20+";
}

// Resolve the covered-city slug for the current route, for analytics only.
// Mirrors nothing on the Worker — the Worker validates by SHAPE, not membership,
// precisely so this list can change (it lives in the legwork-tiles repo) without
// a Worker deploy.
//
// Reads the ALREADY-FETCHED manifest synchronously and never triggers a fetch:
// analytics must not add a network dependency to a user action, and this runs
// inside the route-built debounce timer where an await could outlive the page.
// No manifest yet -> return null and omit the prop, which is honest ("we don't
// know") rather than wrong ("uncovered").
//
// Attribution is by the route's FIRST waypoint, not the map centre — the map can
// be panned anywhere after the route is built, but the origin is what the route
// is about.
function cityForRoute() {
    try {
        if (typeof _manifest === "undefined" || !_manifest) return null;
        var wp = state.waypoints[0];
        if (!wp) return null;
        var hit = findCityForLocation(_manifest, wp.lat, wp.lon);
        return hit ? hit.id : "uncovered";
    } catch (e) {
        return null;   // analytics must never break the app
    }
}

// Resolve the true suburb of the route's origin, for analytics only.
//
// Deliberately NOT derived from the tile manifest's `suburbs` field: that names
// a whole 0.05-degree tile (~5.5 x 4.7 km) after whatever sits at its centre,
// so it would report one suburb for a dozen. This point-in-polygons the actual
// start point against the city's OSM boundaries.
//
// Same contract as cityForRoute(): synchronous, never fetches, returns null
// when it doesn't know. Only covered cities have a polygon file, so an
// "uncovered" route has no suburb by construction.
function suburbForRoute(cityId) {
    try {
        if (!cityId || cityId === "uncovered") return null;
        var wp = state.waypoints[0];
        if (!wp) return null;
        return suburbForPoint(cityId, wp.lat, wp.lon);
    } catch (e) {
        return null;   // analytics must never break the app
    }
}

// route-built fires on a DEBOUNCE, not on every finalizeRoute(). updateRoute()
// runs on every waypoint edit and every drag settle, so an undebounced event
// would outnumber pin-drop and invert the funnel. 3 s after the last redraw
// ≈ "the user stopped fiddling", which is what "what lengths do people build?"
// actually asks. The timer reads state at FIRE time, not schedule time, so it
// reports the settled route, not an intermediate one.
var _routeBuiltTimer = null;
function trackRouteBuiltDebounced() {
    if (_routeBuiltTimer) clearTimeout(_routeBuiltTimer);
    _routeBuiltTimer = setTimeout(function () {
        _routeBuiltTimer = null;
        var props = {
            km_bucket: kmBucketClient(state.totalDistMetres),
            mode: state.mode,
            profile: state.profile,
            basemap: state.basemap,
        };
        // Omitted rather than sent empty when unknown — "prop absent" and
        // "uncovered" mean different things and must stay distinguishable.
        var c = cityForRoute();
        if (c) props.city = c;
        // True suburb, by point-in-polygon on the same first waypoint the city
        // is attributed to. Synchronous and best-effort: null when the polygon
        // file for this city hasn't loaded (or doesn't exist yet), and the prop
        // is then omitted rather than guessed. `city` never depends on this.
        var sub = suburbForRoute(c);
        if (sub) props.suburb = sub;
        track("route-built", props);
    }, 3000);
}

// Cancel a pending route-built. Without this, building a route and then clearing
// it within the debounce window still reports a route-built — with the CLEARED
// distance, since the timer reads state at fire time.
function cancelRouteBuilt() {
    if (_routeBuiltTimer) { clearTimeout(_routeBuiltTimer); _routeBuiltTimer = null; }
}

// ── Map init ───────────────────────────────────────────
function initMap() {
    state.map = L.map("map").setView([0, 0], 2);

    var osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · <a href="https://github.com/fractionasian/legwork">Legwork</a>',
        maxZoom: 19,
        // Scopes the water-visibility filter tweak (style.css) to this layer only —
        // satellite/terrain keep the original full-grayscale look.
        className: "basemap-street",
        // CORS-mode image loads, so the service worker gets a readable
        // (non-opaque) response it can cache for offline use. Safe because
        // OSM's tile servers always send Access-Control-Allow-Origin: *
        // (openstreetmap/chef, cookbooks/tile/templates/default/apache.erb).
        // NOT set on satellite/terrain: unverified there, and a host without
        // the header would stop that layer loading at all.
        crossOrigin: true,
    });
    var satellite = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
        attribution: '&copy; Esri',
        maxZoom: 19,
        className: "basemap-satellite",
        // Esri sends Access-Control-Allow-Origin: * (checked 2026-10-08), so the
        // service worker gets a readable response it can cache. Same for terrain.
        crossOrigin: true,
    });
    var terrain = L.tileLayer("https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", {
        // The credit text OpenTopoMap asks for (opentopomap.org/about), in their wording.
        attribution: 'Kartendaten: &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>-Mitwirkende, SRTM | Kartendarstellung: &copy; <a href="https://opentopomap.org">OpenTopoMap</a> (<a href="https://creativecommons.org/licenses/by-sa/3.0/">CC-BY-SA</a>)',
        maxZoom: 17,
        className: "basemap-terrain",
        crossOrigin: true,
    });

    // Reopen on the layer the user last chose.
    var basemaps = { "Street": osm, "Satellite": satellite, "Terrain": terrain };
    var savedBasemap = null;
    try { savedBasemap = localStorage.getItem("lw:basemap"); } catch (e) { /* blocked storage */ }
    if (!Object.prototype.hasOwnProperty.call(basemaps, savedBasemap)) savedBasemap = "Street";
    basemaps[savedBasemap].addTo(state.map);
    state.basemap = savedBasemap.toLowerCase(); // the analytics enum: street | satellite | terrain
    L.control.layers(basemaps, null, { position: "topright" }).addTo(state.map);
    state.map.on("baselayerchange", function (ev) {
        state.basemap = ev.name.toLowerCase();
        try { localStorage.setItem("lw:basemap", ev.name); } catch (e) { /* blocked storage */ }
    });

    state.map.on("click", onMapClick);

    // ── Viewport tile preloading ──────────────────────
    var _viewportTimer = null;
    state.map.on("moveend", function () {
        clearTimeout(_viewportTimer);
        _viewportTimer = setTimeout(loadTilesInViewport, 500);
        if (anyPoisVisible()) debouncedRefreshPois();
    });
}

// Single source of truth for the gradient scale. `max` is the upper grade-%
// bound (inclusive) of each discrete band; the last band catches everything
// steeper. Drives gradeColor/gradeFill (elevation chart), the side-menu legend,
// and the colours of the continuous hotline palette (whose stop positions are
// tuned separately in updateGradientLine).
var GRADE_BANDS = [
    { max: -10,      color: "#3b82f6", fill: "rgba(59,130,246,0.18)",  label: "Very steep down (>10%)" },
    { max: -5,       color: "#60a5fa", fill: "rgba(96,165,250,0.15)",  label: "Steep downhill (5-10%)" },
    { max: -2,       color: "#93c5fd", fill: "rgba(147,197,253,0.12)", label: "Downhill (2-5%)" },
    { max: 2,        color: "#6ee7b7", fill: "rgba(110,231,183,0.1)",  label: "Flat (<2%)" },
    { max: 5,        color: "#fbbf24", fill: "rgba(251,191,36,0.15)",  label: "Uphill (2-5%)" },
    { max: 10,       color: "#f87171", fill: "rgba(248,113,113,0.15)", label: "Steep uphill (5-10%)" },
    { max: Infinity, color: "#dc2626", fill: "rgba(220,38,38,0.18)",   label: "Very steep up (>10%)" },
];

function gradeBand(grade) {
    for (var i = 0; i < GRADE_BANDS.length; i++) if (grade <= GRADE_BANDS[i].max) return GRADE_BANDS[i];
    return GRADE_BANDS[GRADE_BANDS.length - 1];
}

// ── Build gradient legend in side menu ────────────────
function buildMenuLegend() {
    var container = document.getElementById("menu-legend");
    var title = document.createElement("strong");
    title.textContent = "Gradient";
    container.appendChild(title);
    container.appendChild(document.createElement("br"));
    var levels = GRADE_BANDS;
    for (var k = 0; k < levels.length; k++) {
        var icon = document.createElement("i");
        icon.style.background = levels[k].color;
        container.appendChild(icon);
        container.appendChild(document.createTextNode(" " + levels[k].label));
        container.appendChild(document.createElement("br"));
    }
}

// ── Numbered markers ───────────────────────────────────
function numberedMarkerIcon(num, markerState) {
    markerState = markerState || "ready";
    var stateClass = markerState === "ready" ? "" : " wp-marker--" + markerState;
    var safeNum = String(num).replace(/[<>&"']/g, "");
    var overlay = "";
    if (markerState === "pending") overlay = '<div class="wp-spinner"></div>';
    else if (markerState === "failed") overlay = '<div class="wp-retry">↻</div>';
    else if (markerState === "failed-geo") overlay = '<div class="wp-retry">✕</div>';
    return L.divIcon({
        html: '<div class="wp-marker' + stateClass + '">' + safeNum + overlay + '</div>',
        className: "",
        iconSize: [28, 28],
        iconAnchor: [14, 14],
    });
}

function createNumberedMarker(lat, lon, num, markerState) {
    return L.marker([lat, lon], { icon: numberedMarkerIcon(num, markerState), draggable: true }).addTo(state.map);
}

// Takes the waypoint (not the bare marker) so a renumber re-renders the icon in
// the waypoint's CURRENT state — the old marker-only version always rendered
// "ready", erasing the spinner/retry affordance on a still-pending/failed
// waypoint whenever a sibling was removed, reversed, or midpoint-inserted.
function updateMarkerNumber(wp, num) {
    var markerState = wp.pending ? "pending" : wp.failed ? failedMarkerState(wp) : null;
    wp.marker.setIcon(numberedMarkerIcon(num, markerState));
}

// A pin with no path nearby is removed by tapping it; retrying would fail the
// same way. A pin that failed to LOAD paths is retried instead.
function failedMarkerState(wp) { return wp.failReason === "geo" ? "failed-geo" : "failed"; }

function setMarkerState(marker, num, markerState) {
    marker.setIcon(numberedMarkerIcon(num, markerState));
}

// ── Autocomplete (Photon) ──────────────────────────────
var autocompleteTimer = null;
var autocompleteController = null;

function setAutocompleteOpen(open) {
    var wrapper = document.querySelector(".menu-search");
    var list = document.getElementById("autocomplete-list");
    list.style.display = open ? "block" : "none";
    if (wrapper) wrapper.setAttribute("aria-expanded", open ? "true" : "false");
}

// Enter that confirms a Chinese/Japanese/Korean IME candidate is not a submit.
// isComposing covers Chrome/Firefox; keyCode 229 covers Safari, which resets
// isComposing before the confirming keydown reaches script (WebKit 165004).
function isImeComposing(e) { return e.isComposing || e.keyCode === 229; }

function setupAutocomplete() {
    var input = document.getElementById("address-input");
    var list = document.getElementById("autocomplete-list");
    var clearBtn = document.getElementById("address-clear");
    var activeIdx = -1;

    function syncClearBtn() {
        if (!clearBtn) return;
        clearBtn.classList.toggle("hidden", input.value.length === 0);
    }

    input.addEventListener("input", function () {
        clearTimeout(autocompleteTimer);
        activeIdx = -1;
        syncClearBtn();
        var q = input.value.trim();
        if (q.length < 3) { setAutocompleteOpen(false); return; }
        autocompleteTimer = setTimeout(function () { fetchSuggestions(q); }, 300);
    });
    input.addEventListener("blur", function () {
        setTimeout(function () { setAutocompleteOpen(false); }, 200);
    });
    input.addEventListener("keydown", function (e) {
        // Mid-conversion, Enter/Escape/arrows belong to the IME, not the listbox.
        if (isImeComposing(e)) return;
        var items = list.querySelectorAll("[role='option']");
        if (e.key === "Escape") { setAutocompleteOpen(false); return; }
        if (e.key === "ArrowDown") {
            e.preventDefault();
            activeIdx = Math.min(activeIdx + 1, items.length - 1);
            updateActiveItem(items, activeIdx, input);
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            activeIdx = Math.max(activeIdx - 1, 0);
            updateActiveItem(items, activeIdx, input);
        } else if (e.key === "Enter") {
            // The ONLY Enter handler on this input. A second, unconditional
            // listener used to run geocodeAddress() as well, so choosing a
            // highlighted suggestion ran two searches and could leave two
            // start pins with a route between them.
            e.preventDefault();
            clearTimeout(autocompleteTimer); // a late suggestion fetch mustn't reopen the list
            if (list.style.display !== "none" && activeIdx >= 0 && items[activeIdx]) {
                items[activeIdx].dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
            } else {
                geocodeAddress();
            }
        }
    });
    if (clearBtn) clearBtn.addEventListener("click", function () {
        input.value = "";
        syncClearBtn();
        setAutocompleteOpen(false);
        input.focus();
    });
}

// ── Desktop top-bar search ─────────────────────────────
// The address search lives in the side menu on phones but surfaces in the
// top bar on wide screens. The same .menu-search node is reparented (not
// duplicated) so its input/autocomplete listeners and state survive the move.
var topbarSearchMQ = window.matchMedia("(min-width: 768px)");
function placeSearchBox() {
    var search = document.querySelector(".menu-search");
    var slot = document.getElementById("topbar-search-slot");
    if (!search || !slot) return;
    if (topbarSearchMQ.matches) {
        if (search.parentElement !== slot) slot.appendChild(search);
    } else if (search.parentElement === slot) {
        var menuBody = document.querySelector(".menu-body");
        if (menuBody) menuBody.insertBefore(search, document.getElementById("save-route-btn"));
    }
}

function updateActiveItem(items, idx, input) {
    for (var i = 0; i < items.length; i++) {
        items[i].classList.remove("active");
        items[i].setAttribute("aria-selected", "false");
    }
    if (items[idx]) {
        items[idx].classList.add("active");
        items[idx].setAttribute("aria-selected", "true");
        input.setAttribute("aria-activedescendant", items[idx].id);
    } else {
        input.removeAttribute("aria-activedescendant");
    }
}

// Positions sent to third-party geocoders (Photon) are rounded first. They
// only need a rough area: a search bias, a country for km or miles, a suburb
// to name a saved route. 1 dp is about 11 km, 2 dp about 1 km.
function coarseCoord(x, dp) {
    return Number(x).toFixed(dp);
}

async function fetchSuggestions(query) {
    var list = document.getElementById("autocomplete-list");
    // Cancel any in-flight suggestion request so slow responses can't overwrite fast ones.
    if (autocompleteController) autocompleteController.abort();
    autocompleteController = new AbortController();
    var ctl = autocompleteController;
    try {
        var center = state.map ? state.map.getCenter() : { lat: -31.95, lng: 115.86 };
        var resp = await fetch(
            "https://photon.komoot.io/api/?q=" + encodeURIComponent(query) +
            "&limit=5&lat=" + coarseCoord(center.lat, 1) + "&lon=" + coarseCoord(center.lng, 1),
            { signal: ctl.signal }
        );
        if (!resp.ok) return;
        var data = await resp.json();
        // Ignore this response if a newer request has started.
        if (ctl !== autocompleteController) return;
        var features = data.features || [];
        while (list.firstChild) list.removeChild(list.firstChild);
        if (features.length === 0) { setAutocompleteOpen(false); return; }

        for (var i = 0; i < features.length; i++) {
            (function (feat, idx) {
                var props = feat.properties;
                var parts = [];
                if (props.name) parts.push(props.name);
                if (props.street) parts.push(props.street);
                if (props.city) parts.push(props.city);
                if (props.state) parts.push(props.state);
                if (props.country) parts.push(props.country);
                var label = parts.join(", ");
                var item = document.createElement("div");
                item.className = "autocomplete-item";
                item.id = "ac-option-" + idx;
                item.setAttribute("role", "option");
                item.setAttribute("aria-selected", "false");
                item.textContent = label;
                item.addEventListener("mousedown", function (e) {
                    e.preventDefault();
                    document.getElementById("address-input").value = label;
                    setAutocompleteOpen(false);
                    var coords = feat.geometry.coordinates;
                    goToLocation(coords[1], coords[0]);
                });
                list.appendChild(item);
            })(features[i], i);
        }
        setAutocompleteOpen(true);
    } catch (e) {
        if (e.name === "AbortError") return;
        console.warn("Autocomplete failed:", e.message);
    }
}

// ── Geocode (via Photon) ───────────────────────────────
async function geocodeAddress(opts) {
    var q = document.getElementById("address-input").value.trim();
    if (!q) return;
    setAutocompleteOpen(false);
    try {
        var center = state.map ? state.map.getCenter() : { lat: -31.95, lng: 115.86 };
        var resp = await fetchWithTimeout(
            "https://photon.komoot.io/api/?q=" + encodeURIComponent(q) +
            "&limit=1&lat=" + coarseCoord(center.lat, 1) + "&lon=" + coarseCoord(center.lng, 1),
            null, 10000
        );
        if (!resp.ok) { showBanner("Address not found"); return; }
        var data = await resp.json();
        var features = data.features || [];
        if (features.length === 0) { showBanner("Address not found"); return; }
        var coords = features[0].geometry.coordinates;
        goToLocation(coords[1], coords[0]);
    } catch (e) {
        console.error("geocode:", e);
        showBanner("Couldn't search that address — check your connection");
    }
}

// One path for every "start here" (address search, Locate, first-launch GPS).
// Loading paths for a new start can take tens of seconds outside a pre-baked
// city, and the three old copies each appended their pin whenever the load
// finished — so a slow search, then Locate or a couple of taps, ended with the
// search's pin tacked onto the new route. Each call takes a generation; a load
// that finishes after a newer start, or after the user has already placed a
// pin themselves, drops its pin instead of appending it.
var _startGen = 0;
function startRouteAt(lat, lon, opts) {
    opts = opts || {};
    var gen = ++_startGen;
    if (opts.clear) {
        clearRouteLayers(false);
        updateRoute();
    }
    state.map.setView([lat, lon], 15);
    var stale = function () { return gen !== _startGen || state.waypoints.length > 0; };
    return resetGraphIfCityChanged(lat, lon).then(function () {
        if (stale()) return;
        return loadTilesOrPaths(lat, lon);
    }).then(function () {
        if (stale()) return;
        if (state.graph) addWaypointAt(lat, lon, { exactPosition: true });
    }).catch(function (e) {
        console.warn("startRouteAt failed:", e);
    });
}

function goToLocation(lat, lon) {
    closeMenu();
    // Clear existing waypoints — this sets a new starting point
    startRouteAt(lat, lon, { clear: true });
}

// ── Elevation (AWS Terrarium tiles, Open-Meteo fallback) ─────
//
// Terrarium tiles are PNG RGB images where each pixel encodes an elevation:
//   elev_metres = (R*256 + G + B/256) - 32768
// Tiles served by AWS Open Data Programme at z14 (~30 m underlying resolution
// for AU, sourced from SRTM30 + GMTED2010). CORS enabled, no API key.
//
// Strategy: group input points by tile, fetch each tile once, decode all
// points that fall in it via bilinear interpolation. Fall back to Open-Meteo
// for any tile that fails to load.

var TERRARIUM_ZOOM = 14;
var TERRARIUM_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium";

async function fetchTerrariumTile(xtile, ytile) {
    var url = TERRARIUM_URL + "/" + TERRARIUM_ZOOM + "/" + xtile + "/" + ytile + ".png";
    var resp = await fetchWithTimeout(url, null, 20000);
    if (!resp.ok) throw new Error("Terrarium HTTP " + resp.status);
    var blob = await resp.blob();
    var bitmap = await createImageBitmap(blob);
    var canvas = document.createElement("canvas");
    canvas.width = bitmap.width; canvas.height = bitmap.height;
    var ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    return ctx.getImageData(0, 0, bitmap.width, bitmap.height);
}

// Build a getPixel that handles cross-tile boundaries by sampling adjacent
// tiles from the cache. Out-of-range tiles (top/bottom of map) clamp.
//
// Shared-boundary redirect: col 255 of tile X and col 0 of tile X+1 are the
// same geographic column under Web Mercator XYZ convention. Some Terrarium
// tiles ship with corrupt right/bottom edges (observed Perth tile 13462/9729
// col 255 → -3700 m artefacts) while the neighbour's col 0 reads correctly.
// Always prefer the neighbour's edge pixel if its tile is in cache.
function makeGetPixel(tileCache, xtile, ytile) {
    return function (x, y) {
        var tx = xtile, ty = ytile;
        if (x < 0) { tx -= 1; x += 256; }
        else if (x >= 256) { tx += 1; x -= 256; }
        if (y < 0) { ty -= 1; y += 256; }
        else if (y >= 256) { ty += 1; y -= 256; }
        if (x === 255 && tileCache[(tx + 1) + "/" + ty]) { tx += 1; x = 0; }
        if (y === 255 && tileCache[tx + "/" + (ty + 1)]) { ty += 1; y = 0; }
        var tile = tileCache[tx + "/" + ty];
        if (!tile) return null; // signal cross-tile miss
        var idx = (y * 256 + x) * 4;
        return decodeTerrarium(tile.data[idx], tile.data[idx + 1], tile.data[idx + 2]);
    };
}

async function fetchElevation(points) {
    var results = new Array(points.length);
    var pendingIdx = []; // indices not yet resolved
    var pendingPts = [];

    // ── Step 1: batched IndexedDB cache lookup (one transaction, not one per point) ──
    var cacheKeys = points.map(function (p) { return "elev4:" + p.lat.toFixed(5) + ":" + p.lon.toFixed(5); });
    var cachedVals = await cacheGetMany(cacheKeys);
    for (var i = 0; i < points.length; i++) {
        if (cachedVals[i]) { results[i] = cachedVals[i]; }
        else { results[i] = null; pendingIdx.push(i); pendingPts.push(points[i]); }
    }
    if (pendingPts.length === 0) return results;
    var toCache = []; // accumulated {key, value}; written once at the end

    // ── Step 2: group pending points by tile ────────
    var tileGroups = {}; // "xtile/ytile" → [{ origIdx, pt, px, py }]
    var tileXY = {};     // "xtile/ytile" → { xtile, ytile }
    for (var i = 0; i < pendingPts.length; i++) {
        var c = tileCoords(pendingPts[i].lat, pendingPts[i].lon, TERRARIUM_ZOOM);
        var key = c.xtile + "/" + c.ytile;
        if (!tileGroups[key]) { tileGroups[key] = []; tileXY[key] = { xtile: c.xtile, ytile: c.ytile }; }
        tileGroups[key].push({ origIdx: pendingIdx[i], pt: pendingPts[i], px: c.px, py: c.py });
    }

    // ── Step 3: also fetch neighbour tiles for boundary points ─
    var tilesToFetch = {};
    Object.keys(tileGroups).forEach(function (key) { tilesToFetch[key] = tileXY[key]; });
    Object.keys(tileGroups).forEach(function (key) {
        var pts = tileGroups[key];
        for (var i = 0; i < pts.length; i++) {
            var p = pts[i];
            var dx = p.px < 1 ? -1 : p.px > 255 ? 1 : 0;
            var dy = p.py < 1 ? -1 : p.py > 255 ? 1 : 0;
            if (dx !== 0) {
                var k = (tileXY[key].xtile + dx) + "/" + tileXY[key].ytile;
                if (!tilesToFetch[k]) tilesToFetch[k] = { xtile: tileXY[key].xtile + dx, ytile: tileXY[key].ytile };
            }
            if (dy !== 0) {
                var k = tileXY[key].xtile + "/" + (tileXY[key].ytile + dy);
                if (!tilesToFetch[k]) tilesToFetch[k] = { xtile: tileXY[key].xtile, ytile: tileXY[key].ytile + dy };
            }
            if (dx !== 0 && dy !== 0) {
                var k = (tileXY[key].xtile + dx) + "/" + (tileXY[key].ytile + dy);
                if (!tilesToFetch[k]) tilesToFetch[k] = { xtile: tileXY[key].xtile + dx, ytile: tileXY[key].ytile + dy };
            }
        }
    });

    // ── Step 4: fetch tiles in parallel ─────────────
    var tileCache = {};
    var fetchPromises = Object.keys(tilesToFetch).map(function (key) {
        return fetchTerrariumTile(tilesToFetch[key].xtile, tilesToFetch[key].ytile)
            .then(function (data) { tileCache[key] = data; })
            .catch(function (e) { console.warn("Terrarium tile " + key + " failed:", e.message); });
    });
    await Promise.all(fetchPromises);

    // ── Step 5: decode each point via bilinear ──────
    var fallbackIdx = [], fallbackPts = [];
    var tileKeys = Object.keys(tileGroups);
    for (var t = 0; t < tileKeys.length; t++) {
        var key = tileKeys[t];
        var pts = tileGroups[key];
        if (!tileCache[key]) {
            // tile fetch failed — queue all its points for fallback
            for (var i = 0; i < pts.length; i++) { fallbackIdx.push(pts[i].origIdx); fallbackPts.push(pts[i].pt); }
            continue;
        }
        var getPixel = makeGetPixel(tileCache, tileXY[key].xtile, tileXY[key].ytile);
        for (var i = 0; i < pts.length; i++) {
            var p = pts[i];
            // Probe the four bilinear neighbours. If any are null (neighbour
            // tile missing), fall back for this point only.
            var x0 = Math.floor(p.px), y0 = Math.floor(p.py);
            var ok = getPixel(x0, y0) !== null && getPixel(x0 + 1, y0) !== null
                  && getPixel(x0, y0 + 1) !== null && getPixel(x0 + 1, y0 + 1) !== null;
            if (!ok) { fallbackIdx.push(p.origIdx); fallbackPts.push(p.pt); continue; }
            var elev = bilinearSample(getPixel, p.px, p.py);
            var entry = { lat: p.pt.lat, lon: p.pt.lon, elevation: elev };
            results[p.origIdx] = entry;
            toCache.push({ key: "elev4:" + p.pt.lat.toFixed(5) + ":" + p.pt.lon.toFixed(5), value: entry });
        }
    }

    // ── Step 6: Open-Meteo fallback for failed points ─
    if (fallbackPts.length > 0) {
        console.warn("Terrarium failed for " + fallbackPts.length + " points, falling back to Open-Meteo");
        for (var b = 0; b < fallbackPts.length; b += 100) {
            var batch = fallbackPts.slice(b, b + 100);
            var batchIdx = fallbackIdx.slice(b, b + 100);
            var lats = batch.map(function (p) { return p.lat.toFixed(5); }).join(",");
            var lons = batch.map(function (p) { return p.lon.toFixed(5); }).join(",");
            try {
                var resp = await fetchWithTimeout(
                    "https://api.open-meteo.com/v1/elevation?latitude=" + lats + "&longitude=" + lons,
                    null, 20000);
                if (!resp.ok) throw new Error("HTTP " + resp.status);
                var data = await resp.json();
                var elevArr = data.elevation || [];
                for (var j = 0; j < elevArr.length; j++) {
                    var elev = elevArr[j] != null ? elevArr[j] : 0;
                    var entry = { lat: batch[j].lat, lon: batch[j].lon, elevation: elev };
                    results[batchIdx[j]] = entry;
                    if (elevArr[j] != null) {
                        toCache.push({ key: "elev4:" + entry.lat.toFixed(5) + ":" + entry.lon.toFixed(5), value: entry });
                    }
                }
            } catch (e) {
                console.warn("Open-Meteo fallback failed:", e.message);
                for (var j = 0; j < batch.length; j++) {
                    results[batchIdx[j]] = { lat: batch[j].lat, lon: batch[j].lon, elevation: 0 };
                }
            }
        }
    }

    // One batched write for everything resolved this call (don't await — the
    // caller needs the repaint, not the cache commit).
    cacheSetMany(toCache);

    // Defensive: ensure no null in output
    for (var i = 0; i < results.length; i++) {
        if (!results[i]) results[i] = { lat: points[i].lat, lon: points[i].lon, elevation: 0 };
    }
    return results;
}

// ── Waypoints ──────────────────────────────────────────
function wireMarkerEvents(marker) {
    marker.on("click", function (ev) {
        L.DomEvent.stopPropagation(ev);
        var idx = -1;
        for (var w = 0; w < state.waypoints.length; w++) { if (state.waypoints[w].marker === marker) { idx = w; break; } }
        if (idx < 0) return;
        var wp = state.waypoints[idx];
        if (wp.failed && wp.failReason !== "geo") {
            retryFailedWaypoint(wp);
        } else {
            removeWaypoint(idx);
        }
    });
    marker.on("dragend", async function () {
        var pos = marker.getLatLng();
        var newKey = closestNode(state.graph, pos.lat, pos.lng);
        // If closest node is >200m away, load tiles/paths at drag target first
        if (newKey) {
            var _nk = parseNodeKey(newKey);
            var snapDist = haversine(pos.lat, pos.lng, _nk.lat, _nk.lon);
            if (snapDist > 200) {
                showBanner("Loading paths for this area", "loading");
                await loadTilesOrPaths(pos.lat, pos.lng);
                newKey = closestNode(state.graph, pos.lat, pos.lng);
            }
        } else if (state.graph) {
            // No node found at all — load tiles at drag target
            showBanner("Loading paths for this area", "loading");
            await loadTilesOrPaths(pos.lat, pos.lng);
            newKey = closestNode(state.graph, pos.lat, pos.lng);
        }
        // Enforce the 200 m snap rule on whatever we ended with — the post-load
        // closestNode used to be accepted unconditionally, so a drag into a
        // lake could bind the waypoint to a node far from the pin.
        if (newKey) {
            var _nkCheck = parseNodeKey(newKey);
            if (haversine(pos.lat, pos.lng, _nkCheck.lat, _nkCheck.lon) > 200) newKey = null;
        }
        var wp = null;
        for (var w = 0; w < state.waypoints.length; w++) {
            if (state.waypoints[w].marker === marker) { wp = state.waypoints[w]; break; }
        }
        if (!wp) return;
        if (newKey) {
            var _nk = parseNodeKey(newKey);
            marker.setLatLng([_nk.lat, _nk.lon]);
            wp.lat = _nk.lat;
            wp.lon = _nk.lon;
            wp.nodeKey = newKey;
            // A drag that lands on a path settles a still-pending or failed pin.
            // Bumping resolveId tells the original resolution (still awaiting
            // in addWaypointAt / retryFailedWaypoint) that it's been superseded
            // — without this it later snapped the pin back to the first tap,
            // or marked a now-routed pin as failed.
            wp.resolveId = (wp.resolveId || 0) + 1;
            if (wp.pending || wp.failed) {
                wp.pending = false;
                wp.failed = false;
                wp.failReason = null;
                updateMarkerNumber(wp, state.waypoints.indexOf(wp) + 1);
            }
        } else {
            // Nothing routable at the drop point — snap the pin back so marker
            // and drawn route can't silently disagree, and say why.
            marker.setLatLng([wp.lat, wp.lon]);
            showBanner("No path near there — drop the pin on a road or footpath", "hint");
            setTimeout(function () {
                var el = document.getElementById("info-banner");
                if (el.dataset.type === "hint" && el.textContent.indexOf("No path near there") === 0) showBanner("");
            }, 2500);
        }
        updateRoute();
    });
}

function onMapClick(e) { addWaypointAt(e.latlng.lat, e.latlng.lng); }

async function addWaypointAt(lat, lon, opts) {
    var num = state.waypoints.length + 1;
    // Re-placing pins the user dropped earlier (autosave/share restore, Clear
    // → Undo) isn't a new pin drop; counting it sent N pin-drops per reload.
    if (!(opts && opts.restore)) track("pin-drop", { n: num });

    // Synchronous fast path: if state.graph already has a usable node within 200m
    // of the tap, create the marker directly in ready state — no red flash.
    var fastNk = null;
    if (state.graph) {
        fastNk = closestNode(state.graph, lat, lon);
        if (fastNk) {
            var _fnk = parseNodeKey(fastNk);
            var fastDist = haversine(lat, lon, _fnk.lat, _fnk.lon);
            if (fastDist > 200) fastNk = null;
        }
    }

    if (fastNk) {
        var _fnk = parseNodeKey(fastNk);
        var fastSnapLat = _fnk.lat;
        var fastSnapLon = _fnk.lon;
        var fastDisplayLat = (opts && opts.exactPosition) ? lat : fastSnapLat;
        var fastDisplayLon = (opts && opts.exactPosition) ? lon : fastSnapLon;
        var fastMarker = createNumberedMarker(fastDisplayLat, fastDisplayLon, num);
        wireMarkerEvents(fastMarker);
        state.waypoints.push({ lat: fastDisplayLat, lon: fastDisplayLon, marker: fastMarker, nodeKey: fastNk });
        updateRoute();
        return;
    }

    // Slow path: paths need to be loaded. Render marker in pending state immediately,
    // resolve async, transition to ready or failed.
    var marker = createNumberedMarker(lat, lon, num, "pending");
    wireMarkerEvents(marker);

    var wp = { lat: lat, lon: lon, marker: marker, nodeKey: null, pending: true, resolveId: 1 };
    state.waypoints.push(wp);
    loopOnRouteChange();   // a lone pending pin shows the loop chip disabled until it snaps
    var rid = wp.resolveId;

    try {
        var nk = await resolveWaypointNode(lat, lon);
        if (wp.resolveId !== rid) return; // dragged into place meanwhile
        if (!nk) {
            var why = await failedReason(lat, lon);
            if (wp.resolveId === rid) markWaypointFailed(wp, why);
            return;
        }
        var liveIdx = state.waypoints.indexOf(wp);
        if (liveIdx < 0) return;

        var _nk = parseNodeKey(nk);
        var snapLat = _nk.lat;
        var snapLon = _nk.lon;
        var displayLat = (opts && opts.exactPosition) ? lat : snapLat;
        var displayLon = (opts && opts.exactPosition) ? lon : snapLon;

        wp.lat = displayLat;
        wp.lon = displayLon;
        wp.nodeKey = nk;
        wp.pending = false;
        marker.setLatLng([displayLat, displayLon]);
        setMarkerState(marker, liveIdx + 1, "ready");
        updateRoute();
    } catch (e) {
        console.warn("addWaypointAt failed:", e);
        if (wp.resolveId === rid) markWaypointFailed(wp);
    }
}

// Inside a tiled city the failure is geographic ("no path here"), not a
// network/Overpass issue, so the default banner would mislead.
async function failedReason(lat, lon) {
    return (await isInTiledCity(lat, lon))
        ? "No path nearby — tap a road or footpath"
        : null;
}

// Helper: run the existing 3-stage path-resolution logic and return the closest-node key,
// or null if no usable node could be found.
async function resolveWaypointNode(lat, lon) {
    if (!state.graph) {
        await loadTilesOrPaths(lat, lon);
        if (!state.graph) return null;
    }
    var nk = closestNode(state.graph, lat, lon);
    if (!nk) {
        await loadTilesOrPaths(lat, lon);
        nk = closestNode(state.graph, lat, lon);
        if (!nk) return null;
    }
    var _nk = parseNodeKey(nk);
    var snapDist = haversine(lat, lon, _nk.lat, _nk.lon);
    if (snapDist > 200) {
        // In a tiled city, coverage is already complete — Overpass would just
        // re-fetch the same bank paths (e.g. tap in the middle of the Swan
        // River) and flicker the retry banner. Skip it.
        if (await isInTiledCity(lat, lon)) {
            await loadTilesForLocation(lat, lon);
        } else {
            await loadPaths(lat, lon);
        }
        nk = closestNode(state.graph, lat, lon);
        if (!nk) return null;
        var _nk2 = parseNodeKey(nk);
        var snapDist2 = haversine(lat, lon, _nk2.lat, _nk2.lon);
        if (snapDist2 > 200) return null;
    }
    return nk;
}

// Helper: mark a waypoint as failed, attaching the visual amber retry state.
function markWaypointFailed(wp, reason) {
    var idx = state.waypoints.indexOf(wp);
    if (idx < 0) return;
    wp.pending = false;
    wp.failed = true;
    // `reason` is only set for a geographic failure (see failedReason).
    wp.failReason = reason ? "geo" : "net";
    setMarkerState(wp.marker, idx + 1, failedMarkerState(wp));
    showBanner(failedPinMessage());
    renderLoopUi();   // a failed lone pin hides the loop chip
}

// A failed pin is skipped by the route, so the route can look fine while the
// pin the user dropped is being ignored. This message is what says so, and it
// stays up for as long as any pin is failed.
function failedPinMessage() {
    for (var i = 0; i < state.waypoints.length; i++) {
        var w = state.waypoints[i];
        if (!w.failed) continue;
        return w.failReason === "geo"
            ? "Pin " + (i + 1) + " isn't on a path. Drag it onto a road, or tap it to remove."
            : "Could not load paths. Tap pin " + (i + 1) + " to retry.";
    }
    return "";
}

// The pins the route is actually built from: failed pins are skipped.
function liveWaypoints() {
    return state.waypoints.filter(function (w) { return !w.failed; });
}

async function retryFailedWaypoint(wp) {
    if (!wp.failed) return;
    var idx = state.waypoints.indexOf(wp);
    if (idx < 0) return;

    wp.failed = false;
    wp.failReason = null;
    wp.pending = true;
    setMarkerState(wp.marker, idx + 1, "pending");
    renderLoopUi();
    var rid = wp.resolveId = (wp.resolveId || 0) + 1;

    try {
        var nk = await resolveWaypointNode(wp.lat, wp.lon);
        if (wp.resolveId !== rid) return; // dragged into place meanwhile
        if (!nk) {
            var why = await failedReason(wp.lat, wp.lon);
            if (wp.resolveId === rid) markWaypointFailed(wp, why);
            return;
        }
        var liveIdx = state.waypoints.indexOf(wp);
        if (liveIdx < 0) return;
        var _nk = parseNodeKey(nk);
        var snapLat = _nk.lat;
        var snapLon = _nk.lon;
        wp.lat = snapLat;
        wp.lon = snapLon;
        wp.nodeKey = nk;
        wp.pending = false;
        wp.marker.setLatLng([snapLat, snapLon]);
        setMarkerState(wp.marker, liveIdx + 1, "ready");
        updateRoute();
    } catch (e) {
        console.warn("retryFailedWaypoint failed:", e);
        if (wp.resolveId === rid) markWaypointFailed(wp);
    }
}

function removeWaypoint(idx) {
    if (idx < 0 || idx >= state.waypoints.length) return;
    state.map.removeLayer(state.waypoints[idx].marker);
    state.waypoints.splice(idx, 1);
    for (var i = 0; i < state.waypoints.length; i++) updateMarkerNumber(state.waypoints[i], i + 1);
    updateRoute();
    // Awareness for accidental taps mid-pan (tap-to-delete is deliberate — no
    // undo — but the deletion shouldn't be silent). Below 2 waypoints the
    // emptied map already makes it obvious.
    if (state.waypoints.length >= 2) {
        showBanner("Waypoint " + (idx + 1) + " removed", "hint");
        setTimeout(function () {
            var el = document.getElementById("info-banner");
            if (el.dataset.type === "hint" && el.textContent.indexOf("removed") !== -1) showBanner("");
        }, 1500);
    }
}

// ── Route drawing ──────────────────────────────────────
// Parse a "lat,lon" node-key string into floats. Centralises the split+parseFloat
// idiom that was repeated ~10× (each an index-fiddling bug surface).
function parseNodeKey(nk) {
    var parts = nk.split(",");
    return { lat: parseFloat(parts[0]), lon: parseFloat(parts[1]) };
}

// Append src[start..] onto dst in place. Avoids `dst.push.apply(dst, src)` /
// `dst.push(...src)`, both of which spread the source as call arguments and
// throw RangeError once a route gets long enough to exceed the engine arg cap.
function pushAll(dst, src, start) {
    for (var i = start || 0; i < src.length; i++) dst.push(src[i]);
}

// The whole out-and-back as one line: the outbound, then the way home. On a
// bike the way home is routed on its own (one-ways can send it elsewhere), so
// use that when routeReturn found one; otherwise it is the outbound reversed.
function withReturn(coords) {
    if (state.mode !== "outback" || coords.length < 2) return coords;
    var back = state.returnCoords;
    if (back && back.length > 1) return coords.concat(back.slice(1));
    return coords.concat(coords.slice().reverse().slice(1));
}

// Bike out-and-back: route each leg home in reverse (last pin back to the
// first) rather than mirroring the outbound, which rode the wrong way down any
// one-way it used and understated the distance. Returns the coords home, or
// null to keep the mirror: a leg home that fails, or a way home that is just
// the outbound reversed. Returns "superseded" if a newer route started.
async function routeReturn(live, outboundCoords, gen) {
    var back = [];
    for (var j = live.length - 1; j >= 1; j--) {
        var seg = await resolveSegment(live[j], live[j - 1], gen);
        if (seg.superseded || gen !== _routeGen) return "superseded";
        var r = seg.result;
        if (!r || r.path.length < 1) return null;
        pushAll(back, pathToCoords(r.path), back.length === 0 ? 0 : 1);
    }
    if (back.length < 2) return null;
    var mirror = outboundCoords.slice().reverse();
    if (mirror.length === back.length) {
        var same = true;
        for (var k = 0; k < back.length && same; k++) {
            same = back[k][0] === mirror[k][0] && back[k][1] === mirror[k][1];
        }
        if (same) return null;
    }
    return back;
}

var _routeGen = 0;

// A segment needs the Overpass gap-fill if the direct graph route is missing or
// implausibly indirect (legNeedsGapFill in routing.js, shared with the loop generator).

// Resolve a routed path between two waypoints, gap-filling if needed. Returns
// { result } normally, or { superseded: true } if a newer updateRoute() bumped the
// generation while we awaited the gap-fill. This is NOT the whole concurrency
// guard: even with no gap-fill, awaiting this yields, so the caller re-checks
// `gen !== _routeGen` after every await before mutating shared route state
// (see updateRoute; test/concurrency-check.md, fast-path case).
async function resolveSegment(fromWp, toWp, gen) {
    // A pending/failed endpoint (nodeKey null) can't be routed — dijkstra would
    // return null and we'd fire the multi-fetch gap-fill for a leg whose
    // endpoint was never resolved. Draw the red fallback and let the waypoint's
    // own resolution (or tap-to-retry) trigger the re-route.
    if (!fromWp.nodeKey || !toWp.nodeKey) return { result: null };
    // Two pins on the same path node (a tap on an existing pin, or "closing"
    // a route by hand) are a zero-length leg, not a failed one: the search's
    // one-node path used to trip the gap-fill and draw a red "no connection".
    if (fromWp.nodeKey === toWp.nodeKey) return { result: { dist: 0, path: [fromWp.nodeKey] } };
    var result = dijkstra(state.graph, fromWp.nodeKey, toWp.nodeKey);
    var straight = haversine(fromWp.lat, fromWp.lon, toWp.lat, toWp.lon);
    // Compare GEOMETRIC path length against the straight line — result.dist is
    // the weighted cost (road weights × node multipliers), which overstates
    // "detour" on penalised surfaces (trunk ×2.5, bike-over-steps ×5) and made
    // perfectly valid legs re-trigger the multi-fetch gap-fill on every recompute.
    var needsGapFill = !result || result.path.length < 2 ||
        legNeedsGapFill(result.path, straight);
    if (needsGapFill) {
        result = await fillGapAndRetry(fromWp, toWp, gen);
        if (gen !== _routeGen) return { superseded: true };
    }
    return { result: result };
}

// Post-draw tail: banner, markers, distance, elevation (with out-&-back doubling),
// share hash, autosave. Runs after all awaits/gen-checks, so it's race-free.
function finalizeRoute(allRouteCoords, routeOk) {
    if (!routeOk) showBanner("Red segments have no footpath connection — try dragging a waypoint onto a nearby road");
    else showBanner("");
    addMidpointMarkers();
    updateDistance();
    debouncedFetchElevation(withReturn(allRouteCoords));
    // The route changed, so the POI corridor did too. Debounced: a waypoint
    // drag re-finalises continuously and this collapses to one refresh.
    if (anyPoisVisible()) debouncedRefreshPois();
    updateShareHash();
    saveRoute();
    // Only a route that actually connected counts as built — a red-segment
    // route is a failed attempt, and counting it would inflate the funnel with
    // the exact cases the app didn't serve. updateDistance() ran above, so
    // state.totalDistMetres is current before the debounce timer reads it.
    if (routeOk) trackRouteBuiltDebounced();
}

async function updateRoute() {
    // The "Loop ▸" chip follows the pins (and may settle a loop). Must stay before the
    // first await: loopRedraw's `applying` flag only covers this synchronous start.
    loopOnRouteChange();
    var gen = ++_routeGen;
    clearTimeout(_elevationTimer); // the previous route's pending elevation fetch is moot
    // The old route's samples no longer describe the map: the km/mi toggle and
    // Save both read lastElevationData, and would otherwise resurrect a cleared
    // chart or store the previous route's ascent. The fetch for THIS route
    // refills it.
    state.lastElevationData = [];
    clearRouteLayers(true); // keep waypoints; we're redrawing the geometry between them
    var live = liveWaypoints(); // failed pins are skipped by the route
    document.getElementById("distance-pill").disabled = live.length < 2;

    if (live.length < 2) {
        updateDistance();
        updateElevation([]);
        // Keep the failed-pin message up (but never over a loading/hint banner).
        var emptyBanner = document.getElementById("info-banner");
        var failMsg = failedPinMessage();
        if (failMsg && !emptyBanner.dataset.type) showBanner(failMsg);
        // Keep the share hash and autosave in sync even below 2 waypoints —
        // otherwise Clear (or deleting down to 1) leaves the old route in the
        // URL and in autosave, and it resurrects on the next reload. Safe at
        // boot: loadFromHash() has already read the incoming hash before any
        // updateRoute() can run.
        updateShareHash();
        saveRoute();
        cancelRouteBuilt();
        // Route gone (Clear, or deleted down to one pin) — the corridor filter
        // has nothing to narrow to, so let the area view come back.
        if (anyPoisVisible()) debouncedRefreshPois();
        return;
    }

    var allRouteCoords = [];
    // Geometry for the route casing — successful legs only. A solid casing
    // under the red dashed "no connection" fallback would fill its gaps and
    // read as a solid line, hiding the very thing the dashes signal.
    var outlineCoords = [];
    var routeOk = true;

    // Draw each leg between consecutive waypoints.
    for (var i = 1; i < live.length; i++) {
        var fromWp = live[i-1], toWp = live[i];
        var seg = await resolveSegment(fromWp, toWp, gen);
        // resolveSegment only reports `superseded` after a gap-fill, but every
        // await yields: restoring a route re-adds its pins back to back, each
        // firing updateRoute, so an older pass resumes here after a newer one
        // has cleared the map. Re-check gen, or it draws onto the newer route —
        // its closingLine then gets overwritten in the single state slot and
        // is left on the map for good (stale dashed "back to start" legs).
        if (seg.superseded || gen !== _routeGen) return;
        var result = seg.result;
        if (result && result.path.length > 1) {
            var segCoords = pathToCoords(result.path);
            state.routeSegments.push(segCoords);
            var line = L.polyline(segCoords, { color: "#6ee7b7", weight: 4, opacity: 0.9 }).addTo(state.map);
            state.routeLines.push(line);
            outlineCoords.push(segCoords);
            pushAll(allRouteCoords, segCoords, allRouteCoords.length === 0 ? 0 : 1);
        } else if (result && result.path.length === 1) {
            // Zero-length leg (two pins on one node): nothing to draw. Keep the
            // segment slot so routeSegments stays one entry per leg.
            var dot = pathToCoords(result.path);
            state.routeSegments.push(dot);
            if (allRouteCoords.length === 0) pushAll(allRouteCoords, dot, 0);
        } else {
            var fallback = [[fromWp.lat, fromWp.lon], [toWp.lat, toWp.lon]];
            state.routeSegments.push(fallback);
            var fline = L.polyline(fallback, { color: "#ef4444", weight: 3, opacity: 0.7, dashArray: "8 8" }).addTo(state.map);
            state.routeLines.push(fline);
            pushAll(allRouteCoords, fallback, allRouteCoords.length === 0 ? 0 : 1);
            routeOk = false;
        }
    }

    // Bike out-and-back: route the way home on its own. Drawn as a fainter
    // dashed line, and only where it differs from the outbound reversed.
    if (state.mode === "outback" && state.profile === "bike" && routeOk && live.length >= 2) {
        var back = await routeReturn(live, allRouteCoords, gen);
        if (back === "superseded" || gen !== _routeGen) return;
        if (back) {
            state.returnCoords = back;
            state.returnLine = L.polyline(back, { color: "#6ee7b7", weight: 3, opacity: 0.6, dashArray: "4 8" }).addTo(state.map);
            outlineCoords.push(back);
        }
    }

    // Loop mode: close the loop from last waypoint back to the first.
    if (state.mode === "loop" && live.length >= 2) {
        var lastWp = live[live.length-1], firstWp = live[0];
        var closeSeg = await resolveSegment(lastWp, firstWp, gen);
        if (closeSeg.superseded || gen !== _routeGen) return; // see the leg loop above
        var closeResult = closeSeg.result;
        if (closeResult && closeResult.path.length === 1) {
            // The last pin is on the start's node: the loop is already closed.
            state.closingCoords = null;
        } else if (closeResult && closeResult.path.length > 1) {
            var closeCoords = pathToCoords(closeResult.path);
            state.closingCoords = closeCoords;
            state.closingLine = L.polyline(closeCoords, { color: "#6ee7b7", weight: 4, opacity: 0.6, dashArray: "10 6" }).addTo(state.map);
            pushAll(allRouteCoords, closeCoords, 1);
            outlineCoords.push(closeCoords);
        } else {
            // Same treatment as a failed intermediate leg: the straight-line
            // fallback counts toward the route coords (so the elevation x-axis
            // matches the distance pill) and fails routeOk (so the red-segment
            // warning shows instead of a clean success).
            var closeFallback = [[lastWp.lat, lastWp.lon], [firstWp.lat, firstWp.lon]];
            state.closingCoords = closeFallback;
            state.closingLine = L.polyline(closeFallback, { color: "#ef4444", weight: 3, opacity: 0.5, dashArray: "8 8" }).addTo(state.map);
            pushAll(allRouteCoords, closeFallback, 1);
            routeOk = false;
        }
    }

    // Casing: a dark line under the route so it separates from whatever the
    // basemap puts beneath it — satellite photography and OpenTopoMap's orange
    // roads both compete with a bare 4 px line. state.routeOutline has been
    // declared and cleaned up since before this change and was never actually
    // created; this fills it in. bringToBack keeps it under the coloured line
    // (same pane, so paint order is insertion order) while staying above the
    // tile pane, which Leaflet keeps separate.
    //
    // The gradient version of the route does not use this: leaflet-hotline
    // draws its own outline, widened to match below.
    if (outlineCoords.length > 0) {
        state.routeOutline = L.polyline(outlineCoords, {
            color: "#000", weight: ROUTE_CASING_WEIGHT, opacity: 0.5, lineCap: "round", lineJoin: "round",
        }).addTo(state.map);
        state.routeOutline.bringToBack();
    }

    finalizeRoute(allRouteCoords, routeOk);
}

var _elevationTimer = null;
function debouncedFetchElevation(coords) {
    clearTimeout(_elevationTimer);
    // The generation is captured NOW, when this route finalised — reading it
    // when the timer fired let a timer from a cleared/replaced route adopt the
    // newer generation and pass the guard (ghost gradient on an empty map).
    var gen = _routeGen;
    _elevationTimer = setTimeout(function () { fetchRouteElevation(coords, gen); }, 400);
}

// ── Points of interest: public toilets + drinking water ──
function poiIcon(amenity) {
    var glyph = amenity === "toilets" ? "🚻" : "💧";
    return L.divIcon({
        html: '<div class="poi-marker poi-' + amenity + '">' + glyph + '</div>',
        className: "",
        iconSize: [22, 22],
        iconAnchor: [11, 11],
    });
}

function poiPopupHtml(p) {
    var heading = p.amenity === "toilets" ? "Public toilet" : "Drinking water";
    var parts = [];
    if (p.name) parts.push("<strong>" + escapeText(p.name) + "</strong>");
    parts.push(heading);
    var tags = [];
    if (p.access && p.access !== "yes") tags.push("Access: " + escapeText(p.access));
    if (p.fee === "yes") tags.push("Fee applies");
    else if (p.fee === "no") tags.push("Free");
    if (p.wheelchair === "yes") tags.push("♿ Wheelchair accessible");
    else if (p.wheelchair === "limited") tags.push("♿ Limited access");
    if (p.changing_table) tags.push("Changing table");
    if (p.opening_hours) tags.push(escapeText(p.opening_hours));
    if (tags.length) parts.push('<span style="color:#808390;font-size:12px;">' + tags.join(" · ") + '</span>');
    return parts.join("<br>");
}

function escapeText(s) {
    var d = document.createElement("div");
    d.textContent = s || "";
    return d.innerHTML;
}

var _poiGen = 0;
async function refreshPois() {
    // Generation guard: two overlapping refreshes (toggle click + moveend
    // debounce, with loadPois taking seconds on an Overpass miss) both read
    // state.poiMarkers before either wrote it — the later finisher overwrote
    // the array and orphaned the earlier call's markers on the map, untracked
    // and unremovable by the toggle-off loop.
    var gen = ++_poiGen;
    if (!state.map) return;
    // Clear and stop when either type is off, OR when there is no pin yet.
    // Without the waypoint check, a first load with the toggles remembered
    // from last session painted every toilet in the city — hundreds of pins
    // over an empty map, anchored to nothing. POIs appear once there is a pin
    // to relate them to, and the anchor tightens to the route once one exists.
    if (!anyPoisVisible() || state.waypoints.length === 0) {
        for (var i = 0; i < state.poiMarkers.length; i++) state.map.removeLayer(state.poiMarkers[i]);
        state.poiMarkers = [];
        return;
    }
    var c = state.map.getCenter();
    var pois = await loadPois(c.lat, c.lng);
    if (gen !== _poiGen) return; // a newer refresh owns reconciliation
    // Once a route exists it already answers "where am I going", so narrow the
    // pins to what's actually on the way — a toggle-on in central Singapore
    // otherwise drops ~570 markers on the map when the run passes about 19.
    // With no route, the area view stays: that's the only thing that can
    // answer "what's around here" while you're still deciding.
    if (pois) pois = filterPoisNearRoute(pois, poiAnchorLines(), POI_ROUTE_CORRIDOR_M);
    // User may have toggled everything off during the fetch.
    if (!anyPoisVisible()) {
        for (var j = 0; j < state.poiMarkers.length; j++) state.map.removeLayer(state.poiMarkers[j]);
        state.poiMarkers = [];
        return;
    }
    if (!pois) return;
    // Reconcile by id: keep markers already on the map that still apply, add
    // new ones, drop old ones. Avoids the mid-pan "disappear then reappear"
    // flicker caused by the old clear-then-refetch order.
    var keep = {};
    for (var k = 0; k < pois.length; k++) {
        var p = pois[k];
        if (p.amenity === "toilets" && !state.showToilets) continue;
        if (p.amenity === "drinking_water" && !state.showWater) continue;
        keep[p.id] = p;
    }
    // Remove markers for POIs no longer in the visible set.
    var surviving = [];
    for (var m = 0; m < state.poiMarkers.length; m++) {
        var existing = state.poiMarkers[m];
        if (keep[existing._poiId]) {
            surviving.push(existing);
            delete keep[existing._poiId]; // mark as already rendered
        } else {
            state.map.removeLayer(existing);
        }
    }
    state.poiMarkers = surviving;
    // Add markers for newly-in-scope POIs.
    var ids = Object.keys(keep);
    for (var n = 0; n < ids.length; n++) {
        var p2 = keep[ids[n]];
        var marker = L.marker([p2.lat, p2.lon], {
            icon: poiIcon(p2.amenity),
            zIndexOffset: -150,
        });
        marker._poiId = p2.id;
        marker.bindPopup(poiPopupHtml(p2), { maxWidth: 240 });
        marker.addTo(state.map);
        state.poiMarkers.push(marker);
    }
}

// Route casing width. The coloured route line is weight 4, so 8 leaves 2 px of
// dark either side — the same margin leaflet-hotline draws around the gradient
// version, so the route reads identically before and after elevation loads.
var ROUTE_CASING_WEIGHT = 8;

// Shortest segment allowed to set the headline "max gradient". Elevation
// samples sit ~50 m apart, so this only ever excludes the short final segment
// sampleRoute appends at the route's end.
var MIN_GRADIENT_SEGMENT_M = 10;

// How far off the route — or off a lone dropped pin, before a route exists —
// a toilet or fountain still counts as "on the way".
// 400 m is a detour of under half a kilometre out and back — far enough to
// catch a fountain on the next parallel street, tight enough that the map
// stops being a pincushion.
var POI_ROUTE_CORRIDOR_M = 400;

// What the POI corridor measures against, as [lat, lon] polylines.
//
// Prefers the drawn route (an out-and-back home that mirrors the outbound
// retraces the same corridor; a bike one routed home on its own adds its line). Falls back to the waypoints themselves as
// zero-length segments, so a single dropped pin still anchors the corridor —
// otherwise one pin means no route, no lines, and filterPoisNearRoute reading
// that as "don't filter" would put the whole city back on the map.
// distPointToSegmentMetres measures to the point when a segment has no length.
//
// Returns empty only when there are no waypoints at all, which refreshPois
// short-circuits before ever calling this.
function poiAnchorLines() {
    var lines = [];
    for (var i = 0; i < state.routeSegments.length; i++) {
        if (state.routeSegments[i] && state.routeSegments[i].length > 1) lines.push(state.routeSegments[i]);
    }
    if (state.mode === "loop" && state.closingCoords && state.closingCoords.length > 1) {
        lines.push(state.closingCoords);
    }
    // A bike out-and-back's way home can take other streets.
    if (state.mode === "outback" && state.returnCoords && state.returnCoords.length > 1) {
        lines.push(state.returnCoords);
    }
    if (lines.length > 0) return lines;
    for (var w = 0; w < state.waypoints.length; w++) {
        lines.push([[state.waypoints[w].lat, state.waypoints[w].lon],
                    [state.waypoints[w].lat, state.waypoints[w].lon]]);
    }
    return lines;
}

var _poiTimer = null;
function debouncedRefreshPois() {
    clearTimeout(_poiTimer);
    _poiTimer = setTimeout(refreshPois, 800);
}

// ── Midpoint markers (drag to insert waypoint) ─────────
function addMidpointMarkers() {
    clearLayerArray("midpointMarkers");
    // Failed pins aren't part of the route, so the route's legs (and
    // routeSegments) are indexed by the live pins, not by state.waypoints.
    var live = liveWaypoints();
    if (live.length < 2) return;

    // Add midpoint between each consecutive pair
    var pairs = [];
    for (var i = 0; i < live.length - 1; i++) {
        pairs.push({ afterIdx: i });
    }
    // Loop closing midpoint
    if (state.mode === "loop" && live.length >= 2) {
        pairs.push({ afterIdx: live.length - 1, closing: true });
    }

    for (var p = 0; p < pairs.length; p++) {
        (function (pair) {
            var fromIdx = pair.afterIdx;
            var toIdx = pair.closing ? 0 : fromIdx + 1;

            // Find midpoint along the actual routed segment
            var segCoords;
            if (pair.closing && state.closingCoords) {
                segCoords = state.closingCoords;
            } else if (!pair.closing && state.routeSegments[fromIdx]) {
                segCoords = state.routeSegments[fromIdx];
            }

            var midLat, midLon;
            if (segCoords && segCoords.length >= 2) {
                // Walk along segment to find the geographic midpoint
                var totalDist = 0;
                for (var s = 1; s < segCoords.length; s++) {
                    totalDist += haversine(segCoords[s-1][0], segCoords[s-1][1], segCoords[s][0], segCoords[s][1]);
                }
                var halfDist = totalDist / 2, acc = 0;
                midLat = segCoords[0][0];
                midLon = segCoords[0][1];
                for (var s = 1; s < segCoords.length; s++) {
                    var d = haversine(segCoords[s-1][0], segCoords[s-1][1], segCoords[s][0], segCoords[s][1]);
                    // `d > 0` guards the division below. A zero-length step makes
                    // ratio = (halfDist - acc) / 0, and on a fully degenerate
                    // segment (every coord identical, so totalDist and halfDist
                    // are both 0) that is 0/0 = NaN on the FIRST iteration —
                    // which reached Leaflet as "Invalid LatLng object: (NaN,
                    // NaN)" and threw out of addMidpointMarkers, killing the
                    // rest of finalizeRoute. Seen 2026-08-04 from a restored
                    // autosave. Skipping zero-length steps leaves midLat/midLon
                    // at the seed above, which is correct: a segment of zero
                    // length IS its own midpoint.
                    if (d > 0 && acc + d >= halfDist) {
                        var ratio = (halfDist - acc) / d;
                        midLat = segCoords[s-1][0] + ratio * (segCoords[s][0] - segCoords[s-1][0]);
                        midLon = segCoords[s-1][1] + ratio * (segCoords[s][1] - segCoords[s-1][1]);
                        break;
                    }
                    acc += d;
                }
            } else {
                // Fallback to straight-line midpoint
                var from = live[fromIdx];
                var to = live[toIdx];
                midLat = (from.lat + to.lat) / 2;
                midLon = (from.lon + to.lon) / 2;
            }

            // Last line of defence: a non-finite coordinate here (corrupt stored
            // route, degenerate geometry) makes L.marker THROW, which aborts the
            // whole loop and the rest of finalizeRoute with it. A midpoint handle
            // is a convenience affordance — dropping one is invisible, losing the
            // route redraw is not. Skip it and carry on.
            // `return`, not `continue`: this loop body is an IIFE, so `continue`
            // would be a SyntaxError. Returning skips just this pair.
            if (!isFinite(midLat) || !isFinite(midLon)) return;

            var icon = L.divIcon({
                html: '<div class="wp-midpoint"></div>',
                className: "",
                iconSize: [18, 18],
                iconAnchor: [9, 9],
            });

            var mid = L.marker([midLat, midLon], {
                icon: icon,
                draggable: true,
                zIndexOffset: -50,
            }).addTo(state.map);

            mid.on("dragend", async function () {
                var pos = mid.getLatLng();
                // Insert a new waypoint after fromIdx
                var insertIdx = pair.closing ? state.waypoints.length : state.waypoints.indexOf(live[fromIdx]) + 1;

                // Snap to graph under the same 200 m rule every other snap
                // site enforces — the old unconditional closestNode could bind
                // the new waypoint up to ~3.5 km away, or (on a null) mint a
                // synthetic nodeKey that isn't in the graph, so every leg
                // through it failed to route. Same recovery as the pin drag:
                // one tile/path load at the target before giving up.
                var nk = state.graph ? nodeKeyWithinSnap({ lat: pos.lat, lon: pos.lng }) : null;
                if (!nk) {
                    showBanner("Loading paths for this area", "loading");
                    await loadTilesOrPaths(pos.lat, pos.lng);
                    nk = nodeKeyWithinSnap({ lat: pos.lat, lon: pos.lng });
                }
                if (!nk) {
                    showBanner("No path near there — drop the point on a road or footpath", "hint");
                    addMidpointMarkers(); // snap the dragged handle back onto the route
                    return;
                }
                var _nk = parseNodeKey(nk);
                var snapLat = _nk.lat, snapLon = _nk.lon;

                var num = insertIdx + 1;
                var marker = createNumberedMarker(snapLat, snapLon, num);
                wireMarkerEvents(marker);

                var wp = { lat: snapLat, lon: snapLon, marker: marker, nodeKey: nk };
                state.waypoints.splice(insertIdx, 0, wp);

                // Renumber all markers
                for (var i = 0; i < state.waypoints.length; i++) {
                    updateMarkerNumber(state.waypoints[i], i + 1);
                }

                updateRoute();
            });

            state.midpointMarkers.push(mid);
        })(pairs[p]);
    }
}

// ── Distance ───────────────────────────────────────────
function updateDistance() {
    var total = 0;
    for (var s = 0; s < state.routeSegments.length; s++) {
        var seg = state.routeSegments[s];
        for (var i = 1; i < seg.length; i++) total += haversine(seg[i-1][0], seg[i-1][1], seg[i][0], seg[i][1]);
    }
    if (state.mode === "loop" && state.closingCoords) {
        var cl = state.closingCoords;
        for (var i = 1; i < cl.length; i++) total += haversine(cl[i-1][0], cl[i-1][1], cl[i][0], cl[i][1]);
    } else if (state.mode === "outback") {
        var back = state.returnCoords;
        if (back && back.length > 1) {
            for (var b = 1; b < back.length; b++) total += haversine(back[b-1][0], back[b-1][1], back[b][0], back[b][1]);
        } else {
            total *= 2;
        }
    }
    // oneway: use raw total as-is

    state.totalDistMetres = total;
    var distText;
    if (state.useMiles) {
        distText = (total / 1609.344).toFixed(1) + " mi";
    } else {
        distText = (total / 1000).toFixed(1) + " km";
    }
    document.getElementById("distance-display").textContent = distText;
    updateDistanceMarkers();
}

// ── Distance markers ───────────────────────────────────

// Single source of truth for the round-distance interval, shared by the
// on-map km pills and the elevation chart's x-axis ticks — the two surfaces
// must always speak the same distance language (pill "6k" ↔ gridline 6).
//
// Bands match the split a runner at that distance actually thinks in, not
// just map density: building to 5k you count every km; at 10–12k you think
// in 2k; from half marathon up it's 5k blocks (how the timing mats fall).
// The 10-unit tier survives for >50k — that's cycling territory, not a run.
function distanceMarkerIntervalUnits(totalUnits) {
    if (state.useMiles) {
        return totalUnits <= 4 ? 1 : totalUnits <= 10 ? 2 : totalUnits <= 35 ? 5 : 10;
    }
    return totalUnits <= 7 ? 1 : totalUnits <= 15 ? 2 : totalUnits <= 50 ? 5 : 10;
}

function updateDistanceMarkers() {
    clearLayerArray("distanceMarkers");
    var unitMetres = state.useMiles ? 1609.344 : 1000;
    var suffix = state.useMiles ? "mi" : "k";
    var totalUnits = state.totalDistMetres / unitMetres;
    if (totalUnits < 1) return;

    // Scale interval by total distance so long routes don't crowd the map.
    var intervalUnits = distanceMarkerIntervalUnits(totalUnits);
    var interval = intervalUnits * unitMetres;

    var coords = [];
    for (var s = 0; s < state.routeSegments.length; s++) {
        var seg = state.routeSegments[s];
        var start = coords.length === 0 ? 0 : 1;
        for (var ci = start; ci < seg.length; ci++) coords.push(seg[ci]);
    }
    if (state.mode === "loop" && state.closingCoords) {
        var cl = state.closingCoords;
        for (var ci = 1; ci < cl.length; ci++) coords.push(cl[ci]);
    }
    // Out-and-back: add the way home (same construction as exportGPX) so the
    // pills continue past the turnaround — updateDistance counts it too, and
    // without the return geometry markers stopped at the halfway point.
    coords = withReturn(coords);
    if (coords.length < 2) return;

    var accumulated = 0, nextMark = interval, markNum = intervalUnits;
    for (var i = 1; i < coords.length; i++) {
        var d = haversine(coords[i-1][0], coords[i-1][1], coords[i][0], coords[i][1]);
        accumulated += d;
        if (d < 1e-6) continue;
        while (accumulated >= nextMark) {
            var ratio = 1 - (accumulated - nextMark) / d;
            var lat = coords[i-1][0] + ratio * (coords[i][0] - coords[i-1][0]);
            var lon = coords[i-1][1] + ratio * (coords[i][1] - coords[i-1][1]);
            var mkr = L.marker([lat, lon], {
                icon: L.divIcon({
                    html: '<div class="km-pill">' + (markNum + suffix) + '</div>',
                    className: "",
                    iconSize: [30, 16],
                    iconAnchor: [15, 8],
                }),
                interactive: false,
                zIndexOffset: -100,
            }).addTo(state.map);
            state.distanceMarkers.push(mkr);
            markNum += intervalUnits;
            nextMark += interval;
        }
    }

    // No end-of-route total pill: the route's final coord IS a waypoint in
    // every mode (wp1 for loop/out-and-back, the last wp for one-way), so the
    // pill always rendered underneath a waypoint circle — only its edges ever
    // showed. The toolbar distance pill already carries the exact total.
}

// ── Elevation profile ──────────────────────────────────
async function fetchRouteElevation(coords, gen) {
    // Same generation guard as updateRoute/resolveSegment: an in-flight fetch
    // for route A must not repaint after route B has redrawn — without this,
    // A's late resolve cleared B's lines and drew A's gradient over them (and
    // left state.lastElevationData, used for GPX <ele>, holding A's samples).
    // `gen` is the route this fetch belongs to (see debouncedFetchElevation).
    if (gen === undefined) gen = _routeGen;
    if (gen !== _routeGen) return;
    if (coords.length < 2) { updateElevation([]); return; }
    var sampled = sampleRoute(coords, 50);
    var locations = sampled.map(function (p) { return { lat: p[0], lon: p[1] }; });
    if (locations.length === 0) { updateElevation([]); return; }

    try {
        var results = await fetchElevation(locations);
        if (gen !== _routeGen) return; // a newer route owns the map now
        state.lastElevationData = results;
        updateElevation(results);
        colourRouteByGradient(results, coords);
    } catch (e) {
        if (gen !== _routeGen) return;
        console.warn("Elevation fetch failed:", e.message);
        state.lastElevationData = [];
        updateElevation([]);
    }
}

function colourRouteByGradient(elevData, routeCoords) {
    elevData = smoothElevations(elevData);
    if (elevData.length < 2) return;
    clearLayerArray("gradientLines"); // never stack a second hotline on an earlier one
    clearLayerArray("routeLines");
    clearLayerSingle("closingLine");
    clearLayerSingle("routeOutline");

    // Draw the full route geometry, not the 50 m elevation samples — the
    // samples cut corners (see gradeAlongRoute).
    var coords = gradeAlongRoute(routeCoords, elevData);

    // Hotline palette: blue (downhill) → green (flat) → yellow → red (uphill)
    // min=-15 maps to 0.0, 0 maps to 0.5, max=+15 maps to 1.0
    var hotline = L.hotline(coords, {
        min: -15,
        max: 15,
        // Stop positions are tuned for a smooth flat plateau (-2..+2 ≈ 0.43..0.57);
        // colours come from GRADE_BANDS so a recolour is a single-source edit.
        palette: {
            0.0:  GRADE_BANDS[0].color,  // very steep downhill
            0.17: GRADE_BANDS[1].color,  // steep downhill
            0.33: GRADE_BANDS[2].color,  // moderate downhill
            0.43: GRADE_BANDS[3].color,  // flat
            0.57: GRADE_BANDS[3].color,  // flat (plateau)
            0.67: GRADE_BANDS[4].color,  // moderate uphill
            0.83: GRADE_BANDS[5].color,  // steep uphill
            1.0:  GRADE_BANDS[6].color,  // very steep uphill
        },
        weight: 5,
        // 1 px was invisible against satellite photography and OpenTopoMap's
        // orange road fills. 2 px each side matches the plain-route casing
        // above (weight 4 + 2 px per side = 8).
        outlineWidth: 2,
        outlineColor: '#000',
    }).addTo(state.map);
    // Fade in the hotline canvas to mask the flicker when the plain green route
    // is replaced by the gradient-coloured version.
    var canvas = hotline.getElement && hotline.getElement();
    if (canvas) {
        canvas.style.opacity = "0";
        canvas.style.transition = "opacity 220ms ease";
        requestAnimationFrame(function () { canvas.style.opacity = "1"; });
    }
    state.gradientLines.push(hotline);
}

function updateElevation(elevData) {
    var panel = document.getElementById("elevation-panel");
    var toggle = document.getElementById("elevation-toggle");
    hideElevationScrub(); // route data is changing under the scrub dot
    if (elevData.length < 2) {
        // The stats bar stays; the chart slides away and the numbers go back
        // to their placeholders.
        state.scrubData = null;
        panel.classList.add("no-route");
        toggle.disabled = true;
        ["stat-ascent", "stat-descent", "stat-gradient"].forEach(function (id) {
            document.getElementById(id).textContent = "\u2014";
        });
        return;
    }

    panel.classList.remove("no-route");
    toggle.disabled = false;

    var distances = [0];
    for (var i = 1; i < elevData.length; i++) {
        distances.push(distances[i-1] + haversine(elevData[i-1].lat, elevData[i-1].lon, elevData[i].lat, elevData[i].lon));
    }
    elevData = smoothElevations(elevData);
    // Plot absolute elevation. A relative-to-start baseline was tried first and
    // had two failure modes: routes starting at their high point drew an
    // all-negative axis under a "Climb" label, and negative values made
    // Chart.js fill toward y=0 (the chart TOP), painting full-height colour
    // columns instead of under-curve shading.
    var elevations = elevData.map(function (e) { return e.elevation; });

    // Ascent/descent via the shared dead-band accumulator (routing.js) — same
    // function the saved-routes list uses, so the two never diverge. Diffs are
    // unaffected by the baseline subtraction above.
    var ASCENT_DEAD_BAND = 5; // metres — ignore cumulative changes below this
    var ad = computeAscent(elevData, ASCENT_DEAD_BAND);
    var totalAscent = ad.ascent, totalDescent = ad.descent, maxGradient = 0;
    var segGradients = [0]; // signed grade% per point; index 0 has no prior segment
    for (var i = 1; i < elevations.length; i++) {
        var diff = elevations[i] - elevations[i-1];
        var segDist = distances[i] - distances[i-1];
        var gradePct = 0;
        if (segDist > 0) {
            gradePct = (diff / segDist) * 100;
            // Only segments of a real length may set the headline maximum.
            // Elevation is sampled every ~50 m (sampleRoute(coords, 50)), so
            // interior segments are safely long — but sampleRoute always
            // appends the FINAL route point regardless of how close it is to
            // the previous sample, so the last segment can be a metre or less.
            // A 0.2 m wobble across 0.5 m reads as 40%, and because being short
            // inflates the value, that one unguarded segment is precisely the
            // one most likely to win a max(). Ascent already has a 5 m
            // dead-band; this is the equivalent guard for gradient.
            // segGradients (the per-point chart colouring) is unaffected: a
            // short segment there tints one hairline, it doesn't become a stat.
            if (segDist >= MIN_GRADIENT_SEGMENT_M) {
                var g = Math.abs(gradePct);
                if (g > maxGradient) maxGradient = g;
            }
        }
        segGradients.push(gradePct);
    }
    document.getElementById("stat-ascent").textContent = Math.round(totalAscent) + " m";
    document.getElementById("stat-descent").textContent = Math.round(totalDescent) + " m";
    document.getElementById("stat-gradient").textContent = maxGradient.toFixed(1) + "%";

    // Grade → discrete colour/fill via the shared GRADE_BANDS table.
    function gradeColor(grade) { return gradeBand(grade).color; }
    function gradeFill(grade) { return gradeBand(grade).fill; }

    // Linear x-axis in the active unit, ticked at the same round interval the
    // on-map pills use. The previous category axis labelled every Nth data
    // point, so ticks landed wherever point density put them (1.6, 3.7, 5.7…)
    // while the pills said 2k/4k/6k.
    var unitMetres = state.useMiles ? 1609.344 : 1000;
    var unitLabel = state.useMiles ? "mi" : "km";
    var totalUnits = distances[distances.length - 1] / unitMetres;
    var stepUnits = distanceMarkerIntervalUnits(totalUnits);
    var points = distances.map(function (d, i) { return { x: d / unitMetres, y: elevations[i] }; });
    state.scrubData = { points: elevData, distances: distances, unitMetres: unitMetres, unitLabel: unitLabel };
    function tickLabel(value) {
        return Number.isInteger(value) ? value : value.toFixed(1);
    }

    if (state.elevationChart) {
        // Reuse the chart — cheaper than destroy/rebuild and avoids canvas flash.
        var chart = state.elevationChart;
        chart.data.datasets[0].data = points;
        // Segment callbacks close over segGradients via the outer scope of the
        // previous build; rebind them against the fresh array on each update.
        chart.data.datasets[0].segment = {
            borderColor: function (ctx) { return gradeColor(segGradients[ctx.p1DataIndex]); },
            backgroundColor: function (ctx) { return gradeFill(segGradients[ctx.p1DataIndex]); },
        };
        chart.options.scales.x.max = totalUnits;
        chart.options.scales.x.ticks.stepSize = stepUnits;
        chart.options.scales.x.title.text = "Distance (" + unitLabel + ")";
        chart.update("none");
        return;
    }
    var ctx = document.getElementById("elevation-canvas").getContext("2d");
    state.elevationChart = new Chart(ctx, {
        type: "line",
        data: {
            datasets: [{
                data: points, borderColor: "#6ee7b7", backgroundColor: "rgba(110,231,183,0.1)",
                fill: "start", pointRadius: 0, tension: 0.3, borderWidth: 2,
                segment: {
                    borderColor: function (ctx) { return gradeColor(segGradients[ctx.p1DataIndex]); },
                    backgroundColor: function (ctx) { return gradeFill(segGradients[ctx.p1DataIndex]); },
                },
            }],
        },
        options: {
            responsive: true, maintainAspectRatio: false,
            // The panel's slide is the only motion; the line must not also
            // draw itself in.
            animation: false,
            plugins: { legend: { display: false } },
            scales: {
                x: {
                    type: "linear", min: 0, max: totalUnits,
                    title: { display: true, text: "Distance (" + unitLabel + ")", color: "#888", padding: { top: 8 } },
                    ticks: { color: "#888", stepSize: stepUnits, callback: tickLabel },
                    grid: { color: "#1a1a2e" },
                    // Ticks at round multiples of the pill interval only.
                    // Chart.js's own generator appends the (non-round) axis max
                    // and drops the neighbouring round tick to avoid crowding —
                    // e.g. an 18.3 km route showed "…12, 14, 17.9".
                    afterBuildTicks: function (axis) {
                        var step = axis.options.ticks.stepSize || 1;
                        var ticks = [];
                        for (var v = 0; v <= axis.max + 1e-9; v += step) ticks.push({ value: v });
                        axis.ticks = ticks;
                    },
                },
                y: { title: { display: true, text: "Elevation (m)", color: "#888", padding: { bottom: 6 } }, ticks: { color: "#888" }, grid: { color: "#1a1a2e" } },
            },
        },
    });
}

// ── Elevation scrub ────────────────────────────────────
// Pointer over the chart walks a dot along the route at the corresponding
// distance — answers "where on the map is that hill?". Desktop is pure hover
// (no click, no mode); on touch the canvas owns horizontal drags only
// (touch-action: pan-y in CSS) so vertical swipes still scroll. Deliberately
// no auto-pan: the dot may leave the viewport rather than yank the map
// around mid-scrub. The dot is a third visual species — not a blue numbered
// waypoint, not a white km pill — so the map grammar stays unambiguous.

function hideElevationScrub() {
    var tip = document.getElementById("scrub-tip");
    if (tip) tip.classList.add("hidden");
    if (state.scrubDot) { state.scrubDot.remove(); state.scrubDot = null; }
}

function initElevationScrub() {
    var container = document.getElementById("elevation-container");
    var canvas = document.getElementById("elevation-canvas");
    var tip = document.createElement("div");
    tip.id = "scrub-tip";
    tip.className = "scrub-tip hidden";
    container.appendChild(tip);

    function onScrub(e) {
        var chart = state.elevationChart;
        var sd = state.scrubData;
        if (!chart || !sd) return;
        var rect = canvas.getBoundingClientRect();
        var x = e.clientX - rect.left;
        var units = chart.scales.x.getValueForPixel(x);
        var total = sd.distances[sd.distances.length - 1];
        var metres = Math.max(0, Math.min(total, units * sd.unitMetres));

        // Interpolate between the two bracketing sample points rather than
        // snapping to the nearest — samples are ~50 m apart, so snapping made
        // the dot hop in visible steps. The drawn polyline is straight lines
        // between these same points, so the lerp keeps the dot on the line.
        var lo = 0, hi = sd.distances.length - 1;
        while (lo < hi) {
            var mid = (lo + hi) >> 1;
            if (sd.distances[mid] < metres) lo = mid + 1; else hi = mid;
        }
        var p;
        if (lo === 0) {
            p = sd.points[0];
        } else {
            var d0 = sd.distances[lo - 1], d1 = sd.distances[lo];
            var t = d1 > d0 ? (metres - d0) / (d1 - d0) : 0;
            var a = sd.points[lo - 1], b = sd.points[lo];
            p = {
                lat: a.lat + t * (b.lat - a.lat),
                lon: a.lon + t * (b.lon - a.lon),
                elevation: a.elevation + t * (b.elevation - a.elevation),
            };
        }

        if (!state.scrubDot) {
            state.scrubDot = L.marker([p.lat, p.lon], {
                icon: L.divIcon({
                    html: '<div class="scrub-dot"></div>',
                    className: "",
                    iconSize: [14, 14],
                    iconAnchor: [7, 7],
                }),
                interactive: false,
                zIndexOffset: 500,
            }).addTo(state.map);
        } else {
            state.scrubDot.setLatLng([p.lat, p.lon]);
        }

        tip.textContent = (metres / sd.unitMetres).toFixed(1) + " " + sd.unitLabel +
            " · " + Math.round(p.elevation) + " m";
        tip.classList.remove("hidden");
        tip.style.left = Math.max(36, Math.min(rect.width - 36, x)) + "px";
    }

    canvas.addEventListener("pointermove", onScrub);
    canvas.addEventListener("pointerdown", onScrub);
    canvas.addEventListener("pointerleave", hideElevationScrub);
    canvas.addEventListener("pointercancel", hideElevationScrub);
    // Mouse users get hover persistence until the pointer leaves; a lifted
    // finger has no hover, so clean up on touch release.
    canvas.addEventListener("pointerup", function (e) {
        if (e.pointerType !== "mouse") hideElevationScrub();
    });
}

// ── GPX export ─────────────────────────────────────────
async function exportGPX() {
    // Say why nothing happened — the side-menu Export closes the menu first,
    // so a silent early-return read as a broken button.
    if (state.routeSegments.length === 0) {
        showBanner("Add at least 2 waypoints first");
        return;
    }
    // After the guard, not before: an export that early-returned isn't an export.
    track("route-export", {});
    var coords = [];
    for (var s = 0; s < state.routeSegments.length; s++) {
        var seg = state.routeSegments[s];
        pushAll(coords, seg, coords.length === 0 ? 0 : 1);
    }
    if (state.mode === "loop" && state.closingCoords) {
        var cl = state.closingCoords;
        for (var i = 1; i < cl.length; i++) coords.push(cl[i]);
    }
    coords = withReturn(coords);
    var km = (state.totalDistMetres / 1000).toFixed(1);
    var date = new Date().toISOString().split("T")[0];
    var name = "legwork-" + date + "-" + km + "km";
    // Build elevation lookup from cached data
    var elevLookup = {};
    for (var e = 0; e < state.lastElevationData.length; e++) {
        var ed = state.lastElevationData[e];
        if (ed) elevLookup[ed.lat.toFixed(5) + "," + ed.lon.toFixed(5)] = ed.elevation;
    }

    var trkType = state.profile === "bike" ? "cycling" : "running";
    var gpx = ['<?xml version="1.0" encoding="UTF-8"?>','<gpx version="1.1" creator="Legwork" xmlns="http://www.topografix.com/GPX/1/1">','  <trk>','    <name>'+name+'</name>','    <type>'+trkType+'</type>','    <trkseg>'];
    // One batched IDB probe for every coordinate missing from elevLookup — the
    // old per-point awaited cacheGet serialised 1000+ transactions per export
    // (and almost all missed: the cache is keyed at sampled points, not raw
    // route coordinates).
    var missingIdx = [];
    for (var m = 0; m < coords.length; m++) {
        if (elevLookup[coords[m][0].toFixed(5) + "," + coords[m][1].toFixed(5)] === undefined) missingIdx.push(m);
    }
    var probed = await cacheGetMany(missingIdx.map(function (mi) {
        return "elev4:" + coords[mi][0].toFixed(5) + ":" + coords[mi][1].toFixed(5);
    }));
    for (var pm = 0; pm < missingIdx.length; pm++) {
        if (probed[pm]) {
            var mc = coords[missingIdx[pm]];
            elevLookup[mc[0].toFixed(5) + "," + mc[1].toFixed(5)] = probed[pm].elevation;
        }
    }
    for (var i = 0; i < coords.length; i++) {
        var elevKey = coords[i][0].toFixed(5) + "," + coords[i][1].toFixed(5);
        var elev = elevLookup[elevKey];
        if (elev !== undefined) {
            gpx.push('      <trkpt lat="'+coords[i][0]+'" lon="'+coords[i][1]+'"><ele>'+elev.toFixed(1)+'</ele></trkpt>');
        } else {
            gpx.push('      <trkpt lat="'+coords[i][0]+'" lon="'+coords[i][1]+'"></trkpt>');
        }
    }
    gpx.push('    </trkseg>','  </trk>','</gpx>');
    var text = gpx.join("\n");
    var filename = name + ".gpx";

    // Share sheet first: it hands the file straight to Strava, Garmin Connect,
    // Files or Mail, which is where a GPX is actually going. The blob-anchor
    // download below is historically flaky in display-mode: standalone on iOS
    // — exactly how this app is installed on a phone — and that is the open
    // item this replaces (docs/2026-06-10-review-deferred.md).
    var outcome = await shareGpxFile(text, filename);
    if (outcome === "cancelled") return;                       // user declined
    if (outcome === "shared") { maybeShowTipNudge(); return; }

    // outcome === "unavailable": desktop, or a browser that won't take files.
    var blob = new Blob([text], { type: "application/gpx+xml" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a"); a.href = url; a.download = filename; a.click();
    URL.revokeObjectURL(url);
    maybeShowTipNudge();
}

// Hand the GPX to the OS share sheet. Returns:
//   "shared"      — the sheet accepted it
//   "cancelled"   — the user dismissed the sheet; falling through to a download
//                   would silently do the very thing they just declined
//   "unavailable" — no file-sharing support, so the caller should download
//
// canShare({ files }) is the real capability check, not navigator.share:
// browsers exist that expose share() but reject file payloads, and testing
// share alone would commit us to a path that always throws.
async function shareGpxFile(text, filename) {
    if (typeof File !== "function" || !navigator.canShare || !navigator.share) return "unavailable";
    var file;
    try {
        file = new File([text], filename, { type: "application/gpx+xml" });
    } catch (e) {
        return "unavailable";
    }
    if (!navigator.canShare({ files: [file] })) return "unavailable";
    try {
        // files only — adding title/text makes some share targets drop the
        // attachment, and the filename already carries the date and distance.
        await navigator.share({ files: [file] });
        return "shared";
    } catch (e) {
        if (e && e.name === "AbortError") return "cancelled";
        console.warn("Share failed, falling back to download:", e && e.message);
        return "unavailable";
    }
}

// ── Tip nudge (post-export delight moment) ─────────────
// Surface the Ko-fi link only once the user has gotten real repeat value
// (their 2nd export), then back off for 90 days. The menu link stays for
// anyone who wants to tip sooner. Storage-blocked (private mode) → never nag.
var TIP_NUDGE_AFTER = 2;                                  // exports before first nudge
var TIP_NUDGE_COOLDOWN_MS = 90 * 24 * 60 * 60 * 1000;    // re-show at most every 90 days
var tipToast = document.getElementById("tip-toast");
var tipToastTimer = null;

function hideTipToast() {
    if (!tipToast) return;
    clearTimeout(tipToastTimer);
    tipToast.classList.remove("show");
    setTimeout(function () { tipToast.classList.add("hidden"); }, 300);
}

function showTipToast() {
    if (!tipToast) return;
    tipToast.classList.remove("hidden");
    requestAnimationFrame(function () { tipToast.classList.add("show"); });
    clearTimeout(tipToastTimer);
    tipToastTimer = setTimeout(hideTipToast, 12000);   // never linger
}

function maybeShowTipNudge() {
    var count, seen;
    try {
        count = parseInt(localStorage.getItem("lw_export_count") || "0", 10) + 1;
        localStorage.setItem("lw_export_count", String(count));
        seen = parseInt(localStorage.getItem("lw_tip_seen") || "0", 10);
    } catch (e) { return; }
    if (count < TIP_NUDGE_AFTER) return;
    if (seen && (Date.now() - seen) < TIP_NUDGE_COOLDOWN_MS) return;
    try { localStorage.setItem("lw_tip_seen", String(Date.now())); } catch (e) {}
    showTipToast();
}

(function wireTipToast() {
    var closeBtn = document.getElementById("tip-toast-close");
    if (closeBtn) closeBtn.addEventListener("click", hideTipToast);
    var link = document.getElementById("tip-toast-link");
    if (link) link.addEventListener("click", hideTipToast);   // click-through counts as handled
})();

// ── Utils ──────────────────────────────────────────────
// Abort any external fetch after ms to prevent stuck-spinner states.
function fetchWithTimeout(url, opts, ms) {
    var ctl = new AbortController();
    var t = setTimeout(function () { ctl.abort(); }, ms || 20000);
    var merged = Object.assign({}, opts || {}, { signal: ctl.signal });
    return fetch(url, merged).finally(function () { clearTimeout(t); });
}

// Remove every entry in a state-held layer array and reset the array.
function clearLayerArray(arrName) {
    var arr = state[arrName];
    if (!arr) return;
    for (var i = 0; i < arr.length; i++) state.map.removeLayer(arr[i]);
    state[arrName] = [];
}

// Remove a single layer held on state and null the slot.
function clearLayerSingle(fieldName) {
    if (state[fieldName]) { state.map.removeLayer(state[fieldName]); state[fieldName] = null; }
}

// Wipe route geometry and markers. `keepWaypoints=true` leaves waypoint markers
// untouched (used during route recomputation); false clears everything.
function clearRouteLayers(keepWaypoints) {
    clearLayerArray("routeLines");
    clearLayerArray("gradientLines");
    clearLayerArray("midpointMarkers");
    clearLayerArray("distanceMarkers");
    clearLayerSingle("closingLine");
    clearLayerSingle("returnLine");
    clearLayerSingle("routeOutline");
    state.routeSegments = [];
    state.closingCoords = null;
    state.returnCoords = null;
    if (!keepWaypoints) {
        for (var i = 0; i < state.waypoints.length; i++) state.map.removeLayer(state.waypoints[i].marker);
        state.waypoints = [];
    }
}

function showBanner(msg, type) {
    // Clearing the banner while a pin has failed brings the failed-pin message
    // back instead of leaving the screen blank: every toast timer and loading
    // banner clears with showBanner(""), and each would otherwise erase it.
    if (!msg) { msg = failedPinMessage(); type = ""; }
    var el = document.getElementById("info-banner");
    el.textContent = msg;
    el.className = "info-banner" + (type ? " " + type : " error");
    el.dataset.type = type || "";
    el.style.display = msg ? "block" : "none";
}

// Auto-dismiss for success toasts. Guarded on the current banner type so a
// stale timer can't wipe an error that appeared during the dismiss window.
function clearBannerAfter(ms) {
    setTimeout(function () {
        var el = document.getElementById("info-banner");
        if (el.dataset.type === "success") showBanner("");
    }, ms);
}

// Error banner with an inline "Retry" chip. onRetry fires with the banner
// cleared; caller re-triggers the failing operation.
function showBannerWithRetry(msg, onRetry) {
    var el = document.getElementById("info-banner");
    el.textContent = "";
    el.className = "info-banner error";
    el.dataset.type = "error";
    el.style.display = "block";
    var text = document.createElement("span");
    text.textContent = msg + " ";
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "banner-retry";
    btn.textContent = "Retry";
    btn.addEventListener("click", function () { showBanner(""); onRetry(); });
    el.appendChild(text);
    el.appendChild(btn);
}

// Toast with an inline action button (e.g. "Route deleted · Undo").
// onAction fires only if the user clicks the button before the timeout;
// otherwise the banner clears silently.
function showActionBanner(text, actionLabel, onAction, durationMs) {
    var banner = document.getElementById("info-banner");
    while (banner.firstChild) banner.removeChild(banner.firstChild);
    banner.dataset.type = "action";
    var span = document.createElement("span");
    span.textContent = text + " ";
    var btn = document.createElement("button");
    btn.className = "info-banner-action";
    btn.textContent = actionLabel;
    var dismissed = false;
    btn.addEventListener("click", function () {
        if (dismissed) return;
        dismissed = true;
        try { onAction(); } finally { showBanner(""); }
    });
    banner.appendChild(span);
    banner.appendChild(btn);
    banner.className = "info-banner action";
    banner.style.display = "block";
    setTimeout(function () {
        if (!dismissed && banner.dataset.type === "action") showBanner("");
    }, durationMs || 5000);
}

// ── Event bindings ─────────────────────────────────────
// Single source of truth for route-mode display strings \u2014 `label` for the mode
// button (with leading glyph), `word` for prose (share text, saved-routes list).
var MODE_META = {
    loop:    { label: "\u21BB Loop",       word: "loop" },
    outback: { label: "\u21C4 Out & Back", word: "out & back" },
    oneway:  { label: "\u2192 One Way",    word: "one way" },
};
function setModeButton() {
    document.getElementById("mode-btn").textContent = (MODE_META[state.mode] || MODE_META.loop).label;
}

// ── Reverse button enable/disable ──────────────────────
// HIG #9 (perceived stability): disabled stays visible, doesn't disappear,
// so the toolbar shape doesn't shift when the user cycles modes.
function updateReverseVisibility() {
    document.getElementById("reverse-btn").disabled = state.mode !== "loop";
}

document.getElementById("mode-btn").addEventListener("click", function () {
    state.mode = state.mode === "loop" ? "outback" : state.mode === "outback" ? "oneway" : "loop";
    setModeButton();
    this.setAttribute("aria-label", "Route mode: " + state.mode + " (tap to cycle)");
    updateReverseVisibility();
    updateRoute();
});
document.getElementById("reverse-btn").addEventListener("click", function () {
    if (state.waypoints.length < 3) return;
    // A loop's start is fixed; reversing the direction reverses the waypoints after it.
    // 1→2→3→4→1 becomes 1→4→3→2→1. A whole-array reverse would move the start to the end.
    var start = state.waypoints[0];
    state.waypoints = [start].concat(state.waypoints.slice(1).reverse());
    for (var i = 0; i < state.waypoints.length; i++) updateMarkerNumber(state.waypoints[i], i + 1);
    updateRoute();
    track("route-reverse", {});
    showBanner("Route reversed", "hint");
    setTimeout(function () {
        var el = document.getElementById("info-banner");
        if (el.dataset.type === "hint" && el.textContent === "Route reversed") showBanner("");
    }, 1500);
});
document.getElementById("clear-btn").addEventListener("click", function () {
    if (state.waypoints.length === 0) {
        clearRouteLayers(false);
        updateRoute();
        return;
    }
    var snapshot = state.waypoints.map(function (w) { return { lat: w.lat, lon: w.lon }; });
    clearRouteLayers(false);
    updateRoute();
    showActionBanner("Route cleared", "Undo", async function () {
        for (var i = 0; i < snapshot.length; i++) {
            await addWaypointAt(snapshot[i].lat, snapshot[i].lon, { exactPosition: i === 0, restore: true });
        }
    }, 5000);
});
document.getElementById("export-btn").addEventListener("click", function () {
    closeMenu();
    exportGPX();
});

// ── GPS location dot ──────────────────────────────────
var gpsDotMarker = null;

function showGpsDot(lat, lon) {
    if (gpsDotMarker) state.map.removeLayer(gpsDotMarker);
    var icon = L.divIcon({
        html: '<div class="gps-dot"></div>',
        className: "",
        iconSize: [18, 18],
        iconAnchor: [9, 9],
    });
    gpsDotMarker = L.marker([lat, lon], { icon: icon, interactive: false, zIndexOffset: -200 }).addTo(state.map);
}

document.getElementById("locate-btn").addEventListener("click", function () {
    function startHere(lat, lon) {
        showGpsDot(lat, lon);
        // With a route on the map, Locate only shows where you are: it used to
        // clear the route, with no undo. With no route, it starts one here.
        if (state.waypoints.length > 0) {
            state.map.setView([lat, lon], Math.max(state.map.getZoom(), 15));
            return;
        }
        startRouteAt(lat, lon, { clear: true });
    }
    if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
            function (pos) { startHere(pos.coords.latitude, pos.coords.longitude); },
            function () { showBanner("Couldn't get your location — check that location is enabled for this site"); },
            { enableHighAccuracy: true, timeout: 10000 }
        );
    }
});

// ── Distance action dropdown ──────────────────────────
var distWrapper = document.querySelector(".distance-wrapper");
var distPill = document.getElementById("distance-pill");
var distMenu = document.getElementById("distance-menu");

function closeDistMenu() {
    distMenu.classList.add("hidden");
    distWrapper.classList.remove("open");
    distPill.setAttribute("aria-expanded", "false");
}

distPill.addEventListener("click", function () {
    if (state.waypoints.length < 2) return;
    if (!distMenu.classList.contains("hidden")) {
        closeDistMenu();
    } else {
        distMenu.classList.remove("hidden");
        distWrapper.classList.add("open");
        distPill.setAttribute("aria-expanded", "true");
    }
});

document.addEventListener("click", function (e) {
    if (!distMenu.classList.contains("hidden") && !distWrapper.contains(e.target)) {
        closeDistMenu();
    }
});

document.getElementById("dm-save").addEventListener("click", function (e) {
    // saveNamedRoute reveals the name input INSIDE the side menu — open it
    // first, or the tap is an invisible no-op (keyboard pops for a field the
    // user can't see) and the saved route lands in a list they aren't shown.
    e.stopPropagation(); closeDistMenu(); openMenu(); saveNamedRoute();
});

document.getElementById("dm-export").addEventListener("click", function (e) {
    e.stopPropagation(); closeDistMenu(); exportGPX();
});

document.getElementById("dm-share").addEventListener("click", function (e) {
    e.stopPropagation(); closeDistMenu();
    var url = window.location.href;

    // Compose a plain-text summary for share sheets: "5.2 km loop on Legwork".
    function shareText() {
        var modeWord = (MODE_META[state.mode] || {}).word || "route";
        var dist = document.getElementById("distance-display").textContent || "";
        return (dist ? dist + " " : "") + modeWord + " on Legwork";
    }

    function inlineInputFallback() {
        // Put the URL in a read-only input appended to the banner so the user
        // can triple-tap/select-all and copy. No blocking prompt().
        var banner = document.getElementById("info-banner");
        banner.textContent = "";
        var label = document.createElement("span");
        label.textContent = "Copy: ";
        var input = document.createElement("input");
        input.type = "text";
        input.readOnly = true;
        input.value = url;
        input.className = "share-input";
        banner.appendChild(label);
        banner.appendChild(input);
        banner.dataset.type = "share";
        banner.className = "info-banner share";
        banner.style.display = "block";
        input.focus();
        input.select();
        setTimeout(function () {
            if (banner.dataset.type === "share") showBanner("");
        }, 8000);
    }

    function clipboardFallback() {
        if (navigator.clipboard) {
            navigator.clipboard.writeText(url).then(function () {
                showBanner("Link copied!", "success");
                clearBannerAfter(2000);
            }).catch(inlineInputFallback);
        } else {
            inlineInputFallback();
        }
    }

    // Native share sheet (iOS/Android): opens iMessage/WhatsApp/etc. directly.
    // AbortError is thrown when the user dismisses the sheet — silent no-op.
    if (navigator.share) {
        var payload = { title: "Legwork route", text: shareText(), url: url };
        if (!navigator.canShare || navigator.canShare(payload)) {
            navigator.share(payload).catch(function (err) {
                if (err && err.name === "AbortError") return;
                clipboardFallback();
            });
            return;
        }
    }
    clipboardFallback();
});

document.getElementById("dm-shorten").addEventListener("click", function (e) {
    e.stopPropagation(); closeDistMenu(); shortenCurrentRoute();
});
// ── Target-distance loops ("Loop ▸" chip) ─────────────
// docs/design/target-distance-loops.md. One pin → the chip → a distance → up to three
// loops from generateLoops (routing.js), shown one at a time → Keep leaves them as
// ordinary pins. The loops are routed by the same router as hand-drawn routes, and
// each one shown is drawn by updateRoute, so the length on screen is the pipeline's.
var loopUi = {
    phase: "idle",      // idle | presets | generating | choosing
    run: 0,             // bumped to cancel a generation in flight (loopSnapshotStale)
    snap: null,         // loopSnapshotNow() when the generation in flight started
    busyShown: false,   // the spinner shows only once a generation has run 300 ms
    clampNote: null,    // "The longest loop here is 32 km." when a typed distance was clamped
    targetKm: 0,
    candidates: null,   // generateLoops' result while choosing; dropped on Keep/discard
    index: 0,
    drawnM: 0,          // pipeline length of the loop on screen; 0 until it has drawn
    pins: [],           // the generated waypoints on the map now
    kept: null,         // { start, pins } after Keep, so Undo can take the loop off in one step
    applying: false,    // true while this code redraws, so updateRoute's hook ignores it
};
// Switched off for now (Peter, 2026-12-14). The code stays; ?loops=1 turns it on for
// testing. While off, the chip never shows, so nothing below can start a generation,
// and the welcome card drops its line about the chip.
var LOOP_CHIP_ENABLED = false;
try {
    if (new URLSearchParams(window.location.search).get("loops") === "1") LOOP_CHIP_ENABLED = true;
} catch (e) {}
if (!LOOP_CHIP_ENABLED) {
    var _welcomeLoopTip = document.getElementById("welcome-loop-tip");
    if (_welcomeLoopTip) _welcomeLoopTip.remove();
}
var LOOP_FAIL_MSG = "No loop found from here — try moving the pin onto a path.";
var loopChip = document.getElementById("loop-chip");
var loopPresets = document.getElementById("loop-presets");
var loopFlipper = document.getElementById("loop-flipper");
var loopOtherForm = document.getElementById("loop-other-form");
var loopOtherInput = document.getElementById("loop-other");
var loopOtherBtn = document.getElementById("loop-other-btn");
var loopNote = document.getElementById("loop-note");

function loopSnapshotNow() {
    var w = state.waypoints;
    return { run: loopUi.run, graph: state.graph, profile: state.profile, mode: state.mode,
        count: w.length, start: w[0] || null, key: w[0] ? w[0].nodeKey : null };
}

// Pre-baked cities take loops to 32 km; anywhere else is a live path download, so 10.
// Reads the already-fetched manifest; a pin that has snapped has fetched it.
function loopMaxKm() {
    var w = state.waypoints[0];
    return w && graphPointIsCovered(w.lat, w.lon) ? LOOP_MAX_KM : LOOP_MAX_KM_LIVE;
}

// hidden: not exactly one pin (or it failed). disabled: the pin is still snapping.
function loopChipState() {
    if (!LOOP_CHIP_ENABLED) return "hidden";
    if (loopUi.phase === "generating") return "busy";
    if (loopUi.phase === "choosing") return "hidden";
    var w = state.waypoints;
    if (w.length !== 1 || w[0].failed) return "hidden";
    return w[0].pending || !w[0].nodeKey || !state.graph ? "disabled" : "ready";
}

function renderLoopUi() {
    var chip = loopChipState();
    if (loopUi.phase === "presets" && chip !== "ready") loopUi.phase = "idle";
    loopChip.classList.toggle("hidden", chip === "hidden");
    loopChip.disabled = chip === "disabled";
    // Most loops in a baked city come back in well under a second: no spinner flash.
    var busy = chip === "busy" && loopUi.busyShown;
    loopChip.classList.toggle("busy", busy);
    loopChip.textContent = busy ? "Finding loops ✕" : "Loop ▸";
    loopChip.setAttribute("aria-label", chip === "busy" ? "Finding loops. Cancel"
        : chip === "disabled" ? "Loop of a chosen length (waiting for the pin to snap to a path)"
        : "Loop of a chosen length from this pin");
    loopChip.setAttribute("aria-expanded", loopUi.phase === "presets" ? "true" : "false");

    loopPresets.classList.toggle("hidden", loopUi.phase !== "presets");
    if (loopUi.phase === "presets") {
        var max = loopMaxKm();
        var btns = loopPresets.querySelectorAll("[data-km]");
        for (var i = 0; i < btns.length; i++) btns[i].disabled = Number(btns[i].dataset.km) > max;
        loopNote.textContent = max < LOOP_MAX_KM
            ? "Up to " + max + " km outside the cities Legwork has pre-loaded."
            : (loopOtherForm.classList.contains("hidden") ? "" : "From 1 to " + max + " km.");
    }

    loopFlipper.classList.toggle("hidden", loopUi.phase !== "choosing");
    if (loopUi.phase === "choosing") renderLoopFlipper();

    syncLoopUiHeight();
}

// Move the layer switcher and the banner down by whatever hangs under the bar. Also
// run by a ResizeObserver, so a note that adds a line or a rotation keeps it right.
function syncLoopUiHeight() {
    var h = 0, ui = document.getElementById("loop-ui");
    if (loopChipState() !== "hidden" || loopUi.phase === "choosing") {
        var nav = document.querySelector(".controls");
        h = Math.max(0, Math.ceil(ui.getBoundingClientRect().bottom - nav.getBoundingClientRect().bottom) + 4);
    }
    document.querySelector(".map-area").style.setProperty("--loop-ui-h", h + "px");
}

function renderLoopFlipper() {
    var c = loopUi.candidates[loopUi.index];
    var n = loopUi.candidates.length;
    var targetM = loopUi.targetKm * 1000;
    // The pipeline's length once it has drawn; the generator's until then.
    var len = loopUi.drawnM || c.length;
    var label = document.getElementById("loop-label");
    label.textContent = "";
    var strong = document.createElement("strong");
    // km here whatever the unit setting: the distance asked for was in km.
    strong.textContent = (len / 1000).toFixed(1) + " km";
    label.appendChild(strong);
    var near = !loopInWindow(len, targetM);
    // "Couldn't find a closer one" is only true when no option is in the window; a
    // near miss flipped to past a good one just says what was asked for.
    var anyOk = loopUi.candidates.some(function (o) { return loopInWindow(o.length, targetM); });
    label.classList.toggle("near-miss", near);   // amber on the number means the length only
    label.appendChild(document.createTextNode(!near ? " loop"
        : anyOk ? " loop (you asked for " + loopUi.targetKm + " km)"
        : " — couldn’t find a closer " + loopUi.targetKm + " km loop here"));
    // Here, not a banner: tile-loading banners replaced one before it could be read.
    if (loopUi.clampNote) label.appendChild(document.createTextNode(". " + loopUi.clampNote));
    // Only when every loop found had one (generateLoops drops them otherwise). Its own
    // line, so the safety note doesn't read as part of the length. "Without lights" is
    // true of every one flagged: a marked crossing within 30 m is never flagged.
    var nx = c.crossings ? c.crossings.length : 0;
    if (nx) {
        var warn = document.createElement("span");
        warn.className = "loop-warn";
        warn.textContent = (nx === 1 ? "Crosses a main road without lights"
            : "Crosses main roads without lights in " + nx + " places") + ". Shown on the map.";
        label.appendChild(warn);
    }
    var next = document.getElementById("loop-next");
    next.textContent = (loopUi.index + 1) + " of " + n + " ›";
    next.hidden = n < 2;   // "1 of 1" greyed out reads as broken in sunlight
    next.setAttribute("aria-label", "Loop " + (loopUi.index + 1) + " of " + n + (n > 1 ? ". Show the next one." : ""));
}

// updateRoute calls this first, on every change to the pins, mode or profile. An edit
// the loop code didn't make cancels a generation, or settles the loop on screen as
// kept (dragging a pin of it is the same as Keep, then a drag), and makes the one-step
// Undo of a kept loop no longer apply.
function loopOnRouteChange() {
    if (loopUi.applying) return;
    loopUi.kept = null;
    if (loopUi.phase === "generating" && loopSnapshotStale(loopUi.snap, loopSnapshotNow())) {
        cancelLoopGeneration();
        // Say so: a map tap mid-search otherwise just leaves a 2-pin route and no loop.
        // After the redraw this edit started, whose finalizeRoute clears the banner;
        // and only onto an empty banner, never over a real warning.
        var msg = "Loop search stopped: the pins changed.";
        setTimeout(function () {
            var el = document.getElementById("info-banner");
            if (el.style.display !== "none" && el.textContent) return;
            showBanner(msg, "hint");
            setTimeout(function () {
                if (el.dataset.type === "hint" && el.textContent === msg) showBanner("");
            }, 2500);
        }, 600);
    }
    else if (loopUi.phase === "choosing") finishLoopChoice(false);
    else renderLoopUi();
}

function cancelLoopGeneration() {
    loopUi.run++;
    loopUi.phase = "idle";
    renderLoopUi();
}

// Redraw from code here, without the hook above taking it for a user edit.
// updateRoute runs synchronously up to its first await, which is where the hook is.
function loopRedraw() {
    loopUi.applying = true;
    try { return updateRoute(); } finally { loopUi.applying = false; }
}

function removeLoopPins() {
    for (var i = 0; i < loopUi.pins.length; i++) {
        var idx = state.waypoints.indexOf(loopUi.pins[i]);
        if (idx < 0) continue;
        state.map.removeLayer(loopUi.pins[i].marker);
        state.waypoints.splice(idx, 1);
    }
    loopUi.pins = [];
    showLoopCrossings(null);
}

// Rings where the loop on show crosses a main road without lights (only ever when every
// loop found does). Not pins: non-interactive, so a tap on one still lands on the map,
// and a dark halo under the amber so it shows on the gradient line's yellow.
var loopCrossingLayer = null;
function showLoopCrossings(keys) {
    if (loopCrossingLayer) { loopCrossingLayer.remove(); loopCrossingLayer = null; }
    if (!keys || !keys.length) return;
    var marks = [];
    keys.forEach(function (k) {
        var p = parseNodeKey(k);
        marks.push(L.circleMarker([p.lat, p.lon], { radius: 10, color: "#10231b", weight: 6, fill: false, interactive: false }));
        marks.push(L.circleMarker([p.lat, p.lon], { radius: 10, color: "#f7c948", weight: 3, fill: false, interactive: false }));
    });
    loopCrossingLayer = L.layerGroup(marks).addTo(state.map);
}

// Generated corners go straight onto the map as ready pins on their node keys, the
// same as addWaypointAt's fast path but without its pin-drop event (they aren't the
// user's drops) or an updateRoute per pin.
function placeLoopPins(keys) {
    for (var i = 0; i < keys.length; i++) {
        var p = parseNodeKey(keys[i]);
        var marker = createNumberedMarker(p.lat, p.lon, state.waypoints.length + 1);
        wireMarkerEvents(marker);
        var wp = { lat: p.lat, lon: p.lon, marker: marker, nodeKey: keys[i] };
        state.waypoints.push(wp);
        loopUi.pins.push(wp);
    }
}

function showLoopCandidate(i) {
    loopUi.index = i;
    loopUi.drawnM = 0;
    removeLoopPins();
    placeLoopPins(loopUi.candidates[i].waypoints.slice(1));
    showLoopCrossings(loopUi.candidates[i].crossings);
    var drawing = loopRedraw();
    var gen = _routeGen;
    renderLoopUi();
    drawing.then(function () {
        if (gen !== _routeGen || loopUi.phase !== "choosing" || loopUi.index !== i) return;
        loopUi.drawnM = state.totalDistMetres;
        renderLoopUi();
    }).catch(function (e) { console.warn("Loop redraw failed:", e); });
}

// Fit every option on screen once, so flipping doesn't move the map. Corners stand in
// for the loops' extent: legs bow out a little past them, hence the 24 px margins.
function fitLoopCandidates() {
    var pts = [];
    for (var c = 0; c < loopUi.candidates.length; c++) {
        // Crossing rings too: one on a leg that bows out must not sit under a panel.
        var keys = loopUi.candidates[c].waypoints.concat(loopUi.candidates[c].crossings || []);
        for (var k = 0; k < keys.length; k++) { var p = parseNodeKey(keys[k]); pts.push([p.lat, p.lon]); }
    }
    var b = L.latLngBounds(pts);
    // The visible part of the map: below the flipper and above the elevation panel,
    // which both sit over it. The chart slides up only once the loop's heights arrive,
    // so use its full height (offsetHeight ignores the slide) unless the user keeps it down.
    var mapBox = state.map.getContainer().getBoundingClientRect();
    var top = Math.max(0, document.getElementById("loop-flipper").getBoundingClientRect().bottom - mapBox.top) + 24;
    var panel = document.getElementById("elevation-panel");
    var panelH = !panel ? 0 : elevationCollapsed
        ? Math.max(0, mapBox.bottom - panel.getBoundingClientRect().top) : panel.offsetHeight;
    var bottom = panelH + 24;
    var visible = L.latLngBounds(
        state.map.containerPointToLatLng([24, mapBox.height - bottom]),
        state.map.containerPointToLatLng([mapBox.width - 24, top]));
    // Fit when an option is out of sight, or when they are all a speck in a view left
    // zoomed out (a long loop asked for before), never just to nudge the map.
    var tiny = b.getNorth() - b.getSouth() < (visible.getNorth() - visible.getSouth()) / 4 &&
        b.getEast() - b.getWest() < (visible.getEast() - visible.getWest()) / 4;
    if (!visible.contains(b) || tiny) {
        state.map.fitBounds(b, { paddingTopLeft: [24, top], paddingBottomRight: [24, bottom], maxZoom: 16 });
    }
}

// Keep (kept = true) leaves the loop as ordinary pins and remembers it for a one-step
// Undo. A user edit while choosing settles it the same way, but not for that Undo.
function finishLoopChoice(kept) {
    showLoopCrossings(null);   // after Keep the route is the user's: a ring would go stale on the first drag
    loopUi.kept = kept ? { start: state.waypoints[0], pins: loopUi.pins.slice() } : null;
    loopUi.pins = [];
    loopUi.candidates = null;   // the candidates hold every leg's path: let them go
    loopUi.phase = "idle";
    renderLoopUi();
    if (kept) {
        loopRefocus();
        // Keep closed the panel with no sign anything happened (3 of 5 first users).
        showBanner("Loop kept. Drag any pin to change it.", "success");
        clearBannerAfter(2500);
    }
}

// After the flipper closes, keep keyboard focus near it instead of losing it to <body>.
// Programmatic focus after a tap shows no :focus-visible ring on phones.
function loopRefocus() {
    (loopChip.classList.contains("hidden") ? distPill : loopChip).focus({ preventScroll: true });
}

function discardLoops() {
    removeLoopPins();
    loopUi.candidates = null;
    loopUi.phase = "idle";
    loopRedraw();
    renderLoopUi();
    loopRefocus();
}

// More ground before a long loop: tiles further out in a pre-baked city, a wider live
// download anywhere else. A failed download is not fatal: it generates on what loaded.
async function ensureLoopGround(lat, lon, km, isStale) {
    if (graphPointIsCovered(lat, lon)) {
        var r = loopGroundKm(km);
        if (r > 5) await loadTilesForLocation(lat, lon, r);
        return;
    }
    await loadPaths(lat, lon, { radius: loopLiveRadiusM(km), isStale: isStale });
}

async function generateLoopFromChip(km, bucket) {
    if (loopChipState() !== "ready") return;
    var start = state.waypoints[0];
    // A loop is what's being asked for (spec: mode is forced to loop on generation).
    if (state.mode !== "loop") {
        state.mode = "loop";
        setModeButton();
        document.getElementById("mode-btn").setAttribute("aria-label", "Route mode: loop (tap to cycle)");
        updateReverseVisibility();
        loopRedraw();
    }
    var run = ++loopUi.run;
    loopUi.phase = "generating";
    loopUi.busyShown = false;
    setTimeout(function () {
        if (loopUi.run === run && loopUi.phase === "generating") { loopUi.busyShown = true; renderLoopUi(); }
    }, 300);
    loopUi.targetKm = km;
    var snap = loopUi.snap = loopSnapshotNow();
    var isStale = function () { return loopSnapshotStale(snap, loopSnapshotNow()); };
    renderLoopUi();
    try {
        await ensureLoopGround(start.lat, start.lon, km, isStale);
        if (isStale()) return;
        var cands = await generateLoops(state.graph, start.nodeKey, km * 1000, { k: 3, isStale: isStale });
        if (cands === null || isStale()) return;   // dropped: the pin moved, Undo, cancel…
        track("loop-generated", { bucket: bucket, result: loopResult(cands) });
        if (!cands.length) { showLoopFailure(); return; }
        loopUi.candidates = cands;
        loopUi.phase = "choosing";
        showLoopCandidate(0);
        fitLoopCandidates();
        document.getElementById("loop-keep").focus({ preventScroll: true });
    } catch (e) {
        console.warn("Loop generation failed:", e);
        if (loopUi.run === run && loopUi.phase === "choosing") {
            // Failed while putting the first option up: take it down again.
            removeLoopPins();
            loopUi.candidates = null;
            loopUi.phase = "idle";
            loopRedraw();
            renderLoopUi();
        } else if (!isStale()) {
            track("loop-generated", { bucket: bucket, result: "failed" });
            showLoopFailure();
        }
    } finally {
        if (loopUi.run === run && loopUi.phase === "generating") { loopUi.phase = "idle"; renderLoopUi(); }
    }
}

// The presets stay open with the message in them, so a shorter distance is one tap away.
function showLoopFailure() {
    loopUi.phase = "presets";
    renderLoopUi();
    loopNote.textContent = LOOP_FAIL_MSG;
}

// Cmd/Ctrl+Z. While choosing it discards the options; mid-generation it cancels; right
// after Keep it takes the whole loop off in one step. The start pin always stays
// (CLAUDE.md: Undo cannot remove the last pin). Returns true if it handled the key.
function loopUndo() {
    if (loopUi.phase === "generating") { cancelLoopGeneration(); return true; }
    if (loopUi.phase === "choosing") { discardLoops(); return true; }
    var k = loopUi.kept;
    if (!k || state.waypoints[0] !== k.start || state.waypoints.length !== k.pins.length + 1) return false;
    for (var i = 0; i < k.pins.length; i++) if (state.waypoints[i + 1] !== k.pins[i]) return false;
    loopUi.pins = k.pins;
    loopUi.kept = null;
    removeLoopPins();
    loopRedraw();
    renderLoopUi();
    return true;
}

function closeLoopPresets() {
    if (loopUi.phase !== "presets") return;
    loopUi.phase = "idle";
    renderLoopUi();
}

loopChip.addEventListener("click", function (e) {
    e.stopPropagation();
    if (loopUi.phase === "generating") { cancelLoopGeneration(); return; }
    if (loopUi.phase === "presets") { closeLoopPresets(); return; }
    if (loopChipState() !== "ready") return;
    closeDistMenu();
    loopUi.phase = "presets";
    loopOtherForm.classList.add("hidden");
    loopOtherBtn.setAttribute("aria-expanded", "false");
    renderLoopUi();
});
loopPresets.addEventListener("click", function (e) {
    e.stopPropagation();   // the document handler below closes the panel on outside taps
    var b = e.target.closest("[data-km]");
    if (!b || b.disabled) return;
    var km = Number(b.dataset.km);
    loopUi.clampNote = null;
    generateLoopFromChip(km, loopBucket(km, false));
});
loopOtherBtn.addEventListener("click", function () {
    var open = loopOtherForm.classList.toggle("hidden") === false;
    loopOtherBtn.setAttribute("aria-expanded", open ? "true" : "false");
    renderLoopUi();
    if (open) loopOtherInput.focus();
});
loopOtherForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var max = loopMaxKm();
    var v = parseLoopKm(loopOtherInput.value, max);
    if (!v) {
        loopNote.textContent = "Type a distance in km, from 1 to " + max + ".";
        loopOtherInput.focus();
        return;
    }
    loopOtherInput.blur();
    loopUi.clampNote = !v.clamped ? null
        : v.km >= max ? "The longest loop here is " + max + " km." : "The shortest loop is 1 km.";
    generateLoopFromChip(v.km, loopBucket(v.km, true));
});
document.getElementById("loop-next").addEventListener("click", function (e) {
    e.stopPropagation();
    if (loopUi.phase !== "choosing") return;
    showLoopCandidate((loopUi.index + 1) % loopUi.candidates.length);
});
document.getElementById("loop-keep").addEventListener("click", function (e) {
    e.stopPropagation();
    if (loopUi.phase === "choosing") finishLoopChoice(true);
});
document.getElementById("loop-discard").addEventListener("click", function (e) {
    e.stopPropagation();
    if (loopUi.phase === "choosing") discardLoops();
});
document.addEventListener("click", function (e) {
    if (loopUi.phase === "presets" && !document.getElementById("loop-ui").contains(e.target)) closeLoopPresets();
});
if (window.ResizeObserver) new window.ResizeObserver(syncLoopUiHeight).observe(document.getElementById("loop-ui"));
renderLoopUi();

document.addEventListener("keydown", function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === "z") {
        // In a text field Cmd/Ctrl+Z is the field's own text undo — it used to
        // be swallowed here and delete the last waypoint instead.
        var t = e.target;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
        e.preventDefault();
        if (loopUndo()) return;
        if (state.waypoints.length > 1) removeWaypoint(state.waypoints.length - 1);
    }
    // Esc closes the distance dropdown, then the side menu — previously it
    // only dismissed the welcome modal and autocomplete, which read as
    // inconsistent. Inputs keep their own Esc semantics (clear/hide).
    // Esc also closes the loop presets (even from their km field), cancels a
    // generation, or discards the options on show (as Cmd/Ctrl+Z does).
    if (e.key === "Escape" && loopUi.phase === "presets") { closeLoopPresets(); return; }
    if (e.key === "Escape" && loopUi.phase === "generating") { cancelLoopGeneration(); return; }
    if (e.key === "Escape" && loopUi.phase === "choosing") { discardLoops(); return; }
    if (e.key === "Escape" && !(e.target && e.target.tagName === "INPUT")) {
        if (!distMenu.classList.contains("hidden")) { closeDistMenu(); return; }
        if (document.getElementById("side-menu").classList.contains("open")) closeMenu();
    }
});

// ── Hamburger menu ────────────────────────────────────
function openMenu() {
    document.getElementById("side-menu").classList.add("open");
    document.getElementById("menu-overlay").classList.remove("hidden");
    document.getElementById("menu-btn").setAttribute("aria-expanded", "true");
}
function closeMenu() {
    document.getElementById("side-menu").classList.remove("open");
    document.getElementById("menu-overlay").classList.add("hidden");
    document.getElementById("menu-btn").setAttribute("aria-expanded", "false");
}
document.getElementById("menu-btn").addEventListener("click", openMenu);
document.getElementById("menu-close").addEventListener("click", closeMenu);
document.getElementById("menu-overlay").addEventListener("click", closeMenu);

// Re-open the welcome modal from the side menu for users who've dismissed it.
var tipsBtn = document.getElementById("show-tips-btn");
if (tipsBtn) tipsBtn.addEventListener("click", function () {
    closeMenu();
    openWelcomeModal();
});

// Elevation-panel collapse toggle — remembered across sessions via localStorage.
var elevationCollapsed = false;
try { elevationCollapsed = localStorage.getItem("lw:elevCollapsed") === "1"; } catch (e) {}
function applyElevationCollapsed() {
    var panel = document.getElementById("elevation-panel");
    var toggle = document.getElementById("elevation-toggle");
    if (!panel || !toggle) return;
    panel.classList.toggle("collapsed", elevationCollapsed);
    toggle.setAttribute("aria-expanded", elevationCollapsed ? "false" : "true");
    toggle.setAttribute("aria-label", elevationCollapsed ? "Expand elevation chart" : "Collapse elevation chart");
    // Chevron points down when expanded (▾), up when collapsed (▴).
    toggle.textContent = elevationCollapsed ? "▴" : "▾";
}
var elevToggle = document.getElementById("elevation-toggle");
if (elevToggle) elevToggle.addEventListener("click", function () {
    elevationCollapsed = !elevationCollapsed;
    try { localStorage.setItem("lw:elevCollapsed", elevationCollapsed ? "1" : "0"); } catch (e) {}
    applyElevationCollapsed();
});
applyElevationCollapsed();

// ── Unit toggle (in menu) ─────────────────────────────
// A manual choice persists; autoDetectUnits only runs while lw:useMiles is unset.
try {
    if (localStorage.getItem("lw:useMiles") === "1") {
        state.useMiles = true;
        document.getElementById("unit-label").textContent = "mi";
    }
} catch (e) { /* blocked storage */ }
document.getElementById("unit-toggle").addEventListener("click", function () {
    state.useMiles = !state.useMiles;
    try { localStorage.setItem("lw:useMiles", state.useMiles ? "1" : "0"); } catch (e) {}
    document.getElementById("unit-label").textContent = state.useMiles ? "mi" : "km";
    syncUnitLabel();
    updateDistance();
    // Re-render the elevation chart so its x-axis follows the active unit.
    if (state.lastElevationData.length > 1) updateElevation(state.lastElevationData);
});

// The menu's on/off rows are divs, so give them the keys a button has:
// Enter or Space switches them, as a click does. role and tabindex are in
// index.html; the sync functions keep aria-checked / aria-label current.
function bindKeyboardToggle(id) {
    var el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            el.click();
        }
    });
}
["unit-toggle", "cycling-toggle", "toilets-toggle", "water-toggle"].forEach(bindKeyboardToggle);
function syncUnitLabel() {
    var u = document.getElementById("unit-toggle");
    if (u) u.setAttribute("aria-label", state.useMiles ? "Units: miles. Switch to kilometres" : "Units: kilometres. Switch to miles");
}
syncUnitLabel();

// ── Cycling toggle (in menu) ──────────────────────────
function syncCyclingLabel() {
    var c = document.getElementById("cycling-label");
    if (c) c.textContent = state.profile === "bike" ? "On" : "Off";
    var row = document.getElementById("cycling-toggle");
    if (row) row.setAttribute("aria-checked", state.profile === "bike" ? "true" : "false");
}
syncCyclingLabel();
document.getElementById("cycling-toggle").addEventListener("click", function () {
    state.profile = state.profile === "bike" ? "run" : "bike";
    try { localStorage.setItem("lw:profile", state.profile); } catch (e) {}
    syncCyclingLabel();
    rebuildGraphForProfile();
    updateRoute();
});

// ── POI toggles (in menu) ─────────────────────────────
function syncPoiLabels() {
    var t = document.getElementById("toilets-label");
    var w = document.getElementById("water-label");
    if (t) t.textContent = state.showToilets ? "On" : "Off";
    if (w) w.textContent = state.showWater ? "On" : "Off";
    var tr = document.getElementById("toilets-toggle"), wr = document.getElementById("water-toggle");
    if (tr) tr.setAttribute("aria-checked", state.showToilets ? "true" : "false");
    if (wr) wr.setAttribute("aria-checked", state.showWater ? "true" : "false");
}
syncPoiLabels();
// Turning a POI type on before any pin exists is a legitimate no-op now, and a
// toggle that visibly does nothing reads as broken. Say why, once.
function poiToggleHint() {
    if (anyPoisVisible() && state.waypoints.length === 0) {
        showBanner("Drop a pin to see toilets and water nearby", "hint");
    }
}
document.getElementById("toilets-toggle").addEventListener("click", function () {
    state.showToilets = !state.showToilets;
    try { localStorage.setItem("lw:showToilets", state.showToilets ? "1" : "0"); } catch (e) {}
    syncPoiLabels();
    refreshPois();
    poiToggleHint();
});
document.getElementById("water-toggle").addEventListener("click", function () {
    state.showWater = !state.showWater;
    try { localStorage.setItem("lw:showWater", state.showWater ? "1" : "0"); } catch (e) {}
    syncPoiLabels();
    refreshPois();
    poiToggleHint();
});
// If either was on in a previous session, paint once the map is ready.
if (anyPoisVisible()) setTimeout(refreshPois, 1200);

// ── Auto-detect miles for US/UK/MM/LR ─────────────────
var MILES_COUNTRIES = ["US", "GB", "MM", "LR"];
function autoDetectUnits(lat, lon) {
    // The user's explicit toggle beats geo-detection — without this, a manual
    // override reset on every boot.
    try { if (localStorage.getItem("lw:useMiles") !== null) return; } catch (e) {}
    fetchWithTimeout("https://photon.komoot.io/reverse?lat=" + coarseCoord(lat, 1) + "&lon=" + coarseCoord(lon, 1) + "&limit=1", null, 10000)
        .then(function (r) { return r.json(); })
        .then(function (data) {
            var feat = (data.features || [])[0];
            if (feat && feat.properties && feat.properties.countrycode) {
                var code = feat.properties.countrycode.toUpperCase();
                if (MILES_COUNTRIES.indexOf(code) !== -1) {
                    state.useMiles = true;
                    document.getElementById("unit-label").textContent = "mi";
                    syncUnitLabel();
                    updateDistance();
                    // Same chart refresh as the manual toggle — this reply can
                    // land after the chart drew, leaving its axis in km.
                    if (state.lastElevationData.length > 1) updateElevation(state.lastElevationData);
                }
            }
        })
        .catch(function () {});
}

// ── New route ─────────────────────────────────────────
document.getElementById("save-route-btn").addEventListener("click", saveNamedRoute);
// ── Route persistence (session autosave, IndexedDB) ───
function saveRoute() {
    if (state.waypoints.length === 0) {
        autosaveClear();
        return;
    }
    var data = {
        waypoints: state.waypoints.map(function (wp) {
            return { lat: wp.lat, lon: wp.lon, nodeKey: wp.nodeKey };
        }),
        mode: state.mode,
        zoom: state.map.getZoom(),
    };
    autosaveSet(data);
}

// ── Install prompt ────────────────────────────────────
var deferredInstallPrompt = null;

function setupInstallPrompt() {
    var el = document.getElementById("install-prompt");
    // Already running as installed PWA
    if (window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone) return;

    function handleInstall() {
        if (!deferredInstallPrompt) return;
        deferredInstallPrompt.prompt();
        deferredInstallPrompt.userChoice.then(function () {
            deferredInstallPrompt = null;
            el.classList.add("hidden");
        });
    }
    // Wire handlers once — beforeinstallprompt can refire and would otherwise stack listeners.
    el.addEventListener("click", handleInstall);
    el.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); handleInstall(); }
    });

    // Android/Chrome: capture the beforeinstallprompt event
    window.addEventListener("beforeinstallprompt", function (e) {
        e.preventDefault();
        deferredInstallPrompt = e;
        el.textContent = "Install app";
        el.classList.remove("hidden");
        el.setAttribute("role", "button");
        el.setAttribute("tabindex", "0");
    });

    // iOS Safari: show manual hint (informational, not a button — no install API)
    var isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    var isSafari = /Safari/.test(navigator.userAgent) && !/Chrome|CriOS|FxiOS/.test(navigator.userAgent);
    if (isIOS && isSafari) {
        while (el.firstChild) el.removeChild(el.firstChild);
        el.appendChild(document.createTextNode("Add to Home Screen: tap "));
        var s1 = document.createElement("strong");
        s1.textContent = "Share";
        el.appendChild(s1);
        el.appendChild(document.createTextNode(" → "));
        var s2 = document.createElement("strong");
        s2.textContent = "Add to Home Screen";
        el.appendChild(s2);
        el.classList.remove("hidden");
    }
}

// ── Share link ─────────────────────────────────────────
function updateShareHash() {
    if (state.waypoints.length < 2) { history.replaceState(null, "", window.location.pathname); return; }
    var pts = state.waypoints.map(function (wp) { return wp.lat.toFixed(5) + "," + wp.lon.toFixed(5); });
    // pathname + hash, dropping any ?s=<slug>: once the map holds its own
    // route the slug is stale, and keeping it meant a share of the edited route
    // ("?s=abc#r=new") resolved to the OLD short-link route on the other end.
    history.replaceState(null, "", window.location.pathname + "#r=" + pts.join(";") + "&m=" + state.mode);
}

function loadFromHash() {
    var hash = window.location.hash.replace(/^#/, "");
    if (!hash) return false;
    var params = new URLSearchParams(hash);
    var r = params.get("r");
    if (!r) return false;
    var points = r.split(";").map(function (p) {
        return parseNodeKey(p);
    });
    if (points.length < 2) return false;
    // Reject any non-finite or out-of-range coordinate. parseNodeKey uses
    // parseFloat, so a malformed "#r=foo;bar" yields NaN points that would
    // otherwise pass the length check and feed NaN into setView/addWaypointAt
    // (dead-boots the map). Defends the restore path against a bad share link.
    for (var pi = 0; pi < points.length; pi++) {
        var pt = points[pi];
        if (!isFinite(pt.lat) || !isFinite(pt.lon) ||
            pt.lat < -90 || pt.lat > 90 || pt.lon < -180 || pt.lon > 180) return false;
    }
    var m = params.get("m");
    if (m === "outback" || m === "loop" || m === "oneway") {
        state.mode = m;
        setModeButton();
        updateReverseVisibility();
    }
    return points;
}

// ── Welcome modal ──────────────────────────────────────
// Wired once at boot; openWelcomeModal() can be re-invoked from the Tips
// menu item and the dismiss listeners are already in place.

// Resolves when the welcome modal is dismissed. The boot geolocate awaits this
// on first run so the OS location prompt doesn't stack on top of the welcome
// modal — permission asked after "Start planning" has given it context.
var _welcomeDismissResolve = null;
var _welcomeDismissed = new Promise(function (res) { _welcomeDismissResolve = res; });

function wireWelcomeModal() {
    var modal = document.getElementById("welcome-modal");
    var isMacDesktop = /Mac/.test(navigator.platform) && navigator.maxTouchPoints < 2;
    var undoKey = document.getElementById("undo-key");
    if (undoKey && isMacDesktop) undoKey.textContent = "\u2318";

    function dismiss() {
        modal.classList.add("hidden");
        if (_welcomeDismissResolve) _welcomeDismissResolve();
        try { localStorage.setItem("lw:welcomed", "1"); } catch (e) { /* blocked storage */ }
    }
    document.getElementById("welcome-dismiss").addEventListener("click", dismiss);
    modal.addEventListener("click", function (e) {
        if (e.target === modal) dismiss();
    });
    document.addEventListener("keydown", function (e) {
        if (e.key === "Escape" && !modal.classList.contains("hidden")) dismiss();
    });
}

function openWelcomeModal() {
    document.getElementById("welcome-modal").classList.remove("hidden");
}

function showWelcome() {
    wireWelcomeModal();
    try {
        if (localStorage.getItem("lw:welcomed")) {
            document.getElementById("welcome-modal").classList.add("hidden");
            if (_welcomeDismissResolve) _welcomeDismissResolve(); // never shown → nothing to wait for
            return;
        }
    } catch (e) { /* blocked storage — show modal every time */ }
    // First-time user: modal is already visible by default.
}

// ── Saved Routes ──────────────────────────────────────
function saveNamedRoute() {
    if (state.waypoints.length < 2) { showBanner("Add at least 2 waypoints first"); return; }

    var inputRow = document.getElementById("save-route-input");
    var nameInput = document.getElementById("save-route-name");
    var dist = document.getElementById("distance-display").textContent;

    // Show input immediately with distance, then update with geocoded name in background
    var placeholderName = "Route \u2014 " + dist;
    nameInput.value = placeholderName;
    inputRow.classList.remove("hidden");
    nameInput.focus();
    nameInput.select();

    var startWp = state.waypoints[0];
    if (navigator.onLine) {
        fetchWithTimeout("https://photon.komoot.io/reverse?lat=" + coarseCoord(startWp.lat, 2) + "&lon=" + coarseCoord(startWp.lon, 2) + "&limit=1", null, 10000)
            .then(function (r) { return r.json(); })
            .then(function (data) {
                var feat = (data.features || [])[0];
                if (feat && feat.properties) {
                    var p = feat.properties;
                    var name = p.name || p.street || p.city;
                    // Only replace OUR placeholder: if the user has started
                    // typing (or a later Save set a different default), a reply
                    // arriving up to 10 s later must not overwrite their name.
                    if (name && inputRow.classList.contains("hidden") === false &&
                        nameInput.value === placeholderName) {
                        nameInput.value = name + " \u2014 " + dist;
                        nameInput.select();
                    }
                }
            })
            .catch(function () {});
    }
}

async function confirmSaveRoute() {
    var inputRow = document.getElementById("save-route-input");
    var nameInput = document.getElementById("save-route-name");
    // Re-entry guard: Enter + a fast second Enter (or Enter + button click)
    // both fire before the first async save completes, writing two records.
    if (inputRow.classList.contains("hidden")) return;
    var name = nameInput.value.trim();
    if (!name) return;

    inputRow.classList.add("hidden");

    var dist = document.getElementById("distance-display").textContent;
    var routeData = {
        name: name,
        distance: dist,
        waypoints: state.waypoints.map(function (wp) {
            return { lat: wp.lat, lon: wp.lon, nodeKey: wp.nodeKey };
        }),
        mode: state.mode,
        zoom: state.map.getZoom(),
        center: { lat: state.map.getCenter().lat, lon: state.map.getCenter().lng },
        routeSegments: state.routeSegments,
        elevationData: state.lastElevationData,
        ts: Date.now(),
        waypointHash: waypointHash(state.waypoints),
    };

    try {
        var db = await openDB();
        await new Promise(function (resolve, reject) {
            var tx = db.transaction("savedRoutes", "readwrite");
            tx.objectStore("savedRoutes").add(routeData);
            tx.oncomplete = resolve;
            tx.onerror = function () { reject(tx.error); };
        });
        showBanner("Route saved: " + name, "success");
        clearBannerAfter(2500);
        renderSavedRoutes();
        // Fires HERE, not in saveNamedRoute() — that only opens the name prompt.
        // Past the re-entry guard, the empty-name bail, and a completed IndexedDB
        // transaction, so this counts real saves, not abandoned dialogs or failed
        // writes. (saveRoute() at the autosave site would be wronger still: it
        // runs on every edit.)
        track("route-save", {});
    } catch (e) {
        console.error("save route:", e);
        showBanner("Couldn't save route — your browser storage may be full");
    }
}

document.getElementById("save-route-confirm").addEventListener("click", confirmSaveRoute);
document.getElementById("save-route-name").addEventListener("keydown", function (e) {
    if (isImeComposing(e)) return; // Enter/Escape belong to the IME mid-conversion
    if (e.key === "Enter") confirmSaveRoute();
    if (e.key === "Escape") document.getElementById("save-route-input").classList.add("hidden");
});

async function autoSaveSharedRoute() {
    if (state.waypoints.length < 2) return;
    var hash = waypointHash(state.waypoints);
    var existing = await findSavedRouteByHash(hash);
    if (existing) return; // dedup hit — silent

    var dist = document.getElementById("distance-display").textContent;
    var routeData = {
        name: "Route — " + dist, // placeholder; replaced by geocode below
        distance: dist,
        waypoints: state.waypoints.map(function (wp) {
            return { lat: wp.lat, lon: wp.lon, nodeKey: wp.nodeKey };
        }),
        mode: state.mode,
        zoom: state.map.getZoom(),
        center: { lat: state.map.getCenter().lat, lon: state.map.getCenter().lng },
        routeSegments: state.routeSegments,
        elevationData: state.lastElevationData,
        ts: Date.now(),
        waypointHash: hash,
    };

    var savedId;
    try {
        var db = await openDB();
        savedId = await new Promise(function (resolve, reject) {
            var tx = db.transaction("savedRoutes", "readwrite");
            var req = tx.objectStore("savedRoutes").add(routeData);
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { reject(tx.error); };
        });
    } catch (e) {
        return; // storage failure — don't toast, don't crash
    }

    showBanner("Saved to your routes", "success");
    clearBannerAfter(3000);
    renderSavedRoutes();

    // Async geocode replacement of the placeholder name.
    var startWp = state.waypoints[0];
    if (navigator.onLine) {
        fetchWithTimeout("https://photon.komoot.io/reverse?lat=" + coarseCoord(startWp.lat, 2) + "&lon=" + coarseCoord(startWp.lon, 2) + "&limit=1", null, 10000)
            .then(function (r) { return r.json(); })
            .then(function (data) {
                var feat = (data.features || [])[0];
                if (feat && feat.properties) {
                    var p = feat.properties;
                    var name = p.name || p.street || p.city;
                    if (name) {
                        updateSavedRouteName(savedId, name + " — " + dist).then(renderSavedRoutes);
                    }
                }
            })
            .catch(function () {});
    }
}

async function loadSavedRoutes() {
    try {
        var db = await openDB();
        return new Promise(function (resolve) {
            var tx = db.transaction("savedRoutes", "readonly");
            var req = tx.objectStore("savedRoutes").getAll();
            req.onsuccess = function () { resolve(req.result || []); };
            req.onerror = function () { resolve([]); };
        });
    } catch (e) { return []; }
}

async function findSavedRouteByHash(hash) {
    if (!hash) return null;
    try {
        var db = await openDB();
        return new Promise(function (resolve) {
            var tx = db.transaction("savedRoutes", "readonly");
            var req = tx.objectStore("savedRoutes").getAll();
            req.onsuccess = function () {
                var match = (req.result || []).find(function (r) {
                    return r.waypointHash === hash;
                });
                resolve(match || null);
            };
            req.onerror = function () { resolve(null); };
        });
    } catch (e) {
        return null;
    }
}

async function restoreSavedRoute(id) {
    try {
        var db = await openDB();
        var route = await new Promise(function (resolve) {
            var tx = db.transaction("savedRoutes", "readonly");
            var req = tx.objectStore("savedRoutes").get(id);
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { resolve(null); };
        });
        if (!route) { showBanner("That saved route is no longer here — it may have been deleted"); return; }

        // Same start generation as startRouteAt: a double-click, or tapping
        // route Y while X's tiles load, used to push BOTH waypoint lists. Only
        // the newest restore (or search/locate) gets to place pins.
        var gen = ++_startGen;

        // Clear existing state
        clearRouteLayers(false);

        // Restore mode
        state.mode = route.mode || "loop";
        setModeButton();
        updateReverseVisibility();

        // Restore map position
        state.map.setView([route.center.lat, route.center.lon], route.zoom || 14);

        // Reset graph if restoring into a different city than current session.
        await resetGraphIfCityChanged(route.center.lat, route.center.lon);

        // Restore path network from tiles or Overpass
        if (gen !== _startGen) return;
        await loadTilesOrPaths(route.center.lat, route.center.lon);
        if (gen !== _startGen) return;

        // Restore waypoints (clearing again: this restore wins over any pin
        // dropped while its tiles were loading)
        clearRouteLayers(false);
        for (var i = 0; i < route.waypoints.length; i++) {
            var wp = route.waypoints[i];
            var marker = createNumberedMarker(wp.lat, wp.lon, i + 1);
            wireMarkerEvents(marker);
            state.waypoints.push({ lat: wp.lat, lon: wp.lon, marker: marker, nodeKey: wp.nodeKey });
        }

        // Load tiles along every leg first, as both boot restore paths do —
        // routing against only the tiles around route.center detours wildly
        // on a long route whose legs leave that area.
        await ensureTilesAlongRoute();
        if (gen !== _startGen) return;

        // Rebuild route fully (includes closing segment, elevation, gradient colours)
        await updateRoute();
        closeMenu();
        showBanner("Loaded: " + route.name, "success");
        clearBannerAfter(2500);
    } catch (e) {
        console.error("load route:", e);
        showBanner("Couldn't open that route — try again");
    }
}

async function deleteSavedRoute(id) {
    try {
        var db = await openDB();
        await new Promise(function (resolve, reject) {
            var tx = db.transaction("savedRoutes", "readwrite");
            tx.objectStore("savedRoutes").delete(id);
            tx.oncomplete = resolve;
            tx.onerror = function () { reject(tx.error); };
        });
    } catch (e) {}
    renderSavedRoutes();
}

async function updateSavedRouteName(id, newName) {
    var name = (newName || "").trim();
    if (!name) return false;
    try {
        var db = await openDB();
        await new Promise(function (resolve, reject) {
            var tx = db.transaction("savedRoutes", "readwrite");
            var store = tx.objectStore("savedRoutes");
            var req = store.get(id);
            req.onsuccess = function () {
                var rec = req.result;
                if (!rec) { resolve(); return; }
                rec.name = name;
                store.put(rec);
            };
            tx.oncomplete = resolve;
            tx.onerror = function () { reject(tx.error); };
        });
        return true;
    } catch (e) {
        return false;
    }
}

async function restoreSavedRouteRecord(record) {
    try {
        var db = await openDB();
        await new Promise(function (resolve, reject) {
            var tx = db.transaction("savedRoutes", "readwrite");
            tx.objectStore("savedRoutes").put(record);
            tx.oncomplete = resolve;
            tx.onerror = function () { reject(tx.error); };
        });
    } catch (e) {}
}

async function renderSavedRoutes() {
    var list = document.getElementById("saved-routes-list");
    if (!list) return;
    var routes = await loadSavedRoutes();
    routes.sort(function (a, b) { return (b.ts || 0) - (a.ts || 0); });
    // Lazy hash backfill — older entries pre-dedup get their hash on first render.
    var needsBackfill = routes.filter(function (r) { return !r.waypointHash && r.waypoints; });
    if (needsBackfill.length > 0) {
        var db = await openDB();
        await new Promise(function (resolve) {
            var tx = db.transaction("savedRoutes", "readwrite");
            var store = tx.objectStore("savedRoutes");
            needsBackfill.forEach(function (r) {
                r.waypointHash = waypointHash(r.waypoints);
                store.put(r);
            });
            tx.oncomplete = resolve;
            tx.onerror = resolve;
        });
    }
    while (list.firstChild) list.removeChild(list.firstChild);
    list.classList.remove("hidden");
    if (routes.length === 0) {
        // A bare "SAVED ROUTES" header over nothing reads as broken — say
        // what the section is for instead of hiding it.
        var empty = document.createElement("div");
        empty.className = "saved-empty";
        empty.textContent = "Routes you save appear here";
        list.appendChild(empty);
        return;
    }
    for (var i = 0; i < routes.length; i++) {
        (function (route) {
            var row = document.createElement("div");
            row.className = "saved-item";
            var info = document.createElement("div");
            info.style.cssText = "flex:1;overflow:hidden;cursor:pointer;";
            var label = document.createElement("div");
            label.className = "saved-item-name";
            label.textContent = route.name;
            var detail = document.createElement("div");
            detail.className = "saved-item-detail";
            var parts = [];
            if (route.distance) parts.push(route.distance);
            // Mode chip — short label without the leading unicode symbol.
            var modeShort = (MODE_META[route.mode] || {}).word || route.mode;
            if (modeShort) parts.push(modeShort);
            // Ascent from stored elevation samples, if any. Same smoothing +
            // accumulator + dead-band as the elevation panel, so the list and
            // panel agree — raw samples here read ~12% high on noisy data.
            if (route.elevationData && route.elevationData.length > 1) {
                var ascent = computeAscent(smoothElevations(route.elevationData), 5).ascent;
                if (ascent > 0) parts.push("\u2191" + Math.round(ascent) + "m");
            }
            parts.push(new Date(route.ts).toLocaleDateString());
            detail.textContent = parts.join(" \u00b7 ");
            info.appendChild(label);
            info.appendChild(detail);
            info.addEventListener("click", function () {
                restoreSavedRoute(route.id);
            });
            // Keyboard/switch access: the row is the "open" control, so make
            // it one. (The ✎ and × buttons were reachable; opening wasn't.)
            info.setAttribute("role", "button");
            info.tabIndex = 0;
            info.setAttribute("aria-label", "Open saved route " + route.name);
            info.addEventListener("keydown", function (e) {
                if (e.target !== info) return; // keys typed in the inline rename input
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    restoreSavedRoute(route.id);
                }
            });
            var del = document.createElement("button");
            del.className = "saved-item-delete";
            del.textContent = "\u00d7";
            del.title = "Delete saved route";
            del.addEventListener("click", function (e) {
                e.stopPropagation();
                var snapshot = route; // closure captures full record for restore
                deleteSavedRoute(route.id);
                showActionBanner("Route deleted", "Undo", function () {
                    restoreSavedRouteRecord(snapshot).then(renderSavedRoutes);
                }, 5000);
            });
            var edit = document.createElement("button");
            edit.className = "saved-item-edit";
            edit.textContent = "\u270e";
            edit.title = "Rename saved route";
            edit.addEventListener("click", function (e) {
                e.stopPropagation();
                startInlineRename(label, route.id);
            });
            row.appendChild(info);
            row.appendChild(edit);
            row.appendChild(del);
            list.appendChild(row);
        })(routes[i]);
    }
}

function startInlineRename(labelEl, routeId) {
    var oldName = labelEl.textContent;
    var input = document.createElement("input");
    input.type = "text";
    input.value = oldName;
    input.className = "saved-item-rename-input";
    input.autocomplete = "off";

    var committed = false;
    function commit() {
        if (committed) return;
        committed = true;
        var newName = input.value.trim();
        if (newName && newName !== oldName) {
            updateSavedRouteName(routeId, newName).then(renderSavedRoutes);
        } else {
            labelEl.textContent = oldName;
            input.replaceWith(labelEl);
        }
    }
    function cancel() {
        if (committed) return;
        committed = true;
        labelEl.textContent = oldName;
        input.replaceWith(labelEl);
    }

    input.addEventListener("keydown", function (e) {
        if (isImeComposing(e)) return; // Enter/Escape belong to the IME mid-conversion
        if (e.key === "Enter") commit();
        else if (e.key === "Escape") cancel();
    });
    input.addEventListener("blur", commit);

    labelEl.replaceWith(input);
    input.focus();
    input.select();
}

// ── Offline indicator ──────────────────────────────────
function updateOnlineStatus() {
    var searchEl = document.getElementById("address-input");
    if (!navigator.onLine) {
        showBanner("You're offline \u2014 saved routes still work", "offline");
        if (searchEl) {
            searchEl.placeholder = "Search unavailable offline";
            searchEl.disabled = true;
        }
    } else {
        var banner = document.getElementById("info-banner");
        if (banner && banner.dataset.type === "offline") showBanner("");
        if (searchEl) {
            searchEl.placeholder = "Set starting point...";
            searchEl.disabled = false;
        }
    }
}
window.addEventListener("online", updateOnlineStatus);
window.addEventListener("offline", updateOnlineStatus);

// ── Service worker ────────────────────────────────────
if ("serviceWorker" in navigator) {
    // An installed app is resumed, not reloaded, so the browser never re-checks
    // sw.js by itself and a phone could sit on an old build for days. Ask for an
    // update whenever the app comes back to the foreground; when a new worker
    // takes over, offer a reload (the route autosaves, so nothing is lost).
    var hadSwController = !!navigator.serviceWorker.controller;
    var updateReady = false;
    var offerReload = function () {
        if (document.visibilityState !== "visible") { updateReady = true; return; }
        updateReady = false;
        showActionBanner("New version available", "Reload", function () { location.reload(); }, 30000);
    };
    navigator.serviceWorker.register("./sw.js").then(function (reg) {
        document.addEventListener("visibilitychange", function () {
            if (document.visibilityState !== "visible") return;
            reg.update().catch(function () {});
            if (updateReady) offerReload();
        });
    }).catch(function (e) {
        console.warn("SW registration failed:", e.message);
    });
    navigator.serviceWorker.addEventListener("controllerchange", function () {
        // The first install also claims the page, but there is nothing new to load.
        if (!hadSwController) { hadSwController = true; return; }
        offerReload();
    });
}

// ── Responsive resize ─────────────────────────────────
window.addEventListener("resize", function () {
    if (state.map) state.map.invalidateSize();
});

// ── Boot ───────────────────────────────────────────────
initMap();
setupAutocomplete();
initElevationScrub();
placeSearchBox();
if (topbarSearchMQ.addEventListener) topbarSearchMQ.addEventListener("change", placeSearchBox);
setupOsmIssueLink();
buildMenuLegend();
updateReverseVisibility();
showWelcome();
updateOnlineStatus();
setupInstallPrompt();

// Ensure the routing graph covers every leg of a just-restored route. Each
// waypoint's tiles may not have been loaded (addWaypointAt's fast path reuses
// whatever graph is already present), leaving mid-corridor gaps that make
// Dijkstra detour. loadTilesForLocation pulls a 5 km radius and merges into the
// graph — but a 5 km disc per waypoint only covers the corridor where waypoints
// are <10 km apart. For a sparse route (e.g. a shared start+end 42 km apart)
// that leaves a huge mid-leg hole and the detour bug persists. So we step ALONG
// each leg (~4 km spacing), not just at the waypoints, deduping at 3 km so dense
// routes don't re-load overlapping discs. Idempotent: cached tiles return fast.
async function ensureTilesAlongRoute() {
    var loaded = [];
    async function loadOnce(lat, lon) {
        var covered = loaded.some(function (p) { return haversine(p.lat, p.lon, lat, lon) < 3000; });
        if (covered) return;
        await loadTilesForLocation(lat, lon);
        loaded.push({ lat: lat, lon: lon });
    }
    for (var j = 0; j < state.waypoints.length; j++) {
        var w = state.waypoints[j];
        await loadOnce(w.lat, w.lon);
        if (j + 1 < state.waypoints.length) {
            var n = state.waypoints[j + 1];
            var dist = haversine(w.lat, w.lon, n.lat, n.lon);
            var steps = Math.ceil(dist / 4000); // one load every ~4 km along the leg
            for (var s = 1; s < steps; s++) {
                var t = s / steps;
                await loadOnce(w.lat + t * (n.lat - w.lat), w.lon + t * (n.lon - w.lon));
            }
        }
    }
}

// ── Share short-links (?s=<slug>) ──────────────────────
// Copy `text` to the clipboard with a banner confirmation; fall back to a
// read-only input the user can select if the Clipboard API is unavailable.
function copyText(text, okMsg) {
    function fallback() {
        var banner = document.getElementById("info-banner");
        banner.textContent = "";
        var label = document.createElement("span");
        label.textContent = "Copy: ";
        var input = document.createElement("input");
        input.type = "text"; input.readOnly = true; input.value = text; input.className = "share-input";
        banner.appendChild(label); banner.appendChild(input);
        banner.dataset.type = "share"; banner.className = "info-banner share"; banner.style.display = "block";
        input.focus(); input.select();
        setTimeout(function () { if (banner.dataset.type === "share") showBanner(""); }, 8000);
    }
    if (navigator.clipboard) {
        navigator.clipboard.writeText(text).then(function () {
            showBanner(okMsg, "success"); clearBannerAfter(2500);
        }).catch(fallback);
    } else {
        fallback();
    }
}

// "Shorten link" menu action: POST the current route hash to the Worker and copy
// the returned short URL. Opt-in (stores the route server-side); if the Worker is
// unreachable the full #r= link still works, so we copy that instead.
async function shortenCurrentRoute() {
    var hash = window.location.hash;
    if (!hash || hash.indexOf("r=") === -1) {
        showBanner("Add at least 2 waypoints first");
        return;
    }
    showBanner("Shortening…", "loading");
    try {
        // Timed out like every other network call: a hung POST left the
        // "Shortening…" banner up indefinitely.
        var resp = await fetchWithTimeout(WORKER_BASE + "/api/links", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ hash: hash }),
        }, 10000);
        if (!resp.ok) throw new Error("status " + resp.status);
        var data = await resp.json();
        // Trust boundary: the resolve path validates data.hash strictly, but this
        // path copied data.url verbatim — a compromised/buggy Worker could put an
        // arbitrary string (e.g. a phishing URL) straight onto the clipboard.
        if (typeof data.url !== "string" || data.url.indexOf("https://legwork.day/") !== 0) {
            throw new Error("unexpected url shape");
        }
        copyText(data.url, "Short link copied!");
        // After the url-shape check, so a rejected response isn't counted as a
        // share — the catch below falls back to copying the full link, which is
        // a different outcome for the user and shouldn't look identical here.
        track("route-share", {});
    } catch (e) {
        copyText(window.location.href, "Couldn't shorten — copied the full link");
    }
}

// Boot: if the URL is a short link (?s=<slug>), resolve it to the route hash and
// hand it to the existing #r= restore path. Worker/network failure falls through
// to a normal boot — short links degrade, the app doesn't.
async function maybeResolveShortLink() {
    var s = new URLSearchParams(window.location.search).get("s");
    if (!s || !/^[A-Za-z0-9-]{3,40}$/.test(s)) return;
    try {
        // Boot awaits this, so it MUST be bounded: a hung request on a flaky
        // connection blocked autosave restore and geolocation for minutes.
        var resp = await fetchWithTimeout(WORKER_BASE + "/api/links/" + encodeURIComponent(s), null, 8000);
        if (resp.ok) {
            var data = await resp.json();
            // Validate the server-returned hash shape before trusting it into the
            // address bar — defense in depth, so a compromised/buggy resolve can't
            // forge an arbitrary same-origin path via replaceState. It must be a
            // bare "#r=<coords>&m=<mode>" route fragment, nothing else.
            if (data && typeof data.hash === "string" &&
                /^#r=[-0-9.,;]+&m=(loop|outback|oneway)$/.test(data.hash)) {
                // Replace ?s=… with the resolved #r=… (clean URL, no extra history entry).
                window.history.replaceState(null, "", window.location.pathname + data.hash);
            } else {
                showBanner("That short link wasn't found");
            }
        } else if (resp.status === 404) {
            showBanner("That short link wasn't found");
        } else if (resp.status === 429) {
            // Shared limiter with link creation, so a busy office/club NAT can
            // hit it — say so instead of booting to an empty map in silence.
            showBanner("Too many short links opened just now — wait a minute and reload");
        } else {
            showBanner("Couldn't open that short link — reload to try again");
        }
    } catch (e) {
        /* Worker/network down or timed out — say so, then boot normally. */
        showBanner("Couldn't open that short link — reload to try again");
    }
}

// Migrate old localStorage to IndexedDB first so autosaveGet sees migrated data.
(async function () {
    await migrateLocalStorage();
    renderSavedRoutes();

    await maybeResolveShortLink();

    var sharedPoints = loadFromHash();
    var savedRoute = !sharedPoints ? await autosaveGet() : null;

    if (sharedPoints) {
        // Restore from share link
        var center = sharedPoints[0];
        state.map.setView([center.lat, center.lon], 14);
        autoDetectUnits(center.lat, center.lon);
        await resetGraphIfCityChanged(center.lat, center.lon);
        await loadTilesOrPaths(center.lat, center.lon);
        for (var i = 0; i < sharedPoints.length; i++) {
            await addWaypointAt(sharedPoints[i].lat, sharedPoints[i].lon, { exactPosition: i === 0, restore: true });
        }
        // addWaypointAt only loads tiles *near* each waypoint, so a long route can
        // be missing the mid-corridor tiles between far-apart waypoints. Routing
        // then detours wildly through whatever IS loaded (e.g. 400 km for a 41 km
        // route) and only corrected when a later map click re-routed against a graph
        // that had since background-loaded. Eagerly load tiles spanning every leg,
        // then route once against the now-complete graph. (~3 km dedup: each load
        // covers a 5 km radius, so nearby waypoints don't refetch.)
        await ensureTilesAlongRoute();
        await updateRoute();
        await autoSaveSharedRoute();
        return;
    }

    if (savedRoute && savedRoute.waypoints && savedRoute.waypoints.length > 0) {
        // Restore last session's route
        if (savedRoute.mode) {
            state.mode = savedRoute.mode;
            setModeButton();
            updateReverseVisibility();
        }
        var sw = savedRoute.waypoints;
        var ctr = sw[0];
        state.map.setView([ctr.lat, ctr.lon], savedRoute.zoom || 14);
        autoDetectUnits(ctr.lat, ctr.lon);
        await resetGraphIfCityChanged(ctr.lat, ctr.lon);
        await loadTilesOrPaths(ctr.lat, ctr.lon);
        for (var i = 0; i < sw.length; i++) {
            await addWaypointAt(sw[i].lat, sw[i].lon, { exactPosition: i === 0, restore: true });
        }
        // Same incomplete-graph race as the share-restore path: load tiles across
        // every leg, then route once against the complete graph.
        await ensureTilesAlongRoute();
        await updateRoute();
        return;
    }

    if (navigator.geolocation) {
        // Fresh start — geolocate. On first run the welcome modal is still up;
        // wait for "Start planning" so the OS permission prompt arrives with
        // context instead of stacked on top of the modal (the classic cause of
        // a reflexive "Don't Allow"). Returning users resolve immediately.
        if (!document.getElementById("welcome-modal").classList.contains("hidden")) {
            await _welcomeDismissed;
        }
        navigator.geolocation.getCurrentPosition(
            function (pos) {
                var lat = pos.coords.latitude;
                var lon = pos.coords.longitude;
                showGpsDot(lat, lon);
                // The fix can arrive well after boot. If the user has meanwhile
                // searched, located, opened a saved route or dropped a pin, a
                // late fix must not yank the map away or append a GPS pin.
                if (_startGen > 0 || state.waypoints.length > 0) return;
                autoDetectUnits(lat, lon);
                startRouteAt(lat, lon);
            },
            function () {
                // Geolocation failed — prompt user to search. Only open the
                // menu when the search box actually lives there; on desktop
                // it's already visible in the top bar.
                var input = document.getElementById("address-input");
                if (!(input && input.closest(".topbar-search-slot"))) openMenu();
                if (input) { input.focus(); input.placeholder = "Search for your location to get started"; }
            },
            { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
        );
    }
})();
