export type StopRef = { sourceId: string; stopIdx: number };
export type Point = { lon: number; lat: number };
export type Endpoint = StopRef | Point;
export interface Source {
  id: string;
  name: string;
  color: string;
  manifest: {
    counts: {
      stops: number;
      trips: number;
      routes: number;
      transfers?: number;
    };
    schemaVersion: "2-alpha";
    releaseId: string;
    timeZone: string;
    coverageStart?: string;
    coverageEnd?: string;
  };
  stops: {
    id: string[];
    name: (string | null)[];
    lat: Float64Array;
    lon: Float64Array;
    /** Parent stop indices; -1 denotes a root station. */
    parentIdx: Int32Array;
  };
  stopFamily: { searchable: number[] };
}
export interface PlannerOptions {
  dataUrl?: string;
  cacheBytes?: number;
  fetch?: typeof globalThis.fetch;
}
export interface JourneyQuery {
  origin: Endpoint;
  destination: Endpoint;
  /**
   * UTC epoch seconds: journeys leave at or after this. Give this or
   * `arrivalBefore`, not both.
   */
  departureAfter?: number;
  /**
   * UTC epoch seconds: journeys arrive at or before this, the ones closest to
   * it. Scanned backward from the deadline (no window heuristic; `windowMode`
   * is ignored), three hours back first, up to two days if nothing fits. The
   * result has up to six journeys, the last leaving latest.
   */
  arrivalBefore?: number;
  maxWalkMeters?: number;
  sourceIds?: string[];
  windowMode?: "adaptive" | "full";
  /**
   * `nl`, `fr`, `en` or `de`: show each leg's `headsign` in this language, from
   * the CDN's headsign translations, and add `headsigns` with all of them.
   * Without it, headsigns are as the timetable published them.
   */
  language?: Language;
  /**
   * Keep searching later departures, for up to two days, until this many
   * alternatives are found. A single search returns fewer when its window is
   * short. The result then holds exactly this many, or all that exist.
   * Canceled journeys (see `includeCanceled`) do not count.
   */
  minOptions?: number;
  /**
   * Also return journeys that cannot be traveled because a train is canceled
   * (or skips a stop they need), each flagged `canceled: true`. Default true;
   * pass false to get only journeys that can be traveled.
   */
  includeCanceled?: boolean;
}
export interface IsochroneQuery {
  origin: Point;
  departureAfter: number;
  maxWalkMeters?: number;
  maxDurationSeconds: number;
  sourceIds?: string[];
}
export interface Progress {
  phase?: string;
  completed?: number;
  total?: number;
  edges?: {
    from: [number, number];
    to: [number, number];
    kind: "walk" | "ride";
  }[];
  [key: string]: unknown;
}
export type OnProgress = (progress: Progress) => void;
export interface RideLeg {
  kind: "ride";
  sourceId: string;
  trip: number;
  serviceDate: number;
  stopSequence: number;
  lastStopSequence: number;
  /** Sequence of the alighting stop, including non-consecutive GTFS sequences. */
  arrivalStopSequence: number;
  boardStop: number;
  alightStop: number;
  /** UTC epoch seconds, including any real-time delay. */
  boardTime: number;
  alightTime: number;
  /** Seconds the train is late at boarding / alighting; 0 without a real-time feed. */
  boardDelay: number;
  alightDelay: number;
  /** Platform from the real-time feed, `null` when it does not name one. */
  boardPlatform: string | null;
  alightPlatform: string | null;
  /** The train is canceled, or skips the board or alight stop. */
  canceled: boolean;
  /** The board / alight stop in particular is canceled or skipped. */
  boardCanceled: boolean;
  alightCanceled: boolean;
  routeName: string;
  routeType: number;
  /** The destination the train shows, in the query's `language` when given. */
  headsign: string;
  /** With a `language` in the query: the headsign in every language, `{ fr, nl, de, en }` (`fr` is the published text; a language without a translation is missing). */
  headsigns?: Partial<Record<Language, string>>;
  /** The train, like in the iRail API: `{ id: "BE.NMBS.IC502", name: "IC 502", … }`. Pass its `id` and the leg's `serviceDate` to `vehicle()`. */
  vehicle: Vehicle;
  tripIri: string;
  routeIri: string;
  connectionIri: string;
  boardStopIri: string;
  alightStopIri: string;
}
export interface WalkLeg {
  kind: "walk";
  from: Endpoint;
  to: Endpoint;
  boardTime: number;
  alightTime: number;
  distanceMeters: number;
}
export interface Journey {
  /** UTC epoch seconds, including real-time delays of the trains taken. */
  departure: number;
  arrival: number;
  /**
   * Changes of train. Staying seated while a train splits or joins (two ride
   * legs, one ride) is not a transfer, so this can be less than `legs.length - 1`.
   */
  transfers: number;
  /**
   * True when a train of this journey is canceled (or skips a stop it needs):
   * the journey cannot be traveled. Times are the schedule then.
   */
  canceled: boolean;
  legs: (RideLeg | WalkLeg)[];
}
export interface JourneyResult {
  /** The real-time snapshots used for this result; supported but unloaded feeds mean scheduled results. */
  realtime?: RealtimeStatus[];
  /** At least one journey can be traveled. False when all that exist are canceled. */
  found: boolean;
  /** By departure time. Canceled journeys are among them, flagged. */
  options: Journey[];
  /** How many of `options` are canceled. */
  canceledOptions: number;
  totalOptions: number;
  scanned: number;
  window: {
    mode: "adaptive" | "full";
    from: number;
    to: number;
    earliestArrival: number | null;
  };
  diagnostics: Record<string, unknown>;
}
export interface IsochroneResult {
  /** The real-time snapshots used for this result. */
  realtime?: RealtimeStatus[];
  found: boolean;
  noAccess: boolean;
  origin: Point;
  points: (Point & {
    sourceId: string;
    networkName: string;
    networkColor: string;
    name: string;
    durationSeconds: number;
  })[];
  maxWalkMeters: number;
  scanned: number;
  pages: number;
  diagnostics: Record<string, unknown>;
}
/** `nl`, `fr`, `en` or `de`; stations are labelled in it. */
export type Language = "nl" | "fr" | "en" | "de";
/** An instant: a `Date`, or epoch milliseconds like `Date.now()`. */
export type Instant = Date | number;

