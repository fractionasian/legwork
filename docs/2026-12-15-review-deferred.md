# Deferred items — 2026-12-15 review

Four-reviewer pass (routing and data; security and privacy; phone UX and
accessibility; performance and reliability). Fixed in PR #60: big path loads
lost to a call-stack limit, failed tiles dropped silently, same-node pins drawn
as a failed leg, exact positions sent to Photon, keyboard access to the menu's
on/off rows, the "What Legwork counts" text, bike out-and-back routed home on
its own, and Locate no longer clearing a route. Everything below was NOT done.
Items in the earlier deferred docs are not repeated.

## Peter's calls

- **No way to add a second pin without a pointer.** Waypoints come only from a
  map tap; search sets the start. Keyboard and screen-reader users can't build
  a route. Peter, 2026-12-15: list it as a possible future upgrade, probably
  unnecessary. Trigger: a user who needs it.
- **Toolbar at 320 px.** Estimated to clip the distance pill by about 20 px
  (traced from the CSS, not seen in a browser). Peter, 2026-12-15: probably
  fine at that size.
- **An arrow on a bike out-and-back's way home** where a one-way sends it
  another way. Peter was unsure it's needed. The way home is drawn as a fainter
  dashed line only where it differs. Trigger: users confused by the second line.

## Medium, open

- Share links, short links and autosave drop the bike/run profile, so the
  recipient routes on their own (`updateShareHash`, `loadFromHash`; the Worker's
  hash pattern would need `&p=bike` too).
- A failed elevation fetch becomes 0 m and invents climb (`fetchElevation`).
- GPX writes `<ele>` only on about 20% of trackpoints (`exportGPX`).
- `sampleRoute` keeps only existing vertices, so a long straight edge hides a
  hill between its ends.
- Purging a slug leaves the same route live under another slug (`purgeLink`
  works by slug, not by hash).
- `/v1/event` accepts free text up to 60 characters as a suburb and 0.1° buckets;
  `n` on `pin-drop` is a raw integer. Honest clients don't send these.
- Anyone can reserve vanity slugs, and a rejected slug is held for good.
- A crafted `#r=` link with far-apart pins makes the opener load thousands of
  graph cells; `loadFromHash` has no point or leg-length cap.
- The session graph is never evicted and keeps the raw GeoJSON beside it.
- A pin on a disconnected fragment searches the whole component twice per
  route update; seconds on a very large graph.
- Address search still clears the route with no undo (Locate no longer does).
- Every map tap drops a pin, including the tap that closes a menu or popup.
- Tapping a pin deletes it with no undo on touch.
- The side menu and welcome card have no focus management; the closed menu
  stays in the tab order.
- Low-contrast menu text (3.3:1 and 2.0:1), small banner action buttons, a
  failure message that shows the raw error and never says "offline".

## Low, open

- The service worker's tile-host check is a substring match on the URL.
- Open-Meteo's elevation fallback receives route points at 5 decimals.
- `medianFilter` lets a high spike through at the first or last sample.
