import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { PlannerClient } from "../../src/planner-client.mjs";
const require = createRequire(import.meta.url);
export async function startWorker(directory, { blockedPaths = [] } = {}) {
  const gates = Object.fromEntries(blockedPaths.map((key) => [key, new SharedArrayBuffer(4)]));
  const blocked = new Map();
  const notifyBlocked = new Map();
  for (const key of blockedPaths)
    blocked.set(key, new Promise((resolve) => notifyBlocked.set(key, resolve)));
  const bootstrap = `
    const { parentPort, Worker: NodeWorker, workerData } = require("node:worker_threads");
    const fs = require("node:fs");
    const path = require("node:path");
    const { pathToFileURL, fileURLToPath } = require("node:url");
    const bootstrap = workerData.bootstrap;
    global.self = {
      addEventListener: (_, handler) => parentPort.on("message", data => handler({data})),
      postMessage: (data, transfer) => parentPort.postMessage(data, transfer),
    };
    global.Worker = class {
      constructor(url) {
        this.worker = new NodeWorker(bootstrap, {eval: true, workerData: {...workerData, entry: url.href}});
      }
      addEventListener(type, handler) {
        this.worker.on(type, type === "message" ? data => {
          if (data.fetched || data.blocked) parentPort.postMessage(data);
          else handler({data});
        } : handler);
      }
      postMessage(data, transfer) { this.worker.postMessage(data, transfer); }
      terminate() { return this.worker.terminate(); }
    };
    global.fetch = async url => {
      parentPort.postMessage({ fetched: url });
      for (const [key, buffer] of Object.entries(workerData.gates)) {
        const gate = new Int32Array(buffer);
        if (String(url).endsWith(key) && Atomics.load(gate, 0) === 0) {
          parentPort.postMessage({ blocked: key });
          await Atomics.waitAsync(gate, 0, 0).value;
        }
      }
      try { return new Response(await fs.promises.readFile(path.join(workerData.directory, /^https?:/.test(url) ? new URL(url).pathname.slice("/data/".length) : url))); }
      catch { return new Response("missing", {status:404}); }
    };
    let entry = fs.readFileSync(fileURLToPath(workerData.entry), "utf8");
    entry = entry.replaceAll('"apache-arrow"', JSON.stringify(workerData.arrow));
    entry = entry.replace(/from "(\\.\\/[^"]+)"/g, (_, specifier) => 'from ' + JSON.stringify(new URL(specifier, workerData.entry).href));
    entry = entry.replaceAll("import.meta.url", JSON.stringify(workerData.entry));
    import('data:text/javascript;base64,' + Buffer.from(entry).toString('base64')).catch(error => {throw error;});
  `;
  const worker = new Worker(bootstrap, {
    eval: true,
    workerData: {
      bootstrap,
      directory,
      gates,
      entry: new URL("../../src/planner-worker.mjs", import.meta.url).href,
      arrow: pathToFileURL(require.resolve("apache-arrow")).href,
    },
  });
  const fetched = [];
  worker.on("message", (data) => {
    if (data.fetched) fetched.push(data.fetched);
    if (data.blocked) notifyBlocked.get(data.blocked)?.();
  });
  const adapter = {
    addEventListener(type, listener) {
      worker.on(
        type,
        type === "message" ? (data) => listener({ data }) : listener,
      );
    },
    postMessage: (data) => worker.postMessage(data),
    terminate: () => worker.terminate(),
  };
  return {
    client: new PlannerClient(adapter), fetched, worker,
    blocked: (key) => blocked.get(key),
    release: (key) => {
      const gate = new Int32Array(gates[key]);
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
    },
  };
}