/** Parameters every iRail call accepts. */
export interface IrailQuery {
  /** Default `en`. */
  language?: Language;
  /**
   * Which loaded source to ask, when several are loaded. Default: the first;
   * `liveboard` and `vehicle` then try the other sources, in order, for a
   * station or trip the first one does not know.
   */
  sourceId?: string;
}

export interface StationsQuery extends IrailQuery {
  /** Search for this text instead of listing every station. */
  query?: string;
  /** With `query`: at most this many stations. Default 10. */
  limit?: number;
  /** With `query`: also match typos. Default true. */
  fuzzy?: boolean;
}

/** A station, labelled in the query's language. */
export interface Station {
  /** Publisher station IRI, or a legacy `BE.NMBS.008892007` identifier for iRail. */
  id: string;
  /** Publisher station IRI, or an iRail station URI. */
  uri: string;
  /** The label in the query's language, or the standard name without a translation. */
  name: string;
  standardName: string;
  latitude: number | null;
  longitude: number | null;
}
/** A train, or a bus replacing one. */
export interface Vehicle {
  /** Publisher trip IRI, or a legacy `BE.NMBS.IC508` identifier for iRail. Accepted by `vehicle()`. */
  id: string;
  uri: string;
  /** `IC`, `S51`, `BUS`, … */
  type: string;
  number: string;
  /**
   * `IC 508`. Trains are named by their trip short name (number); buses,
   * trams and metros by their line (route short name).
   */
  name: string;
}
/**
 * A station named by id, URI, number or name in any language, or a Station
 * returned by an earlier call.
 */
export type StationRef = string | Pick<Station, "id">;

