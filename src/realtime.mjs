// Real-time overlay for scheduled connection pages.
//
// The manifest may advertise GTFS Realtime feeds (`realtime`, each a
// `GtfsRealtimeFeed` with optional templates mapping GTFS ids to publisher
// IRIs). `buildRealtime` matches a decoded feed to
// the timetable's trips and stops; `applyRealtime` then rewrites a page of
// scheduled connections *as it is read*, so the planner, the liveboard and the
// vehicle calls all see the same adjusted network:
//
// - delays move a connection's departure and arrival; a connection never leaves
//   before its scheduled time, and never arrives before it leaves;
// - the delay of the last known stop carries on to the stops after it, as the
//   GTFS Realtime specification says;
// - canceled trips lose their connections (or keep them, flagged, for callers
//   that want to show them);
// - skipped stops can no longer be boarded or left, but the train still rides
//   through them;
// - delays can reorder connections, so the page is sorted again.
//
// The cached pages are never modified: the scheduled timetable stays the base
// and the overlay is applied to a copy, per feed update.

import uriTemplates from "uri-templates";
import { resourceUrl } from "./lc-timetable.mjs";
import {
  belgianStationKey,
  identifierIndex,
  localIdentifier,
  stopRoots,
} from "./transit-identifiers.mjs";

/** Bits of the `flags` column of an overlaid batch. */
export const TRIP_CANCELED = 1;
export const DEPARTURE_SKIPPED = 2;
export const ARRIVAL_SKIPPED = 4;

// Page bounds are widened by the largest delay, so a connection that slipped
// past the end of its page is still found, but never by more than a page.
const MAX_MARGIN_SECONDS = 6 * 3600;
const MARGIN_SLACK_SECONDS = 600;

const tripKey = (trip, serviceDate) => trip * 1e9 + serviceDate;

/** The `GtfsRealtimeFeed` entries and their optional identifier templates. */
export function realtimeFeeds(manifest, manifestUrl) {
  const entries = manifest.realtime
    ? Array.isArray(manifest.realtime)
      ? manifest.realtime
      : [manifest.realtime]
    : [];
  return entries
    .filter((entry) =>
      [].concat(entry?.["@type"] ?? []).includes("GtfsRealtimeFeed"),
    )
    .map((entry) => ({
      url: resourceUrl(entry, manifestUrl),
      tripTemplate: entry.tripTemplate,
      ...(entry.stopTemplate ? { stopTemplate: entry.stopTemplate } : {}),
      // How the feed writes a GTFS id, when it is not the bare id (for
      // example `gt:delijn:{trip_id}`): the id is read back out of it.
      ...(entry.tripIdTemplate ? { tripIdTemplate: entry.tripIdTemplate } : {}),
      ...(entry.stopIdTemplate ? { stopIdTemplate: entry.stopIdTemplate } : {}),
    }));
}

const tripIndexes = new WeakMap();
function tripIndexOf(source) {
  if (!tripIndexes.has(source)) {
    const iris = source.tables.trips.getChild("iri");
    tripIndexes.set(source, identifierIndex(Array.from(iris)));
  }
  return tripIndexes.get(source);
}

const stopIndexes = new WeakMap();
function stopIndexOf(source) {
  if (!stopIndexes.has(source)) {
    const iris = source.stops.iri;
    const index = identifierIndex(iris);
    index.roots = stopRoots(source.stops.parentIdx, iris.length);
    index.belgian = new Map();
    // Stations first, so a platform-level stop never shadows its station.
    for (const wantRoot of [true, false])
      source.stops.iri.forEach((iri, stopIdx) => {
        if ((source.stops.parentIdx[stopIdx] === -1) !== wantRoot) return;
        const key = belgianStationKey(iri);
        if (key !== null && !index.belgian.has(key))
          index.belgian.set(key, stopIdx);
      });
    stopIndexes.set(source, index);
  }
  return stopIndexes.get(source);
}

function resolveIdentifier(index, id, template, variable, base, idTemplate) {
  if (id === undefined) return undefined;
  if (idTemplate) {
    id = idTemplate.fromUri(id)?.[variable];
    if (id === undefined) return undefined;
  }
  return template
    ? index.exact.get(new URL(template.fill({ [variable]: id }), base).href)
    : index.resolve(id);
}

// LC currently has no platform-code column. Retain the conventional suffix
// when it is attached to a known station id; arbitrary stop ids stay opaque.
function platformSuffix(parentId, stopId) {
  return stopId?.startsWith(`${parentId}_`)
    ? stopId.slice(parentId.length + 1)
    : undefined;
}

