// 最強AI 4台（相手3台と採点役）を、1つの作業場（Web Worker）で動かす。
// モデルは1回だけ読み込み、4台で共有する（Mikiri の WASM は1つのモデルから複数の席を作れる）。
// 計算は Mikiri の WASM そのもので、席ごとの判断は別々に動かしたときと同じ。
let wasm = null;
let modelPtr = 0;
const sessions = new Map();
let nextSid = 1;
let queue = Promise.resolve();

function lastError() {
  const p = wasm._mikiri_last_error();
  return p ? wasm.UTF8ToString(p) : "mikiri: unknown error";
}

function withCString(s, fn) {
  const len = wasm.lengthBytesUTF8(s) + 1;
  const ptr = wasm._malloc(len);
  if (!ptr) throw new Error("mikiri: WASM malloc failed");
  try {
    wasm.stringToUTF8(s, ptr, len);
    return fn(ptr);
  } finally {
    wasm._free(ptr);
  }
}

async function handle(req) {
  switch (req.kind) {
    case "init": {
      if (wasm) return {};
      const factory = (await import(req.wasmUrl)).default;
      const w = await factory();
      const bytes = req.modelBytes;
      const buf = w._malloc(bytes.byteLength);
      if (!buf) throw new Error("mikiri: failed allocating WASM model buffer");
      try {
        w.HEAPU8.set(bytes, buf);
        const mp = w._mikiri_model_load_bytes(buf, bytes.byteLength);
        if (!mp) {
          const e = w._mikiri_last_error();
          throw new Error(e ? w.UTF8ToString(e) : "mikiri: WASM model load failed");
        }
        wasm = w;
        modelPtr = mp;
      } finally {
        w._free(buf);
      }
      return {};
    }
    case "session": {
      const ptr = withCString(req.bot, (b) => wasm._mikiri_session_create_v2(modelPtr, req.seat, req.eastOnly ? 1 : 0, b, req.topK ?? 8));
      if (!ptr) throw new Error(lastError());
      const sid = nextSid++;
      sessions.set(sid, ptr);
      return { sid };
    }
    case "feed": {
      const ptr = sessions.get(req.sid);
      if (!ptr) throw new Error("mikiri: unknown session");
      const t0 = performance.now();
      const result = withCString(JSON.stringify(req.events), (p) => {
        const out = wasm._mikiri_session_feed_json(ptr, p, req.withOutcome ? 1 : 0);
        if (!out) throw new Error(lastError());
        return JSON.parse(wasm.UTF8ToString(out));
      });
      return { result, ms: performance.now() - t0 };
    }
    case "close": {
      const ptr = sessions.get(req.sid);
      if (ptr) wasm._mikiri_session_destroy(ptr);
      sessions.delete(req.sid);
      return {};
    }
    default:
      throw new Error(`mikiri: unknown request ${req.kind}`);
  }
}

self.addEventListener("message", (ev) => {
  const req = ev.data;
  queue = queue.then(async () => {
    try {
      self.postMessage({ id: req.id, ok: true, ...(await handle(req)) });
    } catch (e) {
      self.postMessage({ id: req.id, ok: false, error: String(e && e.message ? e.message : e) });
    }
  });
});
