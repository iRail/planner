import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createPlanner } from "../src/index.mjs";
import { buildStations, resolveStation } from "../src/irail-stations.mjs";
import { identifierIndex } from "../src/transit-identifiers.mjs";
import { timetable, start } from "./helpers/timetable.mjs";
import { encodeFeed } from "./helpers/gtfs-rt.mjs";
import { startWorker } from "./helpers/worker.mjs";
import { serviceDayInstant } from "../playground/service-day.mjs";
import { serviceDateOf } from "../src/irail-time.mjs";

// An operator with opaque identifiers, station/platform hierarchies, and
// non-consecutive passenger-stop sequences. No country-specific configuration.
const base = "https://operator.example/";
const iri = (id) => `${base}places/${id}`;
const tripIri = `${base}runs/train%2F001`;
const stopRows = [
  ["Origin", "HKI", -1],
  ["Origin", "HKI_1", 0],
  ["Interchange", "X-2", -1],
  ["Interchange", "X-2_west", 2],
  ["Destination", "DES", -1],
  ["Destination", "DES_3", 4],
  ["Disconnected", "isolated", -1],
  ["Origin", "HKI_2", 0],
].map(([name, id, parentIdx], i) => ({
  name, iri: iri(id), parentIdx, lat: 51 + i * 0.01, lon: 4,
  minTransferTime: 0, regionIri: null,
}));
const row = (from, to, dep, arr, seq, nextSeq) => ({
  departureStopIdx: from, arrivalStopIdx: to,
  departureTimeOffset: dep, arrivalTimeOffset: arr,
  tripIdx: 0, stopSequence: seq, arrivalStopSequence: nextSeq,
});
const trip = (stops, extra = {}) => ({
  tripId: "train/001", startDate: 20261108, stops, ...extra,
});
async function setup(t, { updates = [], templates = true, connections, ...extra } = {}) {
  const fixture = await timetable({
    regions: false,
    stopRows,
    tripRows: [{ iri: tripIri, routeIdx: 0, shortName: "IC 8", headsign: "Destination" }],
    routeRows: [{ iri: `${base}lines/intercity`, shortName: "IC 8", longName: "Intercity", routeType: 102 }],
    connections: connections ?? [row(1, 3, 0, 600, 10, 20), row(3, 5, 660, 1200, 20, 35)],
    manifest: {
      timeZone: "Europe/Helsinki",
      realtime: [{
        "@id": "rt.pb", "@type": "GtfsRealtimeFeed",
        ...(templates ? {
          tripTemplate: `${base}runs/{trip_id}`, stopTemplate: `${base}places/{stop_id}`,
        } : {}),
      }],
    },
    ...extra,
  });
  t.after(() => rm(fixture.directory, { recursive: true, force: true }));
  let timestamp = start;
  const setFeed = async (trips) => writeFile(
    path.join(fixture.directory, "rt.pb"), encodeFeed({ timestamp: ++timestamp, trips }),
  );
  await setFeed(updates);
  const fetcher = async (url) => {
    try {
      const response = new Response(await readFile(
        path.join(fixture.directory, new URL(url).pathname.slice("/data/".length)),
      ));
      Object.defineProperty(response, "url", { value: String(url) });
      return response;
    } catch { return new Response("missing", { status: 404 }); }
  };
  const planner = createPlanner({ dataUrl: "https://example.org/data/manifest.jsonld", fetch: fetcher });
  await planner.init();
  return { ...fixture, planner, setFeed };
}
const query = (destination = 4) => ({
  origin: { sourceId: "default", stopIdx: 0 },
  destination: { sourceId: "default", stopIdx: destination },
  departureAfter: start, maxWalkMeters: 0, windowMode: "full",
});
const delayUpdates = () => [trip([
  { stopSequence: 10, stopId: "HKI_2", departure: { delay: 120 } },
  { stopSequence: 20, arrival: { delay: 200 }, departure: { delay: 300 } },
  { stopSequence: 35, arrival: { delay: 450 } },
])];

