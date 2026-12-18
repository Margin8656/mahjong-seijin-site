// 勝ちの確認役。集計サーバーから確認待ちの勝ちを受け取り、ゲーム本体（画面なしのChrome）で
// 同じ山・同じAIのまま牌譜を再生して、本当に1位になるかを確かめて返す。
// 使い方: API=... VERIFY_TOKEN=... SITE=https://margin8656.github.io/mahjong-seijin-site/ node tools/verify.mjs
// 単発の再生: node tools/verify.mjs --replay SEED LOG.json
import puppeteer from "puppeteer-core";
import { readFileSync } from "node:fs";

const SITE = process.env.SITE ?? "https://margin8656.github.io/mahjong-seijin-site/";
const CHROME = process.env.CHROME ?? "/usr/bin/google-chrome";
const LIMIT_MS = Number(process.env.LIMIT_MS ?? 40 * 60000); // 1回の実行で使う時間の上限

// ブラウザは確認するものがあるときだけ起動する
let browser = null, page = null;
async function replay(seed, log) {
  if (!page) {
    browser = await puppeteer.launch({ executablePath: CHROME, args: ["--no-sandbox"], headless: true });
    page = await browser.newPage();
    page.on("pageerror", (e) => console.log("pageerror:", e.message));
    await page.goto(SITE, { waitUntil: "load" });
    await page.waitForFunction(() => typeof window.__replay === "function", { timeout: 60000 });
  }
  return page.evaluate((s, l) => window.__replay(s, l), seed, log);
}

if (process.argv[2] === "--replay") {
  const r = await replay(Number(process.argv[3]), JSON.parse(readFileSync(process.argv[4], "utf8")));
  console.log(JSON.stringify(r));
} else {
  const API = process.env.API, TOKEN = process.env.VERIFY_TOKEN;
  if (!API || !TOKEN) {
    console.log("API or VERIFY_TOKEN is not set; nothing to do");
    process.exit(0);
  }
  const auth = { Authorization: `Bearer ${TOKEN}` };
  const t0 = Date.now();
  let n = 0;
  while (Date.now() - t0 < LIMIT_MS) {
    const res = await fetch(`${API}/verify/pending`, { headers: auth });
    if (!res.ok) throw new Error(`pending: HTTP ${res.status}`);
    const { games } = await res.json();
    if (!games.length) break;
    for (const g of games) {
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
      await fetch(`${API}/verify/result`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ gid: g.gid, ok, reason }) });
      console.log(`gid ${g.gid} (${g.date}): ${ok ? "win" : "rejected"} ${reason}`);
      n++;
      if (Date.now() - t0 >= LIMIT_MS) break;
    }
  }
  console.log(`checked ${n}`);
}
await browser?.close();