export interface LiveboardQuery extends IrailQuery {
  station: StationRef;
  /** The board covers the hour from here. Default: now. */
  time?: Instant;
  /** Default `departure`. */
  type?: "departure" | "arrival";
}
export interface LiveboardEntry {
  /** The scheduled time. The expected time is `time + delay`. */
  time: Date;
  /** Seconds late according to the real-time feed; 0 without one. */
  delay: number;
  /** The train is canceled, or skips this stop. */
  canceled: boolean;
  vehicle: Vehicle;
  /** From the real-time feed; `null` when it does not name a platform. */
  platform: string | null;
}
export interface DepartureEntry extends LiveboardEntry {
  /** Where the train ends. */
  destination: Station;
}
export interface ArrivalEntry extends LiveboardEntry {
  /** Where the train started. */
  origin: Station;
}
export interface LiveboardResult<Entry> {
  station: Station;
  type: "departure" | "arrival";
  entries: Entry[];
}

export interface VehicleQuery extends IrailQuery {
  /** Publisher trip IRI (or unique local id), or `BE.NMBS.IC508` / `IC508` for iRail. */
  id: string;
  /** Any instant of the day in the source manifest's timezone. Default: today. */
  date?: Instant;
}
export interface VehicleStop {
  station: Station;
  /** Scheduled; `null` at the first stop. */
  arrival: Date | null;
  /** Scheduled; `null` at the last stop. */
  departure: Date | null;
  platform: string | null;
  /** Seconds late according to the real-time feed; 0 without one. */
  arrivalDelay: number;
  departureDelay: number;
  /** The train is canceled, or skips this stop. */
  canceled: boolean;
}
export interface VehicleResult {
  vehicle: Vehicle;
  stops: VehicleStop[];
}

export interface ConnectionsQuery extends IrailQuery {
  /** A station reference: id, URI, number or a name in any language. */
  from: StationRef;
  to: StationRef;
  /** Depart at or after this instant. Default: now. */
  time?: Instant;
  /** How many connections to return. Default 6, at most 12. */
  limit?: number;
  /** Walking between stations, in meters (0–5000). Default 0. */
  maxWalkMeters?: number;
  /**
   * Arrive by `time` instead of leaving after it: the `limit` journeys that
   * get there latest without arriving after it.
   */
  arriveBy?: boolean;
  /** `all` is supported; `trains` and `domestic-trains` are not yet. */
  vehicles?: "all" | "trains" | "domestic-trains";
  /**
   * Also list connections that cannot be traveled because a train is canceled,
   * flagged `canceled: true`; they come on top of `limit`. Default true.
   */
  includeCanceled?: boolean;
}
export interface LegEnd {
  station: Station;
  /** Scheduled. The expected time is `time + delay`. */
  time: Date;
  /** From the real-time feed; `null` when it does not name a platform. */
  platform: string | null;
  /** Seconds late according to the real-time feed; 0 without one. */
  delay: number;
  canceled: boolean;
}
export interface IntermediateStop {
  station: Station;
  /** Scheduled. */
  arrival: Date;
  departure: Date;
  /** Seconds late according to the real-time feed. */
  arrivalDelay: number;
  departureDelay: number;
  platform: string | null;
  /** The train skips this stop. */
  canceled: boolean;
}
export interface ConnectionLeg {
  type: "ride" | "walk";
  from: LegEnd;
  to: LegEnd;
  /** `null` for walks. */
  vehicle: Vehicle | null;
  /** The vehicle's published destination; `null` for walks. */
  direction: string | null;
  /** Stops between the ends of a ride. */
  stops: IntermediateStop[];
  /** Walks only. */
  distanceMeters: number | null;
}
export interface Connection {
  /** Scheduled; the expected time is `departure + departureDelay`. */
  departure: Date;
  /** Seconds the first train is late. */
  departureDelay: number;
  /** Scheduled; the expected time is `arrival + arrivalDelay`. */
  arrival: Date;
  /** Seconds the last train is late. */
  arrivalDelay: number;
  /** Scheduled duration, in seconds. */
  duration: number;
  /** A train of this connection is canceled (or skips a stop it needs): it cannot be traveled. */
  canceled: boolean;
  /** Changes of train; staying seated while a train splits or joins is not one. */
  transfers: number;
  legs: ConnectionLeg[];
}

