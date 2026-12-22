// 3Dマップの性能計測（ローカル本番ビルド対象。製品コードには一切フックを足さない）。
//   npm run build && npx tsx scripts/bench-3dmap.mjs [--runs=3] [--headed] [--shot=docs/screenshots/x.png] [--shot-only]
// 計測値:
//   readyMs      3Dトグル押下 → onReady（レイアウト確定）。onReady直前に積まれる
//                アンビエント用フェイルセーフ setTimeout(…, 4000) を目印にする
//   longTaskMs   上記区間のLong Task合計
//   fps/p95Ms    ON後アイドル5秒のrAF間隔
//   scriptMsPerFrame  同区間のメインスレッドJS時間/フレーム（CDP ScriptDuration）
//   textures / drawCalls  WebGL呼び出しを数えた値（renderer.info.memory.textures / render.calls 相当）
//   heapMB       performance.memory.usedJSHeapSize
//   buildGraphMs buildGraphData の全件所要時間（Node単体）
// --shot は reduced-motion（揺れ・自動回転なし）で3D全景を撮る。外部ホストへの通信は遮断する。
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { buildGraphData } from "../src/lib/graph.ts";
import { caseGraphAdapter } from "../src/lib/caseGraphAdapter.ts";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? true];
  }),
);
const RUNS = Number(args.runs ?? 3);
const PORT = Number(args.port ?? 3217);
const BASE = `http://localhost:${PORT}`;
const VIEWPORT = { width: 1440, height: 900 };
const TOGGLE = 'button[role="switch"][aria-label="3Dノードグラフ表示に切り替え"]';
const READY_TIMEOUT_MS = 300_000;

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const round = (x, d = 1) => Number(x.toFixed(d));

function benchBuildGraph() {
  const items = JSON.parse(readFileSync("public/data/cases-index.json", "utf8"));
  const opts = { getId: caseGraphAdapter.id, getKeys: caseGraphAdapter.groupKeys, keyWeight: caseGraphAdapter.keyWeight };
  const times = [];
  let data;
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    data = buildGraphData(items, opts);
    times.push(performance.now() - t0);
  }
  return { buildGraphMs: round(median(times)), nodes: data.nodes.length, links: data.links.length };
}

// ページ内の計測フック
function initScript() {
  const m = (window.__bench = { clickAt: 0, readyAt: 0, longTasks: [], textures: 0, draws: 0, uploads: 0 });
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) m.longTasks.push([e.startTime, e.duration]);
  }).observe({ entryTypes: ["longtask"] });
  document.addEventListener(
    "click",
    (e) => {
      if (e.target.closest?.('button[role="switch"]') && !m.clickAt) m.clickAt = performance.now();
    },
    true,
  );
  const origSetTimeout = window.setTimeout;
  window.setTimeout = function (fn, ms, ...rest) {
    if (ms === 4000 && m.clickAt && !m.readyAt) m.readyAt = performance.now();
    return origSetTimeout.call(window, fn, ms, ...rest);
  };
  const P = WebGL2RenderingContext.prototype;
  const wrap = (name, after) => {
    const orig = P[name];
    P[name] = function (...a) {
      after();
      return orig.apply(this, a);
    };
  };
  wrap("createTexture", () => m.textures++);
  wrap("deleteTexture", () => m.textures--);
  for (const n of ["texImage2D", "texSubImage2D", "texStorage2D"]) wrap(n, () => m.uploads++);
  for (const n of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]) wrap(n, () => m.draws++);
}

async function startServer() {
  const env = { ...process.env };
  delete env.SITE_GATE;
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", String(PORT)], {
    env,
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 300));
    if (server.exitCode !== null) throw new Error(`next start exited: ${server.exitCode}`);
    try {
      if ((await fetch(BASE)).ok) return server;
    } catch {
      // 起動待ち
    }
  }
  server.kill();
  throw new Error("next start timeout");
}

async function openPage(browser, extra = {}) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, ...extra });
  await context.route("**/*", (route) => (route.request().url().startsWith(BASE) ? route.continue() : route.abort()));
  await context.addInitScript(initScript);
  const page = await context.newPage();
  await page.goto(BASE, { waitUntil: "load" });
  await page.waitForFunction(() => /[1-9]\d* items/.test(document.body.innerText), null, { timeout: 60_000 });
  // 事前サムネイルウォームを落ち着かせてから押す
  await page.waitForLoadState("networkidle", { timeout: 180_000 });
  return { context, page };
}

