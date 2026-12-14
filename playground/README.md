# Playground and documentation

The existing route planner and analysis UI live here. They use the same library
and worker entry points as npm consumers. Vite bundles Apache Arrow and both
worker levels; the routing code has no CDN imports. Maps and contours still load
MapLibre, d3-contour and OpenStreetMap tiles on demand.

From the repository root:

```sh
npm ci
npm run dev
npm run build:playground
npm run preview
```

`build:playground` writes a complete static site to `dist/playground/`. Its relative
asset URLs work at a GitHub Pages repository subpath or at a domain root. Serve or
upload that directory as a whole.

By default the playground loads the iRail CDN's live LC 2.0-alpha timetable
(`https://irail.github.io/iRail-cdn/manifest.jsonld`). It starts at the current
time, clamped to the feed's coverage, and preselects Gent-Sint-Pieters and
Liège-Guillemins when the source names them.

On a journey, each leg names its train as the iRail API does (**IC 502**). Click the
train to unfold its run on that day: every stop with its time, delay, platform and
cancellation, and the part of the run the journey rides marked. Click a station to open
its real-time liveboard (departures and arrivals of the next hour, with delays, platforms
and cancellations); trains on the board unfold the same way. The iRail comparison page
(`irail.html`) has the same clickable trains and stations in both of its result lists.

Places are chosen with the search boxes only (station names); the route map just shows the
selected journey, and is hidden on screens narrower than 900 px. With one network, both pages
plan by train only (`maxWalkMeters: 0`), like the iRail API; the isochrone tab keeps its walking
setting (default 120 minutes of travel).

The analysis tab draws five travel-time bands, dark (close) to light (far), in one red-orange
hue stepped in OKLCH lightness: 15/30/60/90/120 min for the default 120 min, and nice round
limits for each other maximum (15 to 360 min, `ISO_BANDS` in `main.mjs`). The bands are opaque,
with the base map drawn over them at 20% so streets and names stay readable; the legend shows the
resulting colors. Reached stops, colored by network, are hidden unless **Show reached stops** is
checked.

## Network combinations

The **Timetable** dropdown offers the NMBS default and two feed indexes in `public/networks/`, built
from the [Belgian multimodal CDN](https://irail.github.io/be-multi-modal-cdn/sources.json) and
[traindown-pebble](https://irail.github.io/traindown-pebble/sources.json):

- `?data=./networks/nmbs-stib-delijn-tec/`: NMBS + MIVB/STIB + De Lijn + TEC, with Deinze
  Filliersdreef → Gent Korenmarkt perron 2 (bus, train, tram) preselected;
- `?data=./networks/nmbs-ns-eurostar-sncf/`: NMBS + NS (and Dutch regional rail) + Eurostar + SNCF,
  with Paris-Nord → Amsterdam-Centraal preselected.

With more than one network the route planner walks up to 500 m (straight line, 5 km/h) to, from
and between stops; that is how a train connects to a metro, bus or Eurostar. The radius is under
**Advanced**. Real-time data:

- NMBS, Eurostar, NS and SNCF: the feeds named in their manifests. The Dutch feed
  (`gtfs.ovapi.nl`) sends no CORS headers, so browsers cannot read it and Dutch trains stay scheduled.
  SNCF's feed marks its updates `ADDED` under shortened trip ids (`OCESN5300F` for the timetable's
  `OCESN5300F1187_F:OUI:…`), so they match no scheduled trip and are not applied.
- De Lijn and TEC: the Belgian Mobility Card open data API
  (`api-management-discovery-production.azure-api.net/api/gtfs/feed/{delijn|tec}/rt/trip-update?format=protobuf`),
  without a key and with CORS, but rate limited. Its ids are prefixed (`gt:delijn:…`, `gs:tec:…`),
  which `tripIdTemplate`/`stopIdTemplate` in `sources.json` strip. Each poll is about 3 MB per operator.
- MIVB/STIB: that API has no keyless STIB feed. `sources.json` names
  `https://data.gtfs.be/rt/stib/tripupdates.pb` (no key; ids match the CDN), but that server sends no
  CORS headers, so browsers cannot read it yet and MIVB/STIB stays scheduled (Node.js can).

A feed that fails (rate limit, CORS) only affects its own network; the others keep updating. Open panels and the board
are reloaded whenever the real-time feed changes.

Choose **Your own URL…** in the page's **Timetable** dropdown and enter a publisher's absolute manifest URL, use
`?data=https://publisher.example/manifest.jsonld`, or set `VITE_DATA_URL` before
building. For GitHub Actions, the optional `PLANNER_DATA_URL` repository variable
sets the build default. An empty value uses the iRail CDN default. Publishers must
enable CORS for browser access.

## iRail API comparison

`irail.html` is a second page, built from the same sources, that looks like
[irail.be](https://github.com/iRail/irail.be). Each search runs against
`https://api.irail.be/v1/connections` and against the planner library (in a
worker, on the iRail CDN data), then shows:

- a verdict (same earliest arrival?) and a per-journey diff with a reason for every
  difference;
- timings for both sides: first request, a repeat of the same request, and the
  planner's one-off start-up. Requests run one after the other so they do not
  distort each other;
- both result lists side by side in irail.be's card style.

Both sides apply realtime delays and cancellations, from different feeds (iRail's
own sources and the NMBS/SNCB GTFS Realtime feed), so they can disagree and the
diff says so. (The main page, `index.html`, refreshes its journeys the same way.) While the page is open, `planner.watchRealtime()` checks the planner's
feed every 30 seconds; when it changes, both sides are asked again and the results
are redrawn in place, keeping the cards you opened. The API lists the next departures including slower ones, the planner
lists Pareto-optimal alternatives within its search window. Journeys match when
their scheduled departure and arrival instants are equal. The logic is in
`compare.mjs` and covered by `test/compare.test.mjs`.

Station names come from the iRail CDN's `stations.arrow` extension (columns
`name`, `alternativeFr/Nl/De/En`, `avgStopTimes`, `iri`; found through the
manifest's `irail:extensions` link and `irail.json`), because the LC `stops.arrow`
has a single label per stop. `irail/stations.mjs` ports irail.be's station search:
text in any language matches, the language picker chooses the displayed label,
and results rank exact > word prefix > prefix > partial, then by `avgStopTimes`
descending. The main page's From and To boxes use the same search (`stations({ query })`), so "Renaix" finds Ronse; stops whose own label or id contains the text are added for timetables without station data. Places the matches leave free are filled with fuzzy matches (a missing, extra,
wrong or swapped letter: "Gnet", "Brusels"), busiest first. Covered by `test/stations.test.mjs`.

The quick start, API reference and format notes in `index.html` are the hosted
library documentation. Keep these and the repository README consistent.
