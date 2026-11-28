import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTransport, loadSnapshot, SharedDownlink } from "../scripts/benchmark-transport.mjs";

test("simultaneous benchmark transfers share the configured bandwidth", async () => {
  const link = new SharedDownlink(80); // 10,000 bytes/s, shared between responses.
  const start = performance.now();
  await Promise.all([link.transfer(1000), link.transfer(1000)]);
  assert(performance.now() - start >= 190, "2,000 bytes must not download at twice the link speed");
  assert.equal(link.active.size, 0);
});

test("snapshot bandwidth accounts for compression rather than decoded Arrow size", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "planner-bandwidth-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, "body"), Buffer.alloc(10000, 65));
  await writeFile(path.join(directory, "index.json"), JSON.stringify({
    "https://example.org/known": { file: "body", headers: { "content-encoding": "gzip", "content-length": "500" } },
    "https://example.org/estimated": { file: "body", headers: { "content-encoding": "gzip" } },
    "https://example.org/plain": { file: "body", headers: {} },
  }));
  const resources = await loadSnapshot(directory);
  assert.equal(resources.get("https://example.org/known").wireBytes, 500);
  assert.equal(resources.get("https://example.org/known").estimated, false);
  assert(resources.get("https://example.org/estimated").wireBytes < 1000);
  assert.equal(resources.get("https://example.org/estimated").estimated, true);
  assert.equal(resources.get("https://example.org/plain").wireBytes, 10000);
});

test("replay supports HEAD validators and refuses uncaptured network requests", async () => {
  const url = "https://example.org/feed.pb";
  const transport = createTransport(new Map([[url, {
    bytes: Buffer.from("feed"), wireBytes: 4, status: 200, url,
    headers: { etag: '"copy-1"' },
  }]]), { downlinkKbps: null, latencyMs: 0 });
  const head = await transport.fetch(url, { method: "HEAD" });
  assert.equal(head.headers.get("etag"), '"copy-1"');
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal(transport.trace[0].wireBytes, 0);
  await assert.rejects(transport.fetch("https://example.org/missing"), /Snapshot is missing/u);
});
