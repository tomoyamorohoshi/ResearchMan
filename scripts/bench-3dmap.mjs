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
// --shots=<prefix> は reduced-motion で <prefix>-{a,b,c,d,e}.png（全景/クリック接近/ホバー/整列/全景ホバー）を撮る。
// --sway=<prefix> は揺れ・自動回転ありで連続フレームを撮る（ちらつき・LOD境目の確認用）。
// どちらもカメラ操作は three.js の __THREE_DEVTOOLS__ 通知で scene を掴んで行う（製品コードには触れない）。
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

// 外部ホストと Next の先読み(?_rsc=)は遮断。件数を絞ったビルドでは未生成ページの先読みが返らず networkidle に達しない
const allowLocal = (route) => {
  const url = route.request().url();
  return url.startsWith(BASE) && !url.includes("_rsc=") ? route.continue() : route.abort();
};

async function openPage(browser, extra = {}) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, ...extra });
  await context.route("**/*", allowLocal);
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

// three.jsのScene生成通知を拾い、描画時にカメラも控える
function sceneHook() {
  const hook = new EventTarget();
  window.__scenes = [];
  hook.addEventListener("observe", (e) => {
    const s = e.detail;
    if (!s?.isScene) return;
    window.__scenes.push(s);
    s.onBeforeRender = (_r, _s, camera) => {
      s.userData.camera = camera;
    };
  });
  window.__THREE_DEVTOOLS__ = hook;
  window.__map = () => {
    for (const scene of window.__scenes) {
      const groups = [];
      scene.traverse((o) => o.userData?.image && groups.push(o));
      if (groups.length) return { scene, groups, camera: scene.userData.camera };
    }
    return null;
  };
}

// 90パーセンタイルの外周ノードの正面・距離90へカメラを置く（クリック接近と同じ構図）。戻り値は画面座標
function approach() {
  const { groups, camera } = window.__map();
  const sorted = [...groups].sort((a, b) => a.position.length() - b.position.length());
  const g = sorted[Math.floor(sorted.length * 0.9)];
  const d = g.position.length();
  camera.position.copy(g.position).multiplyScalar(1 + 90 / d);
  window.__target = g;
  return d;
}

function screenPosOfTarget() {
  const { camera } = window.__map();
  const v = window.__target.position.clone().project(camera);
  const r = [...document.querySelectorAll("canvas")].find((c) => c.width > 300).getBoundingClientRect();
  return { x: r.left + ((v.x + 1) / 2) * r.width, y: r.top + ((1 - v.y) / 2) * r.height };
}

function sceneStats() {
  const { scene, groups } = window.__map();
  const count = {};
  scene.traverseVisible((o) => {
    if (o.isMesh || o.isLine || o.isSprite) count[o.type] = (count[o.type] ?? 0) + 1;
  });
  const real = groups.filter((g) => g.userData.image.visible).length;
  return { visible: count, nodes: groups.length, realImageSprites: real };
}

async function open3d(browser, extra) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, ...extra });
  await context.route("**/*", allowLocal);
  await context.addInitScript(initScript);
  await context.addInitScript(sceneHook);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  let requests = 0;
  page.on("request", () => requests++);
  await page.goto(BASE, { waitUntil: "load" });
  await page.waitForFunction(() => /[1-9]\d* items/.test(document.body.innerText), null, { timeout: 60_000 });
  await page.waitForLoadState("networkidle", { timeout: 180_000 });
  await page.click(TOGGLE);
  await page.waitForFunction(() => window.__bench.readyAt > 0, null, { timeout: READY_TIMEOUT_MS, polling: 500 });
  const state = async () => `${requests}/${await page.evaluate(() => window.__bench.uploads)}`;
  for (let prev = "", quiet = 0, waited = 0; quiet < 3 && waited < 60; waited++) {
    await page.waitForTimeout(5000);
    const cur = await state();
    quiet = cur === prev ? quiet + 1 : 0;
    prev = cur;
  }
  return { context, page, errors };
}

async function shots(browser, prefix) {
  const { context, page, errors } = await open3d(browser, { reducedMotion: "reduce" });
  mkdirSync(path.dirname(prefix), { recursive: true });
  const snap = async (name) => {
    await page.waitForTimeout(2500);
    await page.screenshot({ path: `${prefix}-${name}.png` });
    console.log(`${name}:`, JSON.stringify(await page.evaluate(sceneStats)), await page.evaluate(() => document.body.style.cursor));
  };
  const space = async () => {
    await page.waitForTimeout(1700);
    await page.keyboard.press("Space");
  };
  await page.mouse.move(1, 1);
  await snap("a");
  // e: 全景のまま外周ノードをホバー
  await page.evaluate(() => {
    const { groups } = window.__map();
    const sorted = [...groups].sort((a, b) => a.position.x - b.position.x);
    window.__target = sorted[sorted.length - 1];
  });
  let p = await page.evaluate(screenPosOfTarget);
  await page.mouse.move(p.x - 1, p.y);
  await page.mouse.move(p.x, p.y);
  await snap("e");
  await page.mouse.move(1, 1);
  await page.waitForTimeout(500);
  await page.evaluate(() => document.activeElement?.blur());
  for (let i = 0; i < 5; i++) await space();
  await snap("d");
  await space(); // 整列解除
  await page.waitForTimeout(1500);
  await page.evaluate(approach);
  await page.waitForTimeout(1500);
  p = await page.evaluate(screenPosOfTarget);
  await page.mouse.move(p.x - 1, p.y);
  await page.mouse.move(p.x, p.y);
  await snap("c");
  await page.mouse.down();
  await page.mouse.up();
  await page.waitForTimeout(500);
  await page.mouse.move(1, 1);
  await snap("b");
  console.log("errors:", JSON.stringify(errors));
  await context.close();
}

async function swayFrames(browser, prefix) {
  const { context, page, errors } = await open3d(browser, {});
  mkdirSync(path.dirname(prefix), { recursive: true });
  await page.mouse.move(1, 1);
  const frame = async (name) => {
    await page.screenshot({ path: `${prefix}-${name}.png` });
    console.log(`${name}:`, JSON.stringify(await page.evaluate(sceneStats)));
  };
  for (let i = 0; i < 3; i++) {
    await frame(`far${i}`);
    await page.waitForTimeout(1500);
  }
  // LOD境目をまたぐ距離へ段階的に寄る
  await page.evaluate(() => {
    window.__map().camera.position.multiplyScalar(0.35);
  });
  for (let i = 0; i < 3; i++) {
    await page.waitForTimeout(1000);
    await frame(`mid${i}`);
  }
  await page.evaluate(approach);
  for (let i = 0; i < 3; i++) {
    await page.waitForTimeout(1000);
    await frame(`near${i}`);
  }
  console.log("errors:", JSON.stringify(errors));
  await context.close();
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
  if (args.shots) await shots(browser, args.shots);
  if (args.sway) await swayFrames(browser, args.sway);
  if (!args["shot-only"] && !args.shots && !args.sway) {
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