test("opaque station IRIs and platform hierarchies work throughout the public API", async (t) => {
  const { planner } = await setup(t, { updates: delayUpdates() });
  const stations = await planner.stations();
  assert.equal(planner.sources[0].stops.parentIdx[1], 0);
  assert.equal(stations.length, 4);
  assert.equal((await planner.stations({ query: "Origin" }))[0].id, iri("HKI"));
  for (const station of ["Origin", iri("HKI"), iri("HKI_1"), "HKI_2", { id: iri("HKI") }]) {
    const board = await planner.liveboard({ station, time: new Date(start * 1000) });
    assert.equal(board.station.uri, iri("HKI"));
    assert.equal(board.entries.length, 1);
    assert.equal(board.entries[0].delay, 120);
    assert.equal(board.entries[0].platform, "2");
    assert.equal(board.entries[0].destination.id, iri("DES"));
  }
  const [connection] = await planner.connections({ from: "Origin", to: "Destination", time: new Date(start * 1000), limit: 1 });
  assert.equal(connection.departureDelay, 120);
  assert.equal(connection.arrivalDelay, 450);
  assert.equal(connection.legs[0].stops[0].arrivalDelay, 200);
  assert.equal(connection.legs[0].stops[0].departureDelay, 300);
  assert.equal(connection.legs[0].from.station.id, iri("HKI"));
});

test("sequence-only updates and a changed platform adjust journeys and their labels", async (t) => {
  const { planner } = await setup(t, { updates: delayUpdates() });
  const result = await planner.plan(query());
  assert(result.found);
  const [leg] = result.options[0].legs;
  assert.equal(leg.tripIri, tripIri);
  assert.equal(leg.boardTime, start + 120);
  assert.equal(leg.alightTime, start + 1650);
  assert.equal(leg.boardDelay, 120);
  assert.equal(leg.alightDelay, 450);
  assert.equal(leg.boardPlatform, "2");
  assert.equal(leg.arrivalStopSequence, 35);
  assert.equal((await planner.refreshRealtime())[0].delayed, 1);
  const before = await planner.plan({ ...query(), departureAfter: undefined, arrivalBefore: start + 1500 });
  assert.equal(before.found, false, "arrive-by respects the real-time arrival");
});

test("templates are optional with unambiguous local GTFS ids or exact IRIs", async (t) => {
  const { planner, setFeed } = await setup(t, {
    templates: false,
    updates: [trip([
      { stopId: "HKI_2", departure: { delay: 60 } },
      { stopId: "DES_3", arrival: { delay: 90 } },
    ])],
  });
  const result = await planner.plan(query());
  assert.equal(result.options[0].legs[0].boardDelay, 60);
  assert.equal(result.options[0].legs[0].alightDelay, 90);
  await setFeed([trip([{ stopId: iri("DES_3"), arrival: { delay: 180 } }], { tripId: tripIri })]);
  await planner.refreshRealtime();
  assert.equal((await planner.plan(query())).options[0].legs[0].alightDelay, 180);
});

test("sequence-only feeds require no identifier configuration beyond matching trip ids", async (t) => {
  const { planner } = await setup(t, { templates: false, updates: [trip([
    { stopSequence: 10, departure: { delay: 60 } },
    { stopSequence: 35, arrival: { time: start + 1380 } },
  ])] });
  const [leg] = (await planner.plan(query())).options[0].legs;
  assert.equal(leg.boardDelay, 60);
  assert.equal(leg.alightDelay, 180);
});

test("an explicit template disambiguates namespaces without guessing a conflicting raw id", async (t) => {
  for (const templates of [false, true]) {
    const { planner } = await setup(t, {
      templates, updates: delayUpdates(),
      tripRows: [
        { iri: tripIri, routeIdx: 0, shortName: "IC 8", headsign: "Destination" },
        { iri: `${base}other-runs/train%2F001`, routeIdx: 0, shortName: "Other", headsign: "Elsewhere" },
      ],
    });
    const [leg] = (await planner.plan(query())).options[0].legs;
    assert.equal(leg.boardDelay, templates ? 120 : 0);
    assert.equal((await planner.refreshRealtime())[0].unmatched, templates ? 0 : 1);
  }
});

test("a new platform not present in the schedule still matches by sequence", async (t) => {
  const { planner } = await setup(t, { updates: [trip([
    { stopSequence: 10, stopId: "HKI_9", departure: { delay: 60 } },
  ])] });
  const [leg] = (await planner.plan(query())).options[0].legs;
  assert.equal(leg.boardDelay, 60);
  assert.equal(leg.boardPlatform, "9");
});