/** An error response of the iRail-style API; `status` is the HTTP status the API would use. */
export class IrailApiError extends Error {
  constructor(status: number, message: string);
  status: number;
}
/** Thrown by calls the iRail API has but the planner cannot answer yet. `status` is 501. */
export class NotSupportedError extends IrailApiError {
  constructor(call: string, reason: string);
  call: string;
}

/**
 * The calls of the iRail API (https://docs.irail.be), answered from the
 * timetable and its real-time feed, in plain JavaScript types. Times are
 * scheduled, with the delay beside them, like in the API. Rejections are
 * IrailApiErrors.
 */
export interface IrailApi {
  /**
   * Every station, by name. With `query`, a search instead (like the station
   * box of irail.be): the stations whose name, in any language, equals,
   * starts with or contains the text, best first, then busiest first. Unless
   * `fuzzy` is false, free places are filled with stations a typo away
   * ("Gnet", "Brusels"), busiest first.
   */
  stations(query?: StationsQuery): Promise<Station[]>;
  liveboard(
    query: LiveboardQuery & { type: "arrival" },
  ): Promise<LiveboardResult<ArrivalEntry>>;
  liveboard(
    query: LiveboardQuery & { type?: "departure" },
  ): Promise<LiveboardResult<DepartureEntry>>;
  connections(query: ConnectionsQuery): Promise<Connection[]>;
  vehicle(query: VehicleQuery): Promise<VehicleResult>;
  /** Not supported yet: always rejects with a NotSupportedError. */
  composition(query?: { vehicle?: string; language?: Language }): Promise<never>;
  /** Not supported yet: always rejects with a NotSupportedError. */
  disturbances(query?: { language?: Language }): Promise<never>;
  /** Not supported yet: always rejects with a NotSupportedError. */
  occupancyFeedback(query?: {
    vehicle?: string;
    station?: StationRef;
    time?: Instant;
    occupancy?: "low" | "medium" | "high";
  }): Promise<never>;
}

