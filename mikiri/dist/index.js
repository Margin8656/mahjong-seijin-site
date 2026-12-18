/**
 * Public browser & Node SDK for Mikiri.
 */
export * from "./safetensors.js";
export * from "./opfs_cache.js";
export * from "./webgpu_backend.js";
export * from "./reference_backend.js";
export * from "./worker_protocol.js";
export { MikiriWorkerController } from "./worker.js";
class BrowserWorkerTransport {
    worker;
    constructor(workerUrl) {
        if (workerUrl !== undefined) {
            this.worker = new Worker(workerUrl, { type: "module" });
        }
        else if (import.meta.url.endsWith(".js") || import.meta.url.endsWith(".mjs")) {
            // Compiled JS distribution loads the sibling compiled worker.js directly in browsers.
            this.worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
        }
        else {
            // Statically analyzable bundler worker entry (Vite / Webpack 5 / Rollup / Parcel).
            this.worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
        }
    }
    postMessage(msg) {
        this.worker.postMessage(msg);
    }
    onMessage(handler) {
        this.worker.addEventListener("message", (ev) => handler(ev.data));
    }
    onError(handler) {
        this.worker.addEventListener("error", (ev) => {
            const detail = ev.message || "worker script failed to load or threw an uncaught error";
            handler(new Error(`mikiri: worker error: ${detail}`));
        });
        this.worker.addEventListener("messageerror", () => {
            handler(new Error("mikiri: worker message deserialization error"));
        });
    }
    terminate() {
        this.worker.terminate();
    }
}
export class MikiriClient {
    backend;
    manifest;
    transport;
    nextId = 1;
    pending = new Map();
    constructor(transport, backend, manifest) {
        this.transport = transport;
        this.backend = backend;
        this.manifest = manifest;
    }
    static async create(options) {
        const transport = options.transport ?? new BrowserWorkerTransport(options.workerUrl);
        const client = new MikiriClient(transport, "reference", null);
        transport.onMessage((msg) => client.dispatchResponse(msg));
        transport.onError?.((err) => client.rejectAllPending(err));
        let resp;
        try {
            resp = await client.send({
                kind: "init",
                options: {
                    modelUrl: options.modelUrl,
                    modelBytes: options.modelBytes,
                    wasmUrl: options.wasmUrl,
                    wgslUrl: options.wgslUrl,
                    expectedSha256: options.expectedSha256,
                    cacheKey: options.cacheKey,
                    seat: options.seat,
                    eastOnly: options.eastOnly,
                    bot: options.bot,
                    topK: options.topK,
                    backend: options.backend,
                },
            }, options.onDownloadProgress);
        }
        catch (err) {
            transport.terminate();
            throw err;
        }
        if (!("ok" in resp) || !resp.ok || resp.kind !== "init") {
            transport.terminate();
            throw new Error("mikiri: unexpected init response from worker");
        }
        client.backend = resp.backend;
        client.manifest = resp.manifest;
        return client;
    }
    rejectAllPending(err) {
        const entries = Array.from(this.pending.values());
        this.pending.clear();
        for (const entry of entries) {
            entry.reject(err);
        }
    }
    dispatchResponse(msg) {
        const entry = this.pending.get(msg.id);
        if (!entry)
            return;
        if ("kind" in msg && msg.kind === "progress") {
            entry.onProgress?.(msg.completed, msg.total);
            return;
        }
        this.pending.delete(msg.id);
        if (!msg.ok) {
            entry.reject(new Error(msg.error));
        }
        else {
            entry.resolve(msg);
        }
    }
    send(payload, onProgress) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject, onProgress });
            this.transport.postMessage({ ...payload, id });
        });
    }
    async feed(events, options) {
        const resp = await this.send({ kind: "feed", events, withOutcome: options?.withOutcome });
        if ("ok" in resp && resp.ok && resp.kind === "feed")
            return resp.result;
        throw new Error("mikiri: unexpected feed response");
    }
    async probe(events, options) {
        const resp = await this.send({ kind: "probe", events, withOutcome: options?.withOutcome });
        if ("ok" in resp && resp.ok && resp.kind === "probe")
            return resp.result;
        throw new Error("mikiri: unexpected probe response");
    }
    async analyzeLog(events, options) {
        const resp = await this.send({ kind: "analyze_log", events, withOutcome: options?.withOutcome }, options?.onProgress);
        if ("ok" in resp && resp.ok && resp.kind === "analyze_log")
            return resp.results;
        throw new Error("mikiri: unexpected analyze_log response");
    }
    async resetHand() {
        await this.send({ kind: "reset_hand" });
    }
    async close() {
        try {
            await this.send({ kind: "close" });
        }
        finally {
            this.transport.terminate();
        }
    }
}
export const Riichi4P = {
    game: "riichi_4p",
    encoding: "riichi-4p-2612",
    create: async (options) => {
        const client = await MikiriClient.create(options);
        if (client.manifest.game !== "riichi_4p") {
            await client.close();
            throw new Error(`Riichi4P requires a riichi_4p package, got '${client.manifest.game}'`);
        }
        return client;
    },
};
export const Riichi3P = {
    game: "riichi_3p",
    encoding: "riichi-3p-2612",
    create: async (options) => {
        const client = await MikiriClient.create(options);
        if (client.manifest.game !== "riichi_3p") {
            await client.close();
            throw new Error(`Riichi3P requires a riichi_3p package, got '${client.manifest.game}'`);
        }
        return client;
    },
};