test("trip-wide delays widen page discovery to include trains scheduled before the query", async (t) => {
  const { planner } = await setup(t, { updates: [trip([], { delay: 3600 })] });
  const result = await planner.plan({ ...query(), departureAfter: start + 1800 });
  assert(result.found);
  assert.equal(result.options[0].departure, start + 3600);
  assert.equal(result.options[0].legs[0].alightDelay, 3600);
});

test("sequence delay propagation crosses skipped stops and stops at NO_DATA", async (t) => {
  const { planner, setFeed } = await setup(t, {
    updates: [trip([
      { stopSequence: 10, departure: { delay: 120 } },
      { stopSequence: 20, relationship: "skipped" },
    ])],
  });
  let leg = (await planner.plan(query())).options[0].legs[0];
  assert.equal(leg.alightDelay, 120);
  assert.equal(leg.canceled, false, "riding through a skipped stop is possible");
  const disrupted = await planner.plan(query(2));
  assert.equal(disrupted.found, false);
  assert(disrupted.options[0].legs[0].alightCanceled);
  await setFeed([trip([
    { stopSequence: 10, departure: { delay: 120 } },
    { stopSequence: 20, relationship: "no-data" },
  ])]);
  await planner.refreshRealtime();
  leg = (await planner.plan(query())).options[0].legs[0];
  assert.equal(leg.boardDelay, 120);
  assert.equal(leg.alightDelay, 0);
});

test("repeated station visits keep separate delays and skipped flags by sequence", async (t) => {
  const { planner } = await setup(t, {
    connections: [row(1, 3, 0, 300, 10, 20), row(3, 1, 360, 600, 20, 30), row(1, 5, 660, 1200, 30, 45)],
    updates: [trip([
      { stopSequence: 10, departure: { delay: 120 } },
      { stopSequence: 30, stopId: "HKI_2", arrival: { delay: 240 }, departure: { delay: 300 }, relationship: "skipped" },
      { stopSequence: 45, arrival: { delay: 180 } },
    ])],
  });
  const result = await planner.plan(query());
  assert(result.found);
  const [leg] = result.options.find((o) => !o.canceled).legs;
  assert.equal(leg.boardDelay, 120);
  assert.equal(leg.boardCanceled, false);
  assert.equal(leg.alightDelay, 180);
  assert.equal(leg.arrivalStopSequence, 45);
});

test("generic vehicles retain trip IRIs and published labels and use the source timezone", async (t) => {
  const { planner } = await setup(t, { updates: delayUpdates() });
  const leg = (await planner.plan(query())).options[0].legs[0];
  assert.equal(leg.vehicle.id, tripIri);
  assert.equal(leg.vehicle.uri, tripIri);
  assert.equal(leg.vehicle.name, "IC 8");
  // This instant is 8 November in Helsinki, 7 November in Brussels.
  for (const id of [tripIri, "train/001", "IC 8"]) {
    const vehicle = await planner.vehicle({ id, date: new Date("2026-11-07T22:30:00Z") });
    assert.equal(vehicle.vehicle.id, tripIri);
    assert.equal(vehicle.stops.length, 3);
    assert.equal(vehicle.stops.at(-1).arrivalDelay, 450);
  }
});

test("service-date links use the source's day even across the international date line", () => {
  for (const timeZone of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "Europe/Helsinki"])
    assert.equal(serviceDateOf(serviceDayInstant(20261108, timeZone).getTime() / 1000, timeZone), 20261108);
});

test("a mixed publisher namespace does not turn every vehicle into a Belgian train", async (t) => {
  const { planner } = await setup(t, { stopRows: stopRows.map((stop, i) =>
    i === 6 ? { ...stop, iri: "http://irail.be/stations/NMBS/008892007" } : stop,
  ) });
  const [leg] = (await planner.plan(query())).options[0].legs;
  assert.equal(leg.vehicle.id, tripIri);
});

test("generic numeric ids retain leading zeros, namespaces and station hierarchy", () => {
  const ids = ["https://a.example/stops/001", "https://a.example/stops/1", "https://b.example/stops/1", "urn:platform:opaque"];
  const stations = buildStations({ ids, names: ["Zero", "One A", "One B", "Zero"], searchable: [0, 1, 2], parentIdx: [-1, -1, -1, 0] });
  assert.equal(stations.length, 3);
  assert.equal(resolveStation(stations, "001").key, ids[0]);
  assert.equal(resolveStation(stations, ids[1]).key, ids[1]);
  assert.equal(resolveStation(stations, ids[2]).key, ids[2]);
  assert.equal(resolveStation(stations, "1"), null, "an ambiguous local id is not guessed");
  assert.equal(resolveStation(stations, ids[3]).key, ids[0]);
  assert.deepEqual(resolveStation(stations, ids[0]).stopIdxs, [0, 3]);
});