/** What one real-time poll found for one source. */
export interface RealtimeStatus {
  sourceId: string;
  /** False when the manifest names no GTFS Realtime feed. */
  supported: boolean;
  /** False when the feed has not been regenerated since the previous poll. */
  changed: boolean;
  /** Present on status reads and result metadata: whether an overlay has been applied. */
  loaded?: boolean;
  /** When the feed was produced, UTC epoch seconds. */
  timestamp?: number;
  /**
   * When the publisher put this copy online, UTC epoch milliseconds: the HTTP
   * `Last-Modified`, else the feed's own `timestamp`.
   */
  publishedAt?: number;
  /** How old the copy was when it was checked, in milliseconds. */
  age?: number;
  /**
   * Milliseconds until the next copy is expected, learned from how often the
   * feed is published. Absent until two copies were seen, and when the feed
   * is late. `watchRealtime()` polls on this.
   */
  nextCheckIn?: number;
  /** Trip updates in the feed, and how many were matched to the timetable. */
  updates?: number;
  matched?: number;
  unmatched?: number;
  /** Matched trips that are late, and that are canceled. */
  delayed?: number;
  canceled?: number;
  /**
   * Why this source's feed could not be read on the last poll (for example
   * unreachable, or no CORS for browsers). Its previous data, if any, stays in
   * use. A poll fails as a whole only when every feed fails.
   */
  error?: string;
}
export interface RefreshRealtimeOptions {
  /**
   * Download without blocking queued searches, then apply the complete snapshot
   * between searches. Default false preserves serialized refresh behavior.
   */
  background?: boolean;
}
export interface WatchOptions extends RefreshRealtimeOptions {
  /**
   * Milliseconds between polls, at least 1000. Default 30000. With `adaptive`,
   * only the wait when the feed gives no timing.
   */
  intervalMs?: number;
  /**
   * Time the polls to the feed: look right after its next copy is due (see
   * `RealtimeStatus.nextCheckIn`) instead of every `intervalMs`. Default true.
   */
  adaptive?: boolean;
  /** Poll right away rather than after the first interval. Default true. */
  immediate?: boolean;
}
export interface RealtimeEventMap {
  /** The feed changed; re-run your searches. */
  update: CustomEvent<RealtimeStatus[]>;
  /** Every successful poll, changed or not. */
  poll: CustomEvent<RealtimeStatus[]>;
  /** A poll failed; the last data stays in use and polling goes on. */
  error: CustomEvent<Error>;
}
/** Polls the real-time feed on a timer. Stop it with `stop()`. */
export class RealtimeWatcher extends EventTarget {
  constructor(
    refresh: () => Promise<RealtimeStatus[]>,
    options?: Pick<WatchOptions, "intervalMs" | "adaptive">,
  );
  readonly intervalMs: number;
  readonly adaptive: boolean;
  readonly running: boolean;
  /** The status of the last successful poll. */
  status?: RealtimeStatus[];
  start(options?: Pick<WatchOptions, "immediate">): this;
  stop(): this;
  /** Poll now, for example when a hidden page becomes visible. */
  pollNow(): Promise<RealtimeStatus[] | undefined>;
  addEventListener<K extends keyof RealtimeEventMap>(
    type: K,
    listener: (event: RealtimeEventMap[K]) => void,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener<K extends keyof RealtimeEventMap>(
    type: K,
    listener: (event: RealtimeEventMap[K]) => void,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void;
}
/** The real-time methods of `Planner` and `PlannerClient`. */
export interface RealtimeApi {
  /**
   * Fetch the manifest's GTFS Realtime feed now and apply it to every later
   * search. Rejects when the feed cannot be read; the last data stays in use.
   */
  refreshRealtime(options?: RefreshRealtimeOptions): Promise<RealtimeStatus[]>;
  /** Read feed availability and loaded state without making an HTTP request. */
  getRealtimeStatus(): Promise<RealtimeStatus[]>;
  /** Poll the feed, timed to when it is published (every 30 s without timing); listen for `update` events. */
  watchRealtime(options?: WatchOptions): RealtimeWatcher;
}

export interface PlannerRequests {
  request(
    type: "init",
    payload: { dataUrl: string; realtime?: boolean },
    onProgress?: OnProgress,
  ): Promise<Source[]>;
  request(type: "realtime", payload?: Record<string, never>): Promise<RealtimeStatus[]>;
  request(type: "realtime-status", payload?: Record<string, never>): Promise<RealtimeStatus[]>;
  request(
    type: "plan",
    payload: JourneyQuery & { maxWalkMeters: number },
    onProgress?: OnProgress,
  ): Promise<JourneyResult>;
  request(
    type: "isochrone",
    payload: IsochroneQuery & { maxWalkMeters: number },
    onProgress?: OnProgress,
  ): Promise<IsochroneResult>;
  request(type: "stations", payload: StationsQuery): Promise<Station[]>;
  request(
    type: "liveboard",
    payload: LiveboardQuery,
  ): Promise<LiveboardResult<DepartureEntry | ArrivalEntry>>;
  request(type: "connections", payload: ConnectionsQuery): Promise<Connection[]>;
  request(type: "vehicle", payload: VehicleQuery): Promise<VehicleResult>;
}
export class Planner implements PlannerRequests, IrailApi, RealtimeApi {
  constructor(options?: PlannerOptions);
  dataUrl?: string;
  sources: Source[];
  /** Loads the timetable and, unless `realtime` is false, its real-time feed. */
  init(dataUrl?: string, options?: { realtime?: boolean }): Promise<Source[]>;
  refreshRealtime: RealtimeApi["refreshRealtime"];
  getRealtimeStatus: RealtimeApi["getRealtimeStatus"];
  watchRealtime: RealtimeApi["watchRealtime"];
  plan(query: JourneyQuery, onProgress?: OnProgress): Promise<JourneyResult>;
  isochrone(
    query: IsochroneQuery,
    onProgress?: OnProgress,
  ): Promise<IsochroneResult>;
  request: PlannerRequests["request"];
  stations: IrailApi["stations"];
  liveboard: IrailApi["liveboard"];
  connections: IrailApi["connections"];
  vehicle: IrailApi["vehicle"];
  composition: IrailApi["composition"];
  disturbances: IrailApi["disturbances"];
  occupancyFeedback: IrailApi["occupancyFeedback"];
}
export function createPlanner(options?: PlannerOptions): Planner;
export const LC_VERSION: "2-alpha";
