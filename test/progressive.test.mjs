import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { createPlanner } from "../src/index.mjs";
import { timetable, start } from "./helpers/timetable.mjs";
import { encodeFeed } from "./helpers/gtfs-rt.mjs";
import { startWorker } from "./helpers/worker.mjs";
import { awaitingFeed, needsRealtime, summarizeFeeds } from "../playground/realtime.mjs";

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const flush = () => new Promise((resolve) => setImmediate(resolve));
async function responsive(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Search was blocked by a real-time download")), 2000);
    })]);
  } finally { clearTimeout(timer); }
}
const query = {
  origin: { sourceId: "default", stopIdx: 0 },
  destination: { sourceId: "default", stopIdx: 1 },
  departureAfter: start, maxWalkMeters: 0, windowMode: "full",
};
const lateTrip = (delay) => ({
  tripId: "0", startDate: 20261108,
  stops: [1, 2, 3].map((stopSequence) => ({
    stopSequence, arrival: { delay }, departure: { delay },
  })),
});
async function setup(t) {
  const fixture = await timetable({
    connections: [
      { departureStopIdx: 0, arrivalStopIdx: 1, departureTimeOffset: 0, arrivalTimeOffset: 600, tripIdx: 0, stopSequence: 1, arrivalStopSequence: 2 },
      { departureStopIdx: 1, arrivalStopIdx: 2, departureTimeOffset: 660, arrivalTimeOffset: 1200, tripIdx: 0, stopSequence: 2, arrivalStopSequence: 3 },
      { departureStopIdx: 0, arrivalStopIdx: 2, departureTimeOffset: 300, arrivalTimeOffset: 1300, tripIdx: 1, stopSequence: 1, arrivalStopSequence: 2 },
    ],
    manifest: { realtime: [{
      "@id": "trip-updates.pb", "@type": "GtfsRealtimeFeed",
      tripTemplate: "https://example.org/trips/{trip_id}",
    }] },
  });
  const gates = new Map();
  const asked = [];
  const block = (suffix) => {
    const started = deferred();
    const hold = deferred();
    gates.set(suffix, { started, hold });
    return { started: started.promise, release: hold.resolve };
  };
  t.after(async () => {
    for (const gate of gates.values()) gate.hold.resolve();
    await rm(fixture.directory, { recursive: true, force: true });
  });
  const fetcher = async (url, init) => {
    asked.push({ url: String(url), method: init?.method ?? "GET" });
    for (const [suffix, gate] of gates)
      if (String(url).endsWith(suffix)) {
        gate.started.resolve();
        await gate.hold.promise;
      }
    try {
      const response = new Response(await readFile(path.join(
        fixture.directory, new URL(url).pathname.slice("/data/".length),
      )));
      Object.defineProperty(response, "url", { value: String(url) });
      return response;
    } catch { return new Response("missing", { status: 404 }); }
  };
  const feedFile = path.join(fixture.directory, "trip-updates.pb");
  let timestamp = start;
  const setFeed = (trips) => writeFile(feedFile, encodeFeed({ timestamp: ++timestamp, trips }));
  await setFeed([lateTrip(300)]);
  const planner = createPlanner({ dataUrl: "https://example.org/data/", fetch: fetcher });
  await planner.init(undefined, { realtime: false });
  return { ...fixture, planner, asked, block, setFeed, feedFile };
}
const delayOf = (result) => result.options[0].legs[0].boardDelay;

test("the playground keeps scheduled results provisional until their own snapshots are refreshed", () => {
  const scheduled = [{ sourceId: "a", supported: true, loaded: false, changed: false }];
  const current = [{ sourceId: "a", supported: true, timestamp: start, changed: false }];
  assert(needsRealtime(scheduled, current), "a restarted watcher may report changed:false");
  const loaded = [{ ...scheduled[0], loaded: true, timestamp: start }];
  assert.equal(needsRealtime(loaded, current), false);
  assert(needsRealtime(loaded, [{ ...current[0], timestamp: start + 30 }]));
  assert.equal(summarizeFeeds(scheduled).timestamp, undefined);
  assert.equal(summarizeFeeds(scheduled).loaded, false);
  assert.equal(summarizeFeeds(current).loaded, true);
  assert.equal(summarizeFeeds([...current, { ...scheduled[0], sourceId: "b" }]).loaded, false);
});

test("the playground does not wait for a feed that could not be read", () => {
  const current = { sourceId: "a", supported: true, loaded: true, timestamp: start, changed: false };
  const failed = { sourceId: "b", supported: true, loaded: false, changed: false, error: "Failed to fetch" };
  assert.equal(awaitingFeed(failed), false);
  assert.equal(awaitingFeed({ ...failed, error: undefined }), true);
  assert.equal(summarizeFeeds([current, failed]).loaded, true);
  assert.equal(summarizeFeeds([failed]).supported, false);
  // A feed that loaded before and fails now still counts: its data is in use.
  assert.equal(summarizeFeeds([{ ...current, error: "Failed to fetch" }]).loaded, true);
});

