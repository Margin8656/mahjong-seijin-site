// 勝ちの確認役。集計サーバーから確認待ちの勝ちを受け取り、ゲーム本体（画面なしのChrome）で
// 同じ山・同じAIのまま牌譜を再生して、本当に1位になるかを確かめて返す。
// 使い方: API=... VERIFY_TOKEN=... SITE=https://margin8656.github.io/mahjong-seijin-site/ node tools/verify.mjs
// 単発の再生: node tools/verify.mjs --replay SEED LOG.json
import puppeteer from "puppeteer-core";
import { readFileSync } from "node:fs";

const SITE = process.env.SITE ?? "https://margin8656.github.io/mahjong-seijin-site/";
const CHROME = process.env.CHROME ?? "/usr/bin/google-chrome";
const LIMIT_MS = Number(process.env.LIMIT_MS ?? 40 * 60000); // 1回の実行で使う時間の上限
// 1局分ではなく1戦まるごとの再生を1回の呼び出しで待つ。puppeteer の既定（3分）だと、長い対局の勝ちを確認できない
const REPLAY_MS = Number(process.env.REPLAY_MS ?? 30 * 60000);
const SHARD = Number(process.env.SHARD ?? 0), OF = Number(process.env.OF ?? 1); // 確認役を並べるときの分担
// モデル（51MB）はページが端末に保存する。この場所を Actions のキャッシュで持ち越せば、毎回取り直さない
const PROFILE_DIR = process.env.PROFILE_DIR;

// ブラウザは確認するものがあるときだけ起動する
let browser = null, page = null;
async function openPage() {
  if (!page) {
    browser = await puppeteer.launch({ executablePath: CHROME, args: ["--no-sandbox"], headless: true, protocolTimeout: REPLAY_MS, ...(PROFILE_DIR ? { userDataDir: PROFILE_DIR } : {}) });
    page = await browser.newPage();
    page.on("pageerror", (e) => console.log("pageerror:", e.message));
    await page.goto(SITE, { waitUntil: "load" });
    await page.waitForFunction(() => typeof window.__replay === "function", { timeout: 60000 });
  }
  return page;
}
async function replay(seed, log) {
  return (await openPage()).evaluate((s, l) => window.__replay(s, l), seed, log);
}
let ver = null;
async function currentVersion() {
  return (ver ??= await (await openPage()).evaluate(() => window.__version));
}
const skipped = new Set();

if (process.argv[2] === "--replay") {
  const r = await replay(Number(process.argv[3]), JSON.parse(readFileSync(process.argv[4], "utf8")));
  console.log(JSON.stringify(r));
} else {
  const API = process.env.API, TOKEN = process.env.VERIFY_TOKEN;
  if (!API || !TOKEN) {
    // 設定が抜けたまま「成功」で終わると、確認が止まっていることに気づけない（2026-12-22 に実際に起きた）
    console.log("API or VERIFY_TOKEN is not set; cannot verify");
    process.exit(1);
  }
  const auth = { Authorization: `Bearer ${TOKEN}` };
  const t0 = Date.now();
  let n = 0;
  // 確認待ちがあるときだけ公開版を開き、その版の確認待ちだけを受け取る（版違いの行で列が詰まらないように）
  let verQ = "";
  while (Date.now() - t0 < LIMIT_MS) {
    let res = await fetch(`${API}/verify/pending?shard=${SHARD}&of=${OF}${verQ}`, { headers: auth });
    if (res.ok && !verQ) {
      const peek = await res.clone().json();
      if (peek.games.length) {
        verQ = `&ver=${encodeURIComponent(await currentVersion())}`;
        res = await fetch(`${API}/verify/pending?shard=${SHARD}&of=${OF}${verQ}`, { headers: auth });
      }
    }
    if (!res.ok) throw new Error(`pending: HTTP ${res.status}`);
    const { games } = await res.json();
    // 残りが版違いで飛ばしたものだけなら終える
    if (!games.length || games.every((g) => skipped.has(g.gid))) break;
    for (const g of games) {
      // ゲームの版が違う牌譜は今の公開版では正しく再生できない。弾かずに確認待ちのまま残す
      const ver = await currentVersion();
      if (g.ver && g.ver !== ver) {
        console.log(`gid ${g.gid}: version ${g.ver} != ${ver}, left pending`);
        skipped.add(g.gid);
        continue;
      }
      let r;
      try {
        r = await replay(g.seed, g.log);
      } catch (e) {
        // 再生そのものが失敗した（通信・ブラウザの不調）。本物の勝ちを弾かないよう、確認待ちのまま残して終える
        console.log(`gid ${g.gid}: replay failed, left pending: ${e}`);
        await browser?.close();
        process.exit(1);
      }
      const ok = !r.error && r.rank === 0;
      const reason = r.error ?? (ok ? "ok" : `rank ${r.rank + 1}`);
      // 結果を返す。保存に失敗したら少し待って2回まで送り直し、それでもだめなら止める（確認済みと数えない）
      let saved = false;
      for (let k = 0; k < 3 && !saved; k++) {
        if (k) await new Promise((r) => setTimeout(r, 5000 * k));
        const res = await fetch(`${API}/verify/result`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ gid: g.gid, ok, reason }) }).catch((e) => ({ ok: false, status: String(e) }));
        // 409 は、ほかの確認役が先に結果を返した（確認待ちではなくなった）
        saved = res.ok || res.status === 409;
        if (!saved) console.log(`gid ${g.gid}: saving result failed (${res.status})`);
      }
      if (!saved) {
        await browser?.close();
        process.exit(1);
      }
      console.log(`gid ${g.gid} (${g.date}): ${ok ? "win" : "rejected"} ${reason}`);
      n++;
      if (Date.now() - t0 >= LIMIT_MS) break;
    }
  }
  console.log(`checked ${n}`);
}
await browser?.close();
