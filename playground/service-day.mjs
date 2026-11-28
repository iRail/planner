import { zonedToEpoch } from "../src/irail-time.mjs";

/** Noon on a leg's service date in its source timezone. */
export function serviceDayInstant(serviceDate, timeZone = "Europe/Brussels") {
  if (!serviceDate) return undefined;
  const year = Math.floor(serviceDate / 10000);
  const month = Math.floor(serviceDate / 100) % 100;
  return new Date(zonedToEpoch({ year, month, day: serviceDate % 100, hour: 12 }, timeZone) * 1000);
}
