// Publisher IRIs are the identity of a stop or trip. Local GTFS identifiers
// are useful aliases only when they identify exactly one published resource.
export function localIdentifier(iri) {
  const tail = String(iri).split(/[/#]/u).at(-1);
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail;
  }
}

export function identifierIndex(iris, values) {
  const exact = new Map();
  const aliases = new Map();
  for (const [idx, iri] of iris.entries()) {
    const value = values?.[idx] ?? idx;
    exact.set(iri, value);
    const alias = localIdentifier(iri);
    aliases.set(
      alias,
      aliases.has(alias) && aliases.get(alias) !== value ? null : value,
    );
  }
  return {
    exact,
    resolve: (id) => exact.get(id) ?? aliases.get(id) ?? undefined,
  };
}

/** Roots of an already validated LC stop hierarchy. */
export function stopRoots(parentIdx, count = parentIdx?.length ?? 0) {
  return Int32Array.from({ length: count }, (_, idx) => {
    while (parentIdx?.[idx] !== undefined && parentIdx[idx] !== -1)
      idx = parentIdx[idx];
    return idx;
  });
}

/** Legacy iRail aliases are restricted to the Belgian namespace. */
export function belgianStationKey(identifier) {
  if (typeof identifier !== "string") return null;
  const match =
    /^https?:\/\/(?:www\.)?irail\.be\/(?:id\/be\.sncb\/stops\/S?|stations\/NMBS\/)(\d+)(?:_[^/]*)?$/u.exec(identifier) ||
    /^(?:BE\.NMBS\.)0*(\d+)$/u.exec(identifier) ||
    /^0*(\d{6,9})$/u.exec(identifier);
  return match ? String(Number(match[1])) : null;
}
