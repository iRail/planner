/**
 * A feed that is advertised but not applied yet. One that could not be read
 * (unreachable, or no CORS) is not waited for: its source stays scheduled.
 */
export const awaitingFeed = (status) =>
  status.supported && !status.loaded && !status.error;

/** One display status across the selected sources, without inventing timestamps. */
export function summarizeFeeds(statuses) {
  const live = statuses.filter(
    (status) => status.supported && (status.loaded || !status.error),
  );
  if (!live.length) return { supported: false, loaded: false, changed: false };
  const loaded = live.filter((status) => status.loaded ?? Number.isFinite(status.timestamp));
  return {
    supported: true,
    loaded: loaded.length === live.length,
    changed: live.some((status) => status.changed),
    timestamp: loaded.length ? Math.max(...loaded.map((status) => status.timestamp)) : undefined,
    delayed: loaded.reduce((sum, status) => sum + (status.delayed ?? 0), 0),
    canceled: loaded.reduce((sum, status) => sum + (status.canceled ?? 0), 0),
  };
}

/** A watcher may start after another refresh installed the first snapshot. */
export function needsRealtime(previous, current) {
  return previous?.some((used) => {
    const latest = current.find((status) => status.sourceId === used.sourceId);
    return used.supported && latest?.supported && Number.isFinite(latest.timestamp) &&
      (!used.loaded || used.timestamp !== latest.timestamp);
  }) ?? false;
}