function platformAt(stop, stopIdx, realtime) {
  if (stop?.platform !== undefined || stop?.stopId === undefined)
    return stop?.platform;
  return platformSuffix(
    realtime.rootIds?.[stopIdx],
    localIdentifier(stop.stopId),
  );
}

/**
 * Match decoded feeds (`[{ feed, decoded }]`, see `decodeTripUpdates`) to a
 * source's trips and stops. Updates for trips the timetable does not contain
 * (added trips, other releases) are counted in `unmatched` and ignored.
 */
export function buildRealtime(source, feeds) {
  const tripIndex = tripIndexOf(source);
  const stopIndex = stopIndexOf(source);
  const trips = new Map();
  const stats = {
    updates: 0,
    matched: 0,
    unmatched: 0,
    canceled: 0,
    skipping: 0,
    delayed: 0,
  };
  let timestamp = 0;
  let maxDelay = 0;
  for (const { feed, decoded } of feeds) {
    timestamp = Math.max(timestamp, decoded.timestamp ?? 0);
    const template = feed.tripTemplate ? uriTemplates(feed.tripTemplate) : null;
    const stopTemplate = feed.stopTemplate
      ? uriTemplates(feed.stopTemplate) : null;
    const tripIdTemplate = feed.tripIdTemplate
      ? uriTemplates(feed.tripIdTemplate) : null;
    const stopIdTemplate = feed.stopIdTemplate
      ? uriTemplates(feed.stopIdTemplate) : null;
    for (const update of decoded.updates) {
      stats.updates += 1;
      const canceled =
        update.relationship === "canceled" || update.relationship === "deleted";
      const tripIdx = resolveIdentifier(
        tripIndex,
        update.tripId,
        template,
        "trip_id",
        source.manifestUrl,
        tripIdTemplate,
      );
      if (
        tripIdx === undefined ||
        update.startDate === undefined ||
        (!canceled && update.relationship !== "scheduled")
      ) {
        stats.unmatched += 1;
        continue;
      }
      const stops = new Map();
      const sequences = new Map();
      const timeline = [];
      let late = false;
      maxDelay = Math.max(maxDelay, update.delay ?? 0);
      for (const stop of update.stops) {
        let stopIdx = resolveIdentifier(
          stopIndex,
          stop.stopId,
          stopTemplate,
          "stop_id",
          source.manifestUrl,
          stopIdTemplate,
        );
        const legacy = /^(\d+)(?:_(.+))?$/u.exec(stop.stopId ?? "");
        // Compatibility with old iRail manifests that name only stations,
        // while the feed names their (possibly newly assigned) platforms.
        if (stopIdx === undefined && !stopTemplate && legacy)
          stopIdx = stopIndex.belgian.get(String(Number(legacy[1])));
        const root = stopIndex.roots[stopIdx];
        const sequence = stop.stopSequence;
        if (sequence === undefined && stopIdx === undefined) continue;
        const skipped = stop.relationship === "skipped";
        const legacyPlatform = legacy &&
          stopIndex.belgian.has(String(Number(legacy[1])))
          ? legacy[2] : undefined;
        const status = {
          arrival: stop.arrival,
          departure: stop.departure,
          skipped,
          noData: stop.relationship === "no-data",
          stopId: stop.stopId,
          platform: stopIdx === undefined ? undefined : platformSuffix(
            localIdentifier(source.stops.iri[root]),
            localIdentifier(source.stops.iri[stopIdx]),
          ) ?? legacyPlatform,
        };
        // A sequence distinguishes repeated visits to the same station and
        // still matches when the real-time platform differs from the schedule.
        if (sequence !== undefined) sequences.set(sequence, status);
        else if (!stops.has(root)) stops.set(root, status);
        if (skipped) continue;
        for (const event of [stop.arrival, stop.departure]) {
          if (event?.delay === undefined) continue;
          maxDelay = Math.max(maxDelay, event.delay);
          late ||= event.delay > 0;
        }
        // A stop with both a time and a delay pins down its scheduled time,
        // which orders it among the stops the feed does not mention.
        for (const event of [stop.departure, stop.arrival])
          if (event?.time !== undefined && event.delay !== undefined) {
            timeline.push({ scheduled: event.time - event.delay, delay: event.delay });
            break;
          }
      }
      timeline.sort((a, b) => a.scheduled - b.scheduled);
      trips.set(tripKey(tripIdx, update.startDate), {
        canceled,
        stops,
        sequences,
        sequenceTimeline: [...sequences].sort((a, b) => a[0] - b[0]),
        timeline,
        tripDelay: update.delay,
        // Delays as applied to the connections, by stop: filled while pages are
        // overlaid, read back to annotate planned legs.
        resolved: new Map(),
        resolvedSequences: new Map(),
      });
      stats.matched += 1;
      if (canceled) stats.canceled += 1;
      else if (late || (update.delay ?? 0) > 0) stats.delayed += 1;
      if (!canceled && [...stops.values(), ...sequences.values()].some(
        (stop) => stop.skipped,
      ))
        stats.skipping += 1;
    }
  }
  return {
    timestamp,
    trips,
    stats,
    roots: stopIndex.roots,
    rootIds: Array.from(stopIndex.roots, (root) =>
      localIdentifier(source.stops.iri[root]),
    ),
    margin: Math.min(
      MAX_MARGIN_SECONDS,
      Math.ceil(Math.max(maxDelay, 0) / 60) * 60 + MARGIN_SLACK_SECONDS,
    ),
  };
}