test("raw identifier aliases are exact, percent decoded and never ambiguous", () => {
  const index = identifierIndex(["https://a.example/run/A%2FB", "https://b.example/run/A%2FB", "https://a.example/run/0001"]);
  assert.equal(index.resolve("A/B"), undefined);
  assert.equal(index.resolve("https://a.example/run/A%2FB"), 0);
  assert.equal(index.resolve("0001"), 2);
  assert.equal(index.resolve("1"), undefined);
});

test("the worker applies generic stop sequences and serves name-based boards", async (t) => {
  const fixture = await setup(t, { updates: delayUpdates() });
  const { client, worker } = await startWorker(fixture.directory);
  t.after(async () => { client.close(); await worker.terminate(); });
  await client.request("init", { dataUrl: "https://example.org/data/manifest.jsonld" });
  assert.deepEqual((await client.request("plan", query())).options, (await fixture.planner.plan(query())).options);
  const board = await client.liveboard({ station: "Origin", time: new Date(start * 1000) });
  assert.equal(board.entries[0].delay, 120);
});

test("buses are named by their line, trains by their number", async (t) => {
  const busRoute = [{ iri: `${base}lines/e11`, shortName: "E11", longName: "Express", routeType: 3 }];
  const busTrip = [{ iri: tripIri, routeIdx: 0, shortName: "26", headsign: "Destination" }];
  const { planner } = await setup(t, { routeRows: busRoute, tripRows: busTrip });
  const [leg] = (await planner.plan(query())).options[0].legs;
  assert.equal(leg.vehicle.name, "E11");
  assert.equal(leg.vehicle.id, tripIri);
  const train = await setup(t, {
    routeRows: [{ ...busRoute[0], routeType: 102 }], tripRows: busTrip,
  });
  assert.equal((await train.planner.plan(query())).options[0].legs[0].vehicle.name, "26");
});

test("without a sourceId, trips and stations of every loaded source can be looked up", async (t) => {
  const train = await setup(t);
  const busBase = "https://bus.example/";
  const bus = await setup(t, {
    stopRows: stopRows.map((stop) => ({ ...stop, iri: stop.iri.replace(base, busBase) })),
    tripRows: [{ iri: `${busBase}runs/1`, routeIdx: 0, shortName: null, headsign: "Destination" }],
  });
  const directories = { a: train.directory, b: bus.directory };
  const fetcher = async (url) => {
    const [, dir, ...rest] = new URL(url).pathname.split("/");
    if (rest.join("/") === "sources.json")
      return new Response(JSON.stringify({ sources: [
        { id: "train", manifest: "/a/manifest.jsonld" },
        { id: "bus", manifest: "/b/manifest.jsonld" },
      ] }));
    try {
      const response = new Response(await readFile(path.join(directories[dir], ...rest)));
      Object.defineProperty(response, "url", { value: String(url) });
      return response;
    } catch { return new Response("missing", { status: 404 }); }
  };
  const planner = createPlanner({ dataUrl: "https://example.org/all/", fetch: fetcher });
  await planner.init(undefined, { realtime: false });
  const date = new Date(start * 1000);
  const vehicle = await planner.vehicle({ id: `${busBase}runs/1`, date });
  assert.equal(vehicle.vehicle.id, `${busBase}runs/1`);
  assert.equal(vehicle.stops[0].station.id, `${busBase}places/HKI`);
  assert.equal((await planner.vehicle({ id: tripIri, date })).vehicle.id, tripIri);
  const board = await planner.liveboard({ station: `${busBase}places/HKI`, time: date });
  assert.equal(board.entries[0].vehicle.id, `${busBase}runs/1`);
  await assert.rejects(planner.vehicle({ id: "nowhere", date }), { status: 404 });
  await assert.rejects(
    planner.vehicle({ id: `${busBase}runs/1`, date, sourceId: "train" }), { status: 404 },
  );
});
