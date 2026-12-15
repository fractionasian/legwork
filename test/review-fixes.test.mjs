// Fixes from the 2026-12-15 review. Each test failed on the code before its fix.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const quiet = { log() {}, warn() {}, error() {} };

function loadTiles(extra = {}) {
  const ctx = vm.createContext({ console: quiet, state: { profile: "run" }, ...extra });
  vm.runInContext(read("routing.js"), ctx, { filename: "routing.js" });
  vm.runInContext(read("tiles.js"), ctx, { filename: "tiles.js" });
  vm.runInContext("setClimbWeight(0); setTurnCost(0);", ctx);
  return ctx;
}

// Pulls one top-level function out of app.js by name, so it can run in a sandbox
// without the DOM the rest of app.js needs.
function appFunction(name) {
  const src = read("app.js");
  const start = src.search(new RegExp("^(async )?function " + name + "\\(", "m"));
  assert.ok(start >= 0, "app.js has function " + name);
  const open = src.indexOf("{", start);
  let depth = 0, i = open;
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) break;
  }
  return src.slice(start, i + 1);
}

// A v2 compact tile, as build-tiles.js writes it.
function tile(n, offset) {
  return { v: 2, features: ways(n, offset).features.map((f) => [f.properties.id, "footway", "", f.geometry.coordinates]) };
}

function ways(n, offset) {
  const features = [];
  for (let i = 0; i < n; i++) {
    const lat = -31.9 - (i % 1000) * 0.0003, lon = 115.8 + Math.floor((i + offset) / 1000) * 0.0003;
    features.push({ type: "Feature", properties: { id: "w" + (i + offset), highway: "footway" },
      geometry: { type: "LineString", coordinates: [[lon, lat], [lon + 0.0002, lat]] } });
  }
  return { type: "FeatureCollection", features };
}

test("a very large second path load is merged, not lost to a call-stack limit", () => {
  const app = loadTiles();
  app.applyPaths(ways(10, 0), { skipRender: true });
  const big = ways(300000, 10);
  let threw = null;
  try { app.applyPaths(big, { skipRender: true }); } catch (e) { threw = e; }
  assert.equal(threw, null, "the merge must not throw");
  assert.equal(app.state.pathFeatures.features.length, 300010);
});

test("a path load that throws part-way does not mark its ways as already loaded", () => {
  const app = loadTiles();
  app.applyPaths(ways(10, 0), { skipRender: true });
  // Make the graph step throw once, as a failed merge would.
  const real = app.ensureGraph;
  app.ensureGraph = () => { app.ensureGraph = real; throw new Error("boom"); };
  assert.throws(() => app.applyPaths(ways(5, 5000), { skipRender: true }));
  app.applyPaths(ways(5, 5000), { skipRender: true }); // the retry
  const ids = new Set(app.state.pathFeatures.features.map((f) => f.properties.id));
  for (let i = 5000; i < 5005; i++) assert.ok(ids.has("w" + i), "w" + i + " present after the retry");
  assert.ok(app.state.graph.nNodes > 20, "the retried ways reached the graph");
});

test("a tile that fails once is fetched again before the load reports done", async () => {
  const calls = {};
  const fetchWithTimeout = async (url) => {
    const file = url.split("/").pop().split("?")[0];
    calls[file] = (calls[file] || 0) + 1;
    if (calls[file] === 1 && file !== "a.json") throw new Error("network");
    return { ok: true, json: async () => tile(2, file.charCodeAt(0) * 10) };
  };
  const app = loadTiles({ fetchWithTimeout, showBanner() {}, cacheGet: async () => null, cacheSet: async () => true,
    setTimeout: (fn) => fn() });
  const tiles = ["a.json", "b.json", "c.json"].map((file) => ({ file, suburbs: [] }));
  const res = await app.loadTilesFromList("perth", "v1", tiles, { banner: false });
  assert.equal(res.fetched, 3, "all three tiles loaded");
  assert.equal(res.failed, 0);
  assert.equal(calls["b.json"], 2);
});

test("a tile that keeps failing is reported, so the caller can say so", async () => {
  const fetchWithTimeout = async (url) => {
    if (url.includes("b.json")) throw new Error("network");
    return { ok: true, json: async () => tile(2, 7) };
  };
  const app = loadTiles({ fetchWithTimeout, showBanner() {}, cacheGet: async () => null, cacheSet: async () => true,
    setTimeout: (fn) => fn() });
  const tiles = ["a.json", "b.json"].map((file) => ({ file, suburbs: [] }));
  const res = await app.loadTilesFromList("perth", "v1", tiles, { banner: false });
  assert.equal(res.fetched, 1);
  assert.equal(res.failed, 1);
});

test("two pins on the same path node are a zero-length leg: no gap-fill, no failure", async () => {
  let gapFills = 0;
  const ctx = vm.createContext({
    console: quiet, state: { graph: {} }, _routeGen: 1,
    dijkstra: (g, a, b) => (a === b ? { dist: 0, path: [a] } : null),
    haversine: () => 0, legNeedsGapFill: () => false,
    fillGapAndRetry: async () => { gapFills++; return null; },
  });
  vm.runInContext(appFunction("resolveSegment"), ctx);
  const wp = { lat: -31.95, lon: 115.86, nodeKey: "-31.95,115.86" };
  const seg = await ctx.resolveSegment(wp, { ...wp }, 1);
  assert.equal(gapFills, 0, "no network gap-fill for a zero-length leg");
  assert.ok(seg.result && seg.result.path.length === 1, "a one-node path, not a failure");
  assert.match(appFunction("updateRoute"), /path\.length === 1/, "updateRoute treats a one-node path as an empty leg");
});

test("third-party geocoders get a rounded position, never the exact one", () => {
  const ctx = vm.createContext({});
  vm.runInContext(appFunction("coarseCoord"), ctx);
  assert.equal(ctx.coarseCoord(-31.952312, 1), "-32.0");
  assert.equal(ctx.coarseCoord(115.861349, 2), "115.86");
  const src = read("app.js");
  const sends = src.match(/(reverse\?lat=|&lat=|&lon=)" \+ [^+]+/g) || [];
  assert.ok(sends.length >= 10, "found the Photon position parameters: " + sends.length);
  for (const p of sends) assert.match(p, /\+ coarseCoord\(/, "rounded: " + p);
});

test("the menu's on/off rows can be reached and switched without a pointer", () => {
  const html = read("index.html");
  for (const id of ["unit-toggle", "cycling-toggle", "toilets-toggle", "water-toggle"]) {
    const tag = html.match(new RegExp('<div[^>]*id="' + id + '"[^>]*>'));
    assert.ok(tag, id);
    assert.match(tag[0], /tabindex="0"/, id + " is focusable");
    assert.match(tag[0], /role="(switch|button)"/, id + " has a role");
  }
  assert.match(read("app.js"), /function bindKeyboardToggle\(/);
});

test("'What Legwork counts' mentions the city count and what a short link keeps", () => {
  const html = read("index.html");
  const box = html.slice(html.indexOf('class="menu-privacy"'), html.indexOf("</details>", html.indexOf('class="menu-privacy"')));
  assert.match(box, /city/i);
  assert.match(box, /short link/i);
  assert.doesNotMatch(box, /Nothing it stores includes your IP address, your route's shape/);
});