test("schedule-first status and plans do not request the real-time feed", async (t) => {
  const { planner, asked } = await setup(t);
  const before = asked.length;
  assert.deepEqual(await planner.getRealtimeStatus(), [{
    sourceId: "default", supported: true, loaded: false, changed: false,
  }]);
  assert.equal(asked.length, before, "status is a local read");
  assert.equal(delayOf(await planner.plan(query)), 0);
  assert.equal(asked.filter((r) => r.url.endsWith("trip-updates.pb")).length, 0);
});

test("malformed real-time configuration still falls back to a working schedule", async (t) => {
  const fixture = await setup(t);
  delete fixture.manifest.realtime[0]["@id"];
  await writeFile(path.join(fixture.directory, "manifest.jsonld"), JSON.stringify(fixture.manifest));
  await fixture.planner.init();
  assert.equal(delayOf(await fixture.planner.plan(query)), 0);
  assert.equal((await fixture.planner.getRealtimeStatus())[0].loaded, false);
  await assert.rejects(fixture.planner.refreshRealtime({ background: true }), /Missing timetable resource/u);
});

test("sources without a feed are complete scheduled results, without background HTTP", async (t) => {
  const fixture = await setup(t);
  delete fixture.manifest.realtime;
  await writeFile(path.join(fixture.directory, "manifest.jsonld"), JSON.stringify(fixture.manifest));
  await fixture.planner.init(undefined, { realtime: false });
  const before = fixture.asked.length;
  assert.deepEqual(await fixture.planner.refreshRealtime({ background: true }), [{
    sourceId: "default", supported: false, changed: false,
  }]);
  assert.equal(fixture.asked.length, before);
  const result = await fixture.planner.plan(query);
  assert.equal(result.realtime[0].supported, false);
  assert.equal(delayOf(result), 0);
});

test("a stalled background refresh permits queries and later replans from cached pages", async (t) => {
  const { planner, asked, block } = await setup(t);
  const first = await planner.plan(query);
  assert.equal(first.realtime[0].loaded, false);
  const gate = block("trip-updates.pb");
  const refresh = planner.refreshRealtime({ background: true });
  await responsive(gate.started);
  assert.equal(delayOf(await responsive(planner.plan(query))), 0);
  assert.equal((await responsive(planner.getRealtimeStatus()))[0].loaded, false);
  assert.equal((await responsive(planner.stations())).length, 4);
  const pages = asked.filter((r) => r.url.includes("/pages/")).length;
  gate.release();
  assert.equal((await refresh)[0].changed, true);
  assert.equal((await planner.getRealtimeStatus())[0].loaded, true);
  const updated = await planner.plan(query);
  assert.equal(delayOf(updated), 300);
  assert.equal(updated.realtime[0].loaded, true);
  assert.equal(first.realtime[0].loaded, false, "result metadata is also a snapshot");
  assert.equal(asked.filter((r) => r.url.includes("/pages/")).length, pages);
  assert.equal(delayOf(first), 0, "the first result and scheduled cache remain unchanged");
});

test("a feed arriving during a page download is installed only after the whole search", async (t) => {
  const { planner, block } = await setup(t);
  const feed = block("trip-updates.pb");
  const refresh = planner.refreshRealtime({ background: true });
  let applied = false;
  refresh.then(() => { applied = true; });
  await responsive(feed.started);
  const page = block("pages/arbitrary-0.arrow");
  const search = planner.plan(query);
  await responsive(page.started);
  feed.release();
  await flush(); await flush();
  assert.equal(applied, false, "the commit waits for the active search");
  page.release();
  assert.equal(delayOf(await search), 0, "one search must not mix real-time snapshots");
  await refresh;
  assert.equal(delayOf(await planner.plan(query)), 300);
});

test("overlapping background refreshes share the download and apply once", async (t) => {
  const { planner, asked, block } = await setup(t);
  const feed = block("trip-updates.pb");
  const first = planner.refreshRealtime({ background: true });
  const second = planner.refreshRealtime({ background: true });
  await responsive(feed.started);
  await flush();
  assert.equal(asked.filter((r) => r.url.endsWith("trip-updates.pb")).length, 1);
  feed.release();
  const statuses = await Promise.all([first, second]);
  assert.deepEqual(statuses.map((s) => s[0].changed), [true, false]);
});

test("a failed background download keeps the last overlay and the queue usable", async (t) => {
  const { planner, feedFile, setFeed } = await setup(t);
  await planner.refreshRealtime();
  await unlink(feedFile);
  await assert.rejects(planner.refreshRealtime({ background: true }), /HTTP 404/u);
  assert.equal(delayOf(await planner.plan(query)), 300);
  await setFeed([lateTrip(600)]);
  await planner.refreshRealtime({ background: true });
  assert.equal(delayOf(await planner.plan(query)), 600);
});

