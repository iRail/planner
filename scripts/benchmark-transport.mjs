import { readFile } from "node:fs/promises";
import path from "node:path";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";

export async function loadSnapshot(directory) {
  const index = JSON.parse(await readFile(path.join(directory, "index.json"), "utf8"));
  const resources = new Map();
  for (const [url, entry] of Object.entries(index)) {
    const bytes = await readFile(path.join(directory, entry.file));
    const encoding = entry.headers["content-encoding"];
    const length = Number(entry.headers["content-length"]);
    let wireBytes = bytes.length;
    let estimated = false;
    if (encoding && Number.isSafeInteger(length) && length > 0) {
      wireBytes = length;
    } else if (encoding) {
      const compress = { gzip: gzipSync, br: brotliCompressSync, deflate: deflateSync }[encoding];
      if (!compress) throw new Error(`Unsupported content encoding: ${encoding}`);
      wireBytes = compress(bytes).length;
      estimated = true;
    }
    resources.set(url, { ...entry, bytes, wireBytes, estimated });
  }
  return resources;
}

// A work-conserving, shared downlink. Concurrent responses share its capacity;
// four simultaneous downloads do not each receive the full configured speed.
export class SharedDownlink {
  constructor(kbps) {
    if (kbps !== null && !(Number.isFinite(kbps) && kbps > 0))
      throw new Error("downlinkKbps must be positive, or null for no throttle");
    this.bytesPerMs = kbps === null ? Infinity : kbps / 8;
    this.active = new Set();
    this.last = performance.now();
  }

  advance() {
    const now = performance.now();
    let elapsed = now - this.last;
    this.last = now;
    while (this.active.size && elapsed > 0) {
      const rate = this.bytesPerMs / this.active.size;
      const step = Math.min(elapsed, ...[...this.active].map((job) => job.remaining / rate));
      for (const job of this.active) job.remaining -= step * rate;
      elapsed -= step;
      for (const job of this.active)
        if (job.remaining <= 0.001) {
          this.active.delete(job);
          job.resolve();
        }
    }
  }

  schedule() {
    clearTimeout(this.timer);
    if (!this.active.size) return;
    const delay = Math.min(...[...this.active].map((job) => job.remaining)) *
      this.active.size / this.bytesPerMs;
    this.timer = setTimeout(() => {
      this.advance();
      this.schedule();
    }, Math.max(1, delay));
  }

  transfer(bytes) {
    if (!Number.isFinite(this.bytesPerMs) || !bytes) return Promise.resolve();
    this.advance();
    const promise = new Promise((resolve) => this.active.add({ remaining: bytes, resolve }));
    this.schedule();
    return promise;
  }
}

export function createTransport(resources, profile) {
  if (!(Number.isFinite(profile.latencyMs) && profile.latencyMs >= 0))
    throw new Error("latencyMs must be nonnegative");
  const link = new SharedDownlink(profile.downlinkKbps);
  const started = performance.now();
  const trace = [];
  let phase = "init";
  const fetch = async (url, init) => {
    url = String(url);
    const resource = resources.get(url);
    if (!resource) throw new Error(`Snapshot is missing ${url}; capture this request first`);
    const head = init?.method === "HEAD";
    const request = {
      url, method: head ? "HEAD" : "GET", phase,
      startMs: performance.now() - started,
      wireBytes: head ? 0 : resource.wireBytes,
      decodedBytes: head ? 0 : resource.bytes.length,
      estimated: !head && resource.estimated,
    };
    trace.push(request);
    if (profile.latencyMs)
      await new Promise((resolve) => setTimeout(resolve, profile.latencyMs));
    // Approximate request/response headers: 1 KiB per request.
    await link.transfer(request.wireBytes + 1024);
    request.endMs = performance.now() - started;
    const response = new Response(head ? null : resource.bytes, {
      status: resource.status, headers: resource.headers,
    });
    Object.defineProperty(response, "url", { value: resource.url || url });
    return response;
  };
  return { fetch, trace, phase: (value) => { phase = value; } };
}