async function measureOnce(browser) {
  const { context, page } = await openPage(browser);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");
  const scriptSec = async () =>
    (await cdp.send("Performance.getMetrics")).metrics.find((x) => x.name === "ScriptDuration").value;

  await page.click(TOGGLE);
  await page.waitForFunction(() => window.__bench.readyAt > 0, null, { timeout: READY_TIMEOUT_MS, polling: 200 });
  await page.waitForTimeout(8000); // モーフ・アンビエント開始後の定常状態にする
  const load = await page.evaluate(() => {
    const m = window.__bench;
    const longTaskMs = m.longTasks
      .filter(([s, d]) => s + d > m.clickAt && s < m.readyAt)
      .reduce((sum, [, d]) => sum + d, 0);
    return { readyMs: m.readyAt - m.clickAt, longTaskMs };
  });

  const s0 = await scriptSec();
  const idle = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const m = window.__bench;
        const frames = [];
        const draws = [];
        let last = 0;
        let lastDraws = m.draws;
        let start = 0;
        const tick = (now) => {
          if (!start) start = now;
          else {
            frames.push(now - last);
            draws.push(m.draws - lastDraws);
          }
          last = now;
          lastDraws = m.draws;
          if (now - start < 5000) requestAnimationFrame(tick);
          else resolve({ frames, draws, elapsed: now - start });
        };
        requestAnimationFrame(tick);
      }),
  );
  const s1 = await scriptSec();
  const info = await page.evaluate(() => {
    const gl = document.createElement("canvas").getContext("webgl2");
    const dbg = gl?.getExtension("WEBGL_debug_renderer_info");
    return {
      textures: window.__bench.textures,
      heapMB: performance.memory.usedJSHeapSize / 1024 / 1024,
      gpu: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : "unknown",
    };
  });
  await context.close();

  const sortedFrames = [...idle.frames].sort((a, b) => a - b);
  return {
    readyMs: round(load.readyMs, 0),
    longTaskMs: round(load.longTaskMs, 0),
    fps: round((idle.frames.length / idle.elapsed) * 1000, 2),
    p95Ms: round(sortedFrames[Math.floor(sortedFrames.length * 0.95)]),
    scriptMsPerFrame: round(((s1 - s0) * 1000) / idle.frames.length, 2),
    drawCalls: median(idle.draws),
    textures: info.textures,
    heapMB: round(info.heapMB, 0),
    gpu: info.gpu,
  };
}

async function screenshot(browser, file) {
  const { context, page } = await openPage(browser, { reducedMotion: "reduce" });
  let requests = 0;
  page.on("request", () => requests++);
  await page.click(TOGGLE);
  await page.waitForFunction(() => window.__bench.readyAt > 0, null, { timeout: READY_TIMEOUT_MS, polling: 500 });
  // サムネイルは遅れて届くので、通信とテクスチャ転送が15秒間止まるまで待つ（撮影条件を揃える）
  const state = async () => `${requests}/${await page.evaluate(() => window.__bench.uploads)}`;
  for (let prev = "", quiet = 0, waited = 0; quiet < 3 && waited < 60; waited++) {
    await page.waitForTimeout(5000);
    const cur = await state();
    quiet = cur === prev ? quiet + 1 : 0;
    prev = cur;
  }
  console.log(`settled (requests/uploads): ${await state()}`);
  mkdirSync(path.dirname(file), { recursive: true });
  await page.mouse.move(1, 1);
  await page.screenshot({ path: file });
  await context.close();
  console.log(`screenshot: ${path.resolve(file)}`);
}

const server = await startServer();
let browser;
try {
  browser = await chromium.launch({
    channel: "msedge",
    headless: !args.headed,
    args: ["--enable-gpu", "--ignore-gpu-blocklist", "--use-angle=d3d11", "--enable-precise-memory-info"],
  });
  if (args.shot) await screenshot(browser, args.shot);
  if (!args["shot-only"]) {
    const graph = benchBuildGraph();
    console.log("buildGraphData:", JSON.stringify(graph));
    const runs = [];
    for (let i = 0; i < RUNS; i++) {
      runs.push(await measureOnce(browser));
      console.log(`run ${i + 1}:`, JSON.stringify(runs[i]));
    }
    const med = Object.fromEntries(
      Object.keys(runs[0]).map((k) => [k, k === "gpu" ? runs[0][k] : median(runs.map((r) => r[k]))]),
    );
    console.log("median:", JSON.stringify({ ...graph, ...med }));
  }
} finally {
  await browser?.close();
  server.kill();
}