// The delay an event announces for a connection scheduled at `scheduled`.
const eventDelay = (event, scheduled) =>
  event === undefined
    ? undefined
    : event.time !== undefined
      ? event.time - scheduled
      : event.delay;

function carriedDelay(trip, scheduled, sequence) {
  if (sequence !== undefined && trip.sequenceTimeline?.length) {
    for (let i = trip.sequenceTimeline.length - 1; i >= 0; i -= 1) {
      const [at, stop] = trip.sequenceTimeline[i];
      if (at > sequence || stop.skipped) continue;
      if (stop.noData) return 0;
      const delay = stop.departure?.delay ?? stop.arrival?.delay;
      if (delay !== undefined) return delay;
    }
  }
  const { timeline } = trip;
  if (!timeline.length) return trip.tripDelay ?? 0;
  for (let i = timeline.length - 1; i >= 0; i -= 1)
    if (timeline[i].scheduled <= scheduled) return timeline[i].delay;
  return 0; // before the first update: that part of the trip is already over
}

function stopAt(trip, stopIdx, sequence, roots) {
  return (
    trip.sequences?.get(sequence) ??
    trip.stops.get(stopIdx) ?? trip.stops.get(roots?.[stopIdx])
  );
}

function delayAt(trip, stop, kind, scheduled, sequence) {
  if (stop?.noData) return 0;
  let delay;
  if (stop && !stop.skipped) {
    const own = kind === "dep" ? stop.departure : stop.arrival;
    const other = kind === "dep" ? stop.arrival : stop.departure;
    // A stop with only one of the two events applies it to both.
    delay = eventDelay(own, scheduled) ?? other?.delay;
  }
  return delay ?? carriedDelay(trip, scheduled, sequence);
}

const SKIPPED_COLUMNS = new Set(["epoch", "length", "source"]);

function gather(columns, order) {
  const result = {};
  for (const [name, column] of Object.entries(columns)) {
    if (SKIPPED_COLUMNS.has(name) || column === undefined) continue;
    if (ArrayBuffer.isView(column)) {
      const copy = new column.constructor(order.length);
      for (let i = 0; i < order.length; i += 1) copy[i] = column[order[i]];
      result[name] = copy;
    } else result[name] = order.map((row) => column[row]);
  }
  return result;
}

/**
 * One page batch with the overlay applied. A batch the feed does not touch is
 * returned as it is. Otherwise a new batch is returned with `dep` and `arr`
 * moved by the delays, plus the columns `depDelay` and `arrDelay` (seconds
 * against the schedule), `flags` (`TRIP_CANCELED`, `DEPARTURE_SKIPPED`,
 * `ARRIVAL_SKIPPED`) and `depPlatform` and `arrPlatform` (strings or undefined).
 * Canceled connections are removed unless `keepCanceled`.
 */
