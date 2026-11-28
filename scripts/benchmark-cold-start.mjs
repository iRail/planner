// Replay captured HTTP resources through a shared, throttled link while the
// actual planner runs. Every trial gets a new planner and empty resource cache.
// Run: node scripts/benchmark-cold-start.mjs config.json results.json
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createPlanner } from "../src/index.mjs";
import { decodeTripUpdates } from "../src/gtfs-rt.mjs";
import { createTransport, loadSnapshot } from "./benchmark-transport.mjs";

const args = process.argv.slice(2);
const capturing = args[0] === "--capture";
const [configFile, outputFile] = capturing ? args.slice(1) : args;
if (!configFile || (!capturing && !outputFile)) {
  console.error("Usage: node scripts/benchmark-cold-start.mjs [--capture] config.json [results.json]");
  process.exit(1);
}
const config = JSON.parse(await readFile(configFile, "utf8"));
assert(config.datasets?.length > 0, "Configure at least one dataset");
assert(config.profiles?.length > 0, "Configure at least one network profile");
assert(Number.isSafeInteger(config.runs ?? 1) && (config.runs ?? 1) > 0,
  "runs must be a positive integer");
assert(Number.isSafeInteger(config.concurrency ?? 1) && (config.concurrency ?? 1) > 0,
  "concurrency must be a positive integer");

function endpoint(source, wanted) {
  const matches = source.stopFamily.searchable.filter((i) =>
    source.stops.id[i] === wanted || source.stops.name[i] === wanted,
  );
  assert.equal(matches.length, 1, `Endpoint must identify one station: ${wanted}`);
  return { sourceId: source.id, stopIdx: matches[0] };
}

async function capture(dataset) {
  await mkdir(dataset.snapshot, { recursive: true });
  const pending = new Map();
  const index = {};
  const fetcher = async (url, init) => {
    url = String(url);
    if (!pending.has(url)) {
      const file = `${pending.size}-${path.basename(new URL(url).pathname)}`;
      pending.set(url, (async () => {
        const response = await fetch(url, { ...init, method: "GET" });
        const bytes = new Uint8Array(await response.arrayBuffer());
        const entry = {
          file, status: response.status, url: response.url,
          headers: Object.fromEntries(response.headers), size: bytes.length,
        };
        index[url] = entry;
        await writeFile(path.join(dataset.snapshot, file), bytes);
        console.log(`Captured ${response.status}: ${bytes.length} decoded bytes, ${url}`);
        return { entry, bytes };
      })());
    }
    const { entry, bytes } = await pending.get(url);
    const response = new Response(init?.method === "HEAD" ? null : bytes, entry);
    Object.defineProperty(response, "url", { value: entry.url });
    return response;
  };
  try {
    const planner = createPlanner({ dataUrl: dataset.dataUrl, fetch: fetcher });
    const sources = await planner.init();
    assert.equal(sources.length, 1, "Use a direct single-source manifest URL");
    const [source] = sources;
    const statuses = await planner.refreshRealtime();
    const timestamp = Math.max(...statuses.map((s) => s.timestamp));
    assert(Number.isFinite(timestamp), "The source must have a working GTFS-RT feed");
    const query = {
      origin: endpoint(source, dataset.from), destination: endpoint(source, dataset.to),
      departureAfter: dataset.departureAfter ?? timestamp,
      maxWalkMeters: 0, windowMode: "adaptive", language: "en",
    };
    assert((await planner.plan(query)).found, `${dataset.name}: no route in the capture`);
    // Capture the union of resources needed by the two strategies.
    await planner.init(dataset.dataUrl, { realtime: false });
    assert((await planner.plan(query)).found, `${dataset.name}: no scheduled route`);
  } finally {
    await writeFile(path.join(dataset.snapshot, "index.json"), JSON.stringify(index, null, 2));
  }
}

if (capturing) {
  for (const dataset of config.datasets) await capture(dataset);
  process.exit(0);
}
const datasets = [];
for (const dataset of config.datasets) {
  const resources = await loadSnapshot(dataset.snapshot);
  const manifestResource = resources.get(dataset.dataUrl);
  const manifest = JSON.parse(manifestResource.bytes.toString());
  const memory = createTransport(resources, { downlinkKbps: null, latencyMs: 0 });
  const planner = createPlanner({ dataUrl: dataset.dataUrl, fetch: memory.fetch });
  const [source] = await planner.init(dataset.dataUrl, { realtime: false });
  const feeds = [].concat(manifest.realtime ?? []);
  const feedUrls = feeds.filter((f) => [].concat(f["@type"]).includes("GtfsRealtimeFeed"))
    .map((f) => new URL(f["@id"], manifestResource.url || dataset.dataUrl).href);
  const timestamp = Math.max(...feedUrls.map((url) =>
    decodeTripUpdates(resources.get(url).bytes).timestamp,
  ));
  const query = {
    origin: endpoint(source, dataset.from), destination: endpoint(source, dataset.to),
    departureAfter: dataset.departureAfter ?? timestamp,
    maxWalkMeters: 0, windowMode: "adaptive", language: "en",
  };
  datasets.push({ ...dataset, resources, query, feedUrls, releaseId: manifest.releaseId });
}

function totals(trace) {
  return {
    requests: trace.length,
    wireBytes: trace.reduce((n, r) => n + r.wireBytes + 1024, 0),
    decodedBytes: trace.reduce((n, r) => n + r.decodedBytes, 0),
    connectionPages: trace.filter((r) => r.method === "GET" && r.url.includes("/connections/")).length,
  };
}

