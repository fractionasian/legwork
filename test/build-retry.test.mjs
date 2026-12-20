// The weekly tile build gives a city whose Overpass query failed one more try
// after the rest of the run (scripts/build-tiles.js, buildAll).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildAll, parseJSONBody } = require("../scripts/build-tiles.js");

const city = id => ({ id, name: id[0].toUpperCase() + id.slice(1) });
const quiet = { pauseMs: 30000, retryPauseMs: 180000, log: () => {} };

function recorder(outcomes) {
    const calls = [];
    const waits = [];
    const buildOne = async c => {
        calls.push(c.id);
        const next = outcomes[c.id].shift();
        return next;
    };
    return { calls, waits, buildOne, wait: async ms => { waits.push(ms); } };
}

test("a city that fails once is tried again after the rest, and the run is clean", async () => {
    const r = recorder({ perth: [true], brisbane: [false, true], darwin: [true] });
    const failed = await buildAll([city("perth"), city("brisbane"), city("darwin")], r.buildOne, { ...quiet, wait: r.wait });
    assert.deepEqual(failed, []);
    assert.deepEqual(r.calls, ["perth", "brisbane", "darwin", "brisbane"]);
    // Two 30 s gaps in the first pass, then the long pause before the retry.
    assert.deepEqual(r.waits, [30000, 30000, 180000]);
});

test("a city that fails twice is reported failed; the others are not retried", async () => {
    const r = recorder({ london: [false, false], tokyo: [true], singapore: [false, true] });
    const failed = await buildAll([city("london"), city("tokyo"), city("singapore")], r.buildOne, { ...quiet, wait: r.wait });
    assert.deepEqual(failed, ["london"]);
    assert.deepEqual(r.calls, ["london", "tokyo", "singapore", "london", "singapore"]);
    assert.deepEqual(r.waits, [30000, 30000, 180000, 30000]);
});

test("a clean run makes no second pass and no long pause", async () => {
    const r = recorder({ perth: [true], hobart: [true] });
    const failed = await buildAll([city("perth"), city("hobart")], r.buildOne, { ...quiet, wait: r.wait });
    assert.deepEqual(failed, []);
    assert.deepEqual(r.waits, [30000]);
});

test("an error page instead of JSON says what the server said", () => {
    assert.deepEqual(parseJSONBody('{"elements":[]}'), { elements: [] });
    const page = '<?xml version="1.0"?><html><body><p>Error: runtime error: open64: 0 Success /osm3s_osm_base Dispatcher_Client::request_read_and_idx::timeout. The server is probably too busy to handle your request.</p></body></html>';
    assert.throws(() => parseJSONBody(page), /not JSON: .*too busy/);
    assert.throws(() => parseJSONBody(""), /not JSON: \(empty body\)/);
});