export function applyRealtime(batch, realtime, { keepCanceled = false } = {}) {
  if (!batch.serviceDate) return batch;
  const affected = [];
  for (let row = 0; row < batch.length; row += 1) {
    const trip = realtime.trips.get(
      tripKey(batch.trip[row], batch.serviceDate[row]),
    );
    if (trip) affected.push(row, trip);
  }
  if (!affected.length) return batch;

  const { length, epoch } = batch;
  const dep = Uint32Array.from(batch.dep);
  const arr = Uint32Array.from(batch.arr);
  const pickup = batch.pickup ? Uint8Array.from(batch.pickup) : new Uint8Array(length);
  const dropOff = batch.dropOff ? Uint8Array.from(batch.dropOff) : new Uint8Array(length);
  const depDelay = new Int32Array(length);
  const arrDelay = new Int32Array(length);
  const flags = new Uint8Array(length);
  const depPlatform = new Array(length);
  const arrPlatform = new Array(length);
  const removed = new Uint8Array(length);

  for (let i = 0; i < affected.length; i += 2) {
    const row = affected[i];
    const trip = affected[i + 1];
    if (trip.canceled) {
      flags[row] = TRIP_CANCELED;
      if (!keepCanceled) removed[row] = 1;
      continue;
    }
    const from = batch.dS[row];
    const to = batch.aS[row];
    const fromSequence = batch.stopSequence?.[row];
    const toSequence = batch.arrivalStopSequence?.[row];
    const first = stopAt(trip, from, fromSequence, realtime.roots);
    const last = stopAt(trip, to, toSequence, realtime.roots);
    const firstPlatform = platformAt(first, from, realtime);
    const lastPlatform = platformAt(last, to, realtime);
    const departure = Math.max(
      0,
      delayAt(trip, first, "dep", epoch + batch.dep[row], fromSequence),
    );
    dep[row] = batch.dep[row] + departure;
    const arrival = delayAt(trip, last, "arr", epoch + batch.arr[row], toSequence);
    arr[row] = Math.max(dep[row], batch.arr[row] + arrival);
    depDelay[row] = dep[row] - batch.dep[row];
    arrDelay[row] = arr[row] - batch.arr[row];
    trip.resolved.set(from * 2, depDelay[row]);
    trip.resolved.set(to * 2 + 1, arrDelay[row]);
    for (const [sequence, kind, delay, stop, platform] of [
      [fromSequence, 0, depDelay[row], first, firstPlatform],
      [toSequence, 1, arrDelay[row], last, lastPlatform],
    ])
      if (sequence !== undefined)
        trip.resolvedSequences?.set(sequence * 2 + kind, {
          delay,
          platform: platform ?? null,
          canceled: Boolean(stop?.skipped),
        });
    // Skipped stops are closed to passengers, unless the caller keeps
    // disrupted service in view: then the flags say it and nothing is closed.
    if (first?.skipped) {
      flags[row] |= DEPARTURE_SKIPPED;
      if (!keepCanceled) pickup[row] = 1;
    }
    if (last?.skipped) {
      flags[row] |= ARRIVAL_SKIPPED;
      if (!keepCanceled) dropOff[row] = 1;
    }
    depPlatform[row] = firstPlatform;
    arrPlatform[row] = lastPlatform;
  }

  const rows = [];
  for (let row = 0; row < length; row += 1) if (!removed[row]) rows.push(row);
  if (!rows.length) return { ...batch, length: 0 };
  // Delays reorder departures; the scans binary-search and merge on `dep`.
  rows.sort((a, b) => dep[a] - dep[b] || a - b);
  const columns = gather(
    {
      ...batch,
      dep,
      arr,
      pickup,
      dropOff,
      depDelay,
      arrDelay,
      flags,
      depPlatform,
      arrPlatform,
    },
    rows,
  );
  return { ...columns, epoch, length: rows.length };
}

/** `applyRealtime` for every batch of a page; empty batches are dropped. */
export function applyRealtimeToBatches(batches, realtime, options) {
  const result = batches
    .map((batch) => applyRealtime(batch, realtime, options))
    .filter((batch) => batch.length > 0);
  result.page = batches.page;
  return result;
}

/**
 * What the overlay did to one stop of one trip, for annotating planned legs:
 * `{ delay, platform, canceled }`, or null when the feed does not mention the
 * trip. `kind` is `"dep"` or `"arr"`. Only meaningful for stops of connections
 * already read through `applyRealtime`.
 */
export function stopStatus(realtime, trip, serviceDate, stopIdx, kind, sequence) {
  const entry = realtime?.trips.get(tripKey(trip, serviceDate));
  if (!entry) return null;
  const resolved = entry.resolvedSequences?.get(
    sequence * 2 + (kind === "arr" ? 1 : 0),
  );
  if (resolved) return { ...resolved, canceled: entry.canceled || resolved.canceled };
  const stop = stopAt(entry, stopIdx, sequence, realtime.roots);
  return {
    delay: entry.resolved.get(stopIdx * 2 + (kind === "arr" ? 1 : 0)) ?? 0,
    platform: stop?.platform ?? null,
    canceled: entry.canceled || Boolean(stop?.skipped),
  };
}