async function trial(dataset, profile, strategy, repetition) {
  const transport = createTransport(dataset.resources, profile);
  const planner = createPlanner({ dataUrl: dataset.dataUrl, fetch: transport.fetch });
  const start = performance.now();
  await planner.init(dataset.dataUrl, { realtime: strategy === "realtime-first" });
  const initializationMs = performance.now() - start;
  if (strategy === "realtime-first") {
    // The main playground performs this second check before enabling search.
    transport.phase("startup-status");
    await planner.refreshRealtime();
  } else {
    await planner.getRealtimeStatus();
  }
  const readyMs = performance.now() - start;
  transport.phase("first-plan");
  const first = await planner.plan(dataset.query);
  assert(first.found, `${dataset.name}: first route must be found`);
  const firstResultMs = performance.now() - start;
  const firstTotals = totals(transport.trace);
  let final = first;
  let realtimeMs = 0;
  let replanMs = 0;
  let duringRefreshMs;
  if (strategy === "schedule-first") {
    transport.phase("realtime");
    const rtStart = performance.now();
    const refresh = planner.refreshRealtime({ background: true });
    const probeStart = performance.now();
    const duringRefresh = await planner.plan(dataset.query);
    duringRefreshMs = performance.now() - probeStart;
    assert.deepEqual(duringRefresh.options, first.options,
      "A queued search uses its original snapshot while the feed is downloading");
    await refresh;
    realtimeMs = performance.now() - rtStart;
    transport.phase("replan");
    const replanStart = performance.now();
    final = await planner.plan(dataset.query);
    replanMs = performance.now() - replanStart;
    assert(final.found, `${dataset.name}: real-time route must be found`);
  }
  const finalResultMs = performance.now() - start;
  const finalTotals = totals(transport.trace);
  transport.phase("warm-plan");
  const warmStart = performance.now();
  const warm = await planner.plan(dataset.query);
  const warmPlanMs = performance.now() - warmStart;
  assert.deepEqual(warm.options, final.options);
  const record = {
    dataset: dataset.name, profile: profile.name, strategy, repetition,
    initializationMs, readyMs, firstResultMs, finalResultMs,
    firstPlanMs: firstResultMs - readyMs, realtimeMs, replanMs, warmPlanMs, duringRefreshMs,
    firstResultKind: strategy === "schedule-first" ? "scheduled" : "realtime",
    changedAfterRealtime: JSON.stringify(first.options) !== JSON.stringify(final.options),
    first: firstTotals, final: finalTotals,
    warmRequests: transport.trace.filter((r) => r.phase === "warm-plan").length,
    trace: transport.trace,
  };
  console.log(JSON.stringify({ ...record, trace: undefined }));
  return { record, options: final.options };
}

// Independent emulated links per case; this is concurrency between benchmark
// cases, not extra bandwidth allocated within one planner's connection.
const jobs = [];
for (const profile of config.profiles)
  for (const dataset of datasets)
    for (let repetition = 1; repetition <= (config.runs ?? 1); repetition++)
      jobs.push({ dataset, profile, repetition });
const cases = [];
let writes = Promise.resolve();
function save() {
  const contents = JSON.stringify(report(), null, 2);
  writes = writes.then(() => writeFile(outputFile, contents));
  return writes;
}
async function worker() {
  while (jobs.length) {
    const { dataset, profile, repetition } = jobs.shift();
    const strategies = repetition % 2
      ? ["realtime-first", "schedule-first"] : ["schedule-first", "realtime-first"];
    const results = new Map();
    for (const strategy of strategies)
      results.set(strategy, await trial(dataset, profile, strategy, repetition));
    const current = results.get("realtime-first");
    const progressive = results.get("schedule-first");
    assert.deepEqual(progressive.options, current.options,
      `${dataset.name}: replan must agree with the original real-time-first result`);
    cases.push(current.record, progressive.record);
    await save();
  }
}
function report() {
  return {
    generatedAt: new Date().toISOString(),
    methodology: {
      engine: `Node ${process.version}; real planner and Arrow/protobuf decoding`,
      cache: "New planner and empty HTTP replay cache per case; same-instance repeat measures the warm planner cache",
      network: "One fixed latency per request; fair shared downlink; 1 KiB headers per request",
      compression: "Captured encoded Content-Length when present; locally recompressed estimate otherwise",
      excludes: "Browser/JS startup, rendering, DNS/TLS handshakes, network variability and slow-device CPU",
      current: "Legacy startup: init with real-time, status check, then plan",
      progressive: "init without real-time, plan schedule, background refresh alongside another search, then replan using cached pages",
      correctness: "Final options must match between strategies, and warm repeats must match too",
    },
    profiles: config.profiles,
    datasets: datasets.map(({ name, dataUrl, query, releaseId, resources, feedUrls }) => ({
      name, dataUrl, query, releaseId,
      realtimeResources: feedUrls.map((url) => ({
        url, wireBytes: resources.get(url).wireBytes,
        decodedBytes: resources.get(url).bytes.length, estimated: resources.get(url).estimated,
      })),
    })),
    cases,
  };
}
await Promise.all(Array.from({ length: config.concurrency ?? 1 }, worker));
await save();
console.log(`Completed ${cases.length} cold-cache cases; results: ${outputFile}`);