test("reinitializing discards an older in-flight snapshot and its HTTP validators", async (t) => {
  const { planner, asked, block } = await setup(t);
  const feed = block("trip-updates.pb");
  const refresh = planner.refreshRealtime({ background: true });
  const rejected = assert.rejects(refresh, /Timetable changed/u);
  await responsive(feed.started);
  await responsive(planner.init(undefined, { realtime: false }));
  feed.release();
  await rejected;
  assert.equal((await planner.getRealtimeStatus())[0].loaded, false);
  await planner.refreshRealtime({ background: true });
  assert.equal(delayOf(await planner.plan(query)), 300);
  assert.deepEqual(asked.filter((r) => r.url.endsWith("trip-updates.pb")).map((r) => r.method), ["GET", "GET"]);
});

test("default initialization and default refresh retain their serialized behavior", async (t) => {
  const { planner, block } = await setup(t);
  const gate = block("trip-updates.pb");
  const init = planner.init();
  await responsive(gate.started);
  let completed = false;
  const search = planner.plan(query).then((r) => { completed = true; return r; });
  await flush();
  assert.equal(completed, false, "legacy init still waits for real-time data");
  gate.release();
  await init;
  assert.equal(delayOf(await search), 300);
  const nextGate = block("trip-updates.pb");
  const refresh = planner.refreshRealtime();
  await responsive(nextGate.started);
  completed = false;
  const nextSearch = planner.plan(query).then((r) => { completed = true; return r; });
  await flush();
  assert.equal(completed, false, "legacy refresh still queues before the next search");
  nextGate.release();
  await refresh; await nextSearch;
});

test("background watcher updates arrive after the first scheduled result", async (t) => {
  const { planner, block } = await setup(t);
  const feed = block("trip-updates.pb");
  const watcher = planner.watchRealtime({ background: true, intervalMs: 1000 });
  t.after(() => watcher.stop());
  const update = new Promise((resolve) => watcher.addEventListener("update", resolve, { once: true }));
  await responsive(feed.started);
  assert.equal(delayOf(await responsive(planner.plan(query))), 0);
  feed.release();
  await update;
  assert.equal(delayOf(await planner.plan(query)), 300);
});

test("replanning discovers a delayed train that was already gone in the schedule", async (t) => {
  const { planner } = await setup(t);
  for (const windowMode of ["adaptive", "full"]) {
    await planner.init(undefined, { realtime: false });
    const afterDeparture = { ...query, windowMode, departureAfter: start + 120 };
    const first = await planner.plan(afterDeparture);
    assert.equal(first.found, false);
    await planner.refreshRealtime({ background: true });
    const updated = await planner.plan(afterDeparture);
    assert(updated.found, JSON.stringify(updated));
    assert.equal(updated.options[0].departure, start + 300);
  }
});

test("replanning replaces a canceled scheduled journey and rebuilds alternatives", async (t) => {
  const { planner, setFeed } = await setup(t);
  const first = await planner.plan(query);
  assert(first.found);
  await setFeed([{ tripId: "0", startDate: 20261108, relationship: "canceled" }]);
  await planner.refreshRealtime({ background: true });
  const canceled = await planner.plan(query);
  assert.equal(canceled.found, false);
  assert(canceled.options[0].canceled);
  assert.equal(first.options[0].canceled, false);
  const alternatives = await planner.plan({ ...query, destination: { sourceId: "default", stopIdx: 2 } });
  assert(alternatives.found);
  assert(alternatives.options.some((o) => !o.canceled && o.legs[0].trip === 1));
});

test("browser worker keeps planning while a background feed is stalled", async (t) => {
  const fixture = await setup(t);
  const worker = await startWorker(fixture.directory, { blockedPaths: ["trip-updates.pb"] });
  t.after(() => worker.worker.terminate());
  await worker.client.request("init", { dataUrl: "https://example.org/data/", realtime: false });
  const refresh = worker.client.refreshRealtime({ background: true });
  await responsive(worker.blocked("trip-updates.pb"));
  assert.equal(delayOf(await responsive(worker.client.request("plan", query))), 0);
  assert.equal((await worker.client.getRealtimeStatus())[0].loaded, false);
  worker.release("trip-updates.pb");
  await refresh;
  assert.equal(delayOf(await worker.client.request("plan", query)), 300);
});

test("the worker also installs an arriving feed between searches rather than mid-search", async (t) => {
  const fixture = await setup(t);
  const worker = await startWorker(fixture.directory, {
    blockedPaths: ["trip-updates.pb", "pages/arbitrary-0.arrow"],
  });
  t.after(() => worker.worker.terminate());
  await worker.client.request("init", { dataUrl: "https://example.org/data/", realtime: false });
  const refresh = worker.client.refreshRealtime({ background: true });
  await responsive(worker.blocked("trip-updates.pb"));
  const search = worker.client.request("plan", query);
  await responsive(worker.blocked("pages/arbitrary-0.arrow"));
  worker.release("trip-updates.pb");
  await flush(); await flush();
  worker.release("pages/arbitrary-0.arrow");
  const first = await search;
  assert.equal(delayOf(first), 0);
  assert.equal(first.realtime[0].loaded, false);
  await refresh;
  assert.equal(delayOf(await worker.client.request("plan", query)), 300);
});
