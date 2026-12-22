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
//   rtMaxMs/rtP95Ms  上記の後、遠近を5往復（片道1.2秒）したときの最長/p95フレーム時間（mainのビルドにも使える）
//   buildGraphMs buildGraphData の全件所要時間（Node単体）
// --shot は reduced-motion（揺れ・自動回転なし）で3D全景を撮る。外部ホストへの通信は遮断する。
// --shots=<prefix> は reduced-motion で <prefix>-{a,b,c,d,e}.png（全景/クリック接近/ホバー/整列/全景ホバー）を撮る。
// --sway=<prefix> は揺れ・自動回転ありで連続フレームを撮る（ちらつき・LOD境目の確認用）。
// どちらもカメラ操作は three.js の __THREE_DEVTOOLS__ 通知で scene を掴んで行う（製品コードには触れない）。
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  await context.addInitScript(sceneHook);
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
  const rt = await roundTrip(page);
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
    rtMaxMs: rt.max,
    rtP95Ms: rt.p95,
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

// --burst=<prefix>: LOD切替の途中フレームを検査する。ONモーフ/ズームアウト/パネルを閉じる途中を
// 画面配信で全コマ取り、0.1秒間隔の10コマを番号付きで並べる。プレースホルダ色の正方形と、
// 描かれていないノード/ラベル、画像が出た後に「RM」へ戻ったノードの数を数値で出す。最後に遠近の往復で最長フレーム時間を測る。
function startProbe() {
  const samples = (window.__samples = []);
  window.__probing = true;
  // 一度でも画像を出したノード（フェーズをまたいで引き継ぐ）
  const shown = (window.__shown ??= new Set());
  const at = (x, y, z) => `${Math.fround(x)},${Math.fround(y)},${Math.fround(z)}`;
  const tick = () => {
    if (!window.__probing) return;
    const map = window.__map();
    if (map) {
      const s = { nodes: 0, near: 0, cards: 0, placeholder: 0, labelWanted: 0, farLabels: 0, nearLabels: 0 };
      Object.assign(s, { blank: 0, imageToRm: 0, unloadedRm: 0, gridToRm: 0 });
      // 遠景の描画内容: ノード位置 → RMセルかどうか
      const far = new Map();
      // RMセルはアトラス1ページ目の左上だけ（2ページ目以降の左上は普通の画像）
      const firstPage = map.scene.children.find((o) => o.geometry?.isInstancedBufferGeometry && !o.material.transparent);
      const isRmCell = (o, uv, i) => o === firstPage && uv[i * 4] < 2 / 4096 && uv[i * 4 + 1] < 2 / 4096;
      for (const o of map.scene.children) {
        const geo = o.geometry;
        if (!o.visible || !geo?.isInstancedBufferGeometry || o.material.transparent) continue;
        const pos = geo.getAttribute("iPos").array;
        const uv = geo.getAttribute("iUv").array;
        for (let i = 0; i < geo.instanceCount; i++) {
          far.set(at(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]), isRmCell(o, uv, i));
        }
      }
      for (const g of map.groups) {
        if (!g.parent || !g.visible) continue;
        const { image, label, thumbKey } = g.userData;
        s.nodes++;
        const rm = () => {
          // 画面上で最も大きく出た「RM」（カメラ直前を横切るノードの確認用）
          const cam = map.camera;
          const m = g.matrixWorld.elements;
          const v = cam.matrixWorldInverse.elements;
          const depth = -(v[2] * m[12] + v[6] * m[13] + v[10] * m[14] + v[14]);
          const px = depth > cam.near ? Math.round((image.scale.x * cam.projectionMatrix.elements[5] * innerHeight) / 2 / depth) : 0;
          if (px > (s.bigRm?.px ?? 0)) {
            s.bigRm = { px, depth: Math.round(depth), camZ: Math.round(cam.position.z), scale: Math.round(image.scale.x), sprite: image.visible, label: label.material.opacity };
          }
          if (shown.has(thumbKey)) s.imageToRm++;
          else s.unloadedRm++;
          if (window.__gridLoaded.some((src) => thumbKey === src)) s.gridToRm++;
        };
        if (!image.visible) {
          const e = g.matrixWorld.elements;
          const isRm = far.get(at(e[12], e[13], e[14]));
          if (isRm === undefined) s.blank++;
          else if (isRm) rm();
          else shown.add(thumbKey);
        } else if (!image.material.visible) s.blank++;
        if (image.visible) {
          s.near++;
          const c = image.material.visible ? image.material.map?.image : null;
          if (c) {
            const [r, gr, b] = c.getContext("2d").getImageData(c.width / 2, c.height / 2, 1, 1).data;
            if (r > 220 && gr < 80 && b > 220) rm();
            else shown.add(thumbKey);
          }
        }
        if (label.material.opacity > 0) {
          s.labelWanted++;
          if (label.visible) s.nearLabels++;
        }
      }
      for (const o of map.scene.children) {
        const geo = o.geometry;
        if (!o.visible || !geo?.isInstancedBufferGeometry) continue;
        if (o.material.transparent) s.farLabels += geo.instanceCount;
        else {
          s.cards += geo.instanceCount;
          const uv = geo.getAttribute("iUv").array;
          for (let i = 0; i < geo.instanceCount; i++) {
            if (isRmCell(o, uv, i)) s.placeholder++;
          }
        }
      }
      samples.push(s);
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function stopProbe() {
  window.__probing = false;
  const s = window.__samples;
  const max = (f) => Math.max(0, ...s.map(f));
  return {
    frames: s.length,
    blankMax: max((x) => x.blank),
    imageToRmMax: max((x) => x.imageToRm),
    imageToRmFrames: s.filter((x) => x.imageToRm > 0).length,
    gridToRmMax: max((x) => x.gridToRm),
    gridLoaded: window.__gridLoaded.length,
    unloadedRmFirst: s[0]?.unloadedRm,
    unloadedRmLast: s.at(-1)?.unloadedRm,
    missingLabels: max((x) => x.labelWanted - x.nearLabels - x.farLabels),
    placeholderInstancesMax: max((x) => x.placeholder),
    nearFirst: s[0]?.near,
    nearLast: s.at(-1)?.near,
    bigRm: s.reduce((best, x) => ((x.bigRm?.px ?? 0) > (best?.px ?? 0) ? x.bigRm : best), null),
    bigRmFrames: s.filter((x) => (x.bigRm?.px ?? 0) > 450).length,
  };
}

// プレースホルダの地色は背景色と同じで画面から数えられないので、検査中だけ
// 「RM」を描くcanvas全体をマゼンタにして、画面に出た画素数を数える
function markPlaceholder() {
  const fillText = CanvasRenderingContext2D.prototype.fillText;
  CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
    if (text !== "RM") return fillText.call(this, text, ...rest);
    this.fillStyle = "#ff00ff";
    this.fillRect(-10, -10, 4000, 4000);
  };
}

async function countPlaceholderPixels(b64) {
  const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
  const c = new OffscreenCanvas(img.width, img.height);
  const ctx = c.getContext("2d");
  ctx.drawImage(img, 0, 0);
  const { data, width, height } = ctx.getImageData(0, 0, img.width, img.height);
  let n = 0;
  for (let p = 0; p < data.length; p += 4) {
    if (data[p] > 220 && data[p + 1] < 80 && data[p + 2] > 220) n++;
  }
  return n;
}
async function record(page, cdp, action, ms = 1400) {
  const frames = [];
  const onFrame = (f) => {
    frames.push({ t: f.metadata.timestamp, data: f.data });
    cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
  };
  cdp.on("Page.screencastFrame", onFrame);
  await cdp.send("Page.startScreencast", { format: "png" });
  await page.evaluate(startProbe);
  await action();
  await page.waitForTimeout(ms);
  const probe = await page.evaluate(stopProbe);
  await cdp.send("Page.stopScreencast");
  cdp.off("Page.screencastFrame", onFrame);
  return { frames, probe };
}

async function sheet(browser, frames, file) {
  const picked = Array.from({ length: 10 }, (_, i) => {
    const t = frames[0].t + i * 0.1;
    return frames.findLast((f) => f.t <= t) ?? frames[0];
  });
  const context = await browser.newContext({ viewport: { width: 2400, height: 600 } });
  const page = await context.newPage();
  await page.setContent(
    `<body style="margin:0;display:grid;grid-template-columns:repeat(5,480px);background:#000">${picked
      .map(
        (f, i) =>
          `<div style="position:relative;height:300px"><img width="480" height="300" src="data:image/png;base64,${f.data}"><b style="position:absolute;left:4px;bottom:4px;font:bold 22px sans-serif;background:#000;color:#ff0;padding:2px 8px">${i + 1} (${(i / 10).toFixed(1)}s)</b></div>`,
      )
      .join("")}</body>`,
  );
  await page.screenshot({ path: file });
  await context.close();
  console.log(`sheet: ${path.resolve(file)}`);
}

// カメラを durationMs かけて from倍 → to倍 の距離へ動かす
function dolly({ factor, durationMs }) {
  const { camera } = window.__map();
  const from = camera.position.clone();
  return new Promise((resolve) => {
    const start = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - start) / durationMs);
      camera.position.copy(from).multiplyScalar(factor ** t);
      if (t < 1) requestAnimationFrame(tick);
      else resolve();
    };
    requestAnimationFrame(tick);
  });
}

// カメラを5往復させて、その間のフレーム時間を集計する
async function roundTrip(page) {
  await page.evaluate(() => {
    const frames = (window.__frames = []);
    let last = performance.now();
    const tick = (now) => {
      frames.push(now - last);
      last = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  for (let i = 0; i < 5; i++) {
    await page.evaluate(dolly, { factor: 0.2, durationMs: 1200 });
    await page.evaluate(dolly, { factor: 5, durationMs: 1200 });
  }
  const frames = await page.evaluate(() => window.__frames.slice(1).sort((a, b) => b - a));
  return {
    count: frames.length,
    max: round(frames[0]),
    top5: frames.slice(0, 5).map((f) => round(f)),
    over50: frames.filter((f) => f > 50).length,
    p95: round(frames[Math.floor(frames.length * 0.05)]),
  };
}

const STUB_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

function countMissing() {
  const map = window.__map();
  let nodes = 0;
  let near = 0;
  let cards = 0;
  for (const g of map.groups) {
    if (!g.parent || !g.visible) continue;
    nodes++;
    if (g.userData.image.visible) near++;
  }
  for (const o of map.scene.children) {
    if (o.visible && o.geometry?.isInstancedBufferGeometry && !o.material.transparent) cards += o.geometry.instanceCount;
  }
  // draw callの内訳: 見えている描画オブジェクトの数
  const drawn = {};
  map.scene.traverseVisible((o) => {
    if (!o.isMesh && !o.isLine && !o.isSprite) return;
    const kind = o.geometry?.isInstancedBufferGeometry ? (o.material.transparent ? "labelBatch" : "cardBatch") : o.type;
    drawn[kind] = (drawn[kind] ?? 0) + 1;
  });
  return { nodes, near, cards, missing: nodes - near - cards, drawn };
}

// 長いフレーム（50ms超の連続した非idle区間）の中で、時間を使った関数
function busyTop({ nodes, samples, timeDeltas }) {
  const byId = new Map(nodes.map((n) => [n.id, n.callFrame]));
  const total = new Map();
  let segment = [];
  let ms = 0;
  const flush = () => {
    if (ms > 50) for (const [k, v] of segment) total.set(k, (total.get(k) ?? 0) + v);
    segment = [];
    ms = 0;
  };
  samples.forEach((id, i) => {
    const f = byId.get(id);
    if (f.functionName === "(idle)") return flush();
    const d = timeDeltas[i] / 1000;
    ms += d;
    segment.push([`${f.functionName || "(anon)"} ${f.url.split("/").pop()}:${f.lineNumber}:${f.columnNumber}`, d]);
  });
  flush();
  return [...total].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${Math.round(v)}ms ${k}`);
}

async function burst(browser, prefix) {
  mkdirSync(path.dirname(prefix), { recursive: true });
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  await context.route("**/*", allowLocal);
  await context.addInitScript(initScript);
  await context.addInitScript(sceneHook);
  await context.addInitScript(markPlaceholder);
  // 外部サムネは取得失敗させず代替画像を返す（失敗画像の「RM」と切替の不具合を混ぜない）
  await context.route("**/*", (route) => {
    const req = route.request();
    if (req.url().startsWith(BASE) || !["image", "fetch"].includes(req.resourceType())) return allowLocal(route);
    return route.fulfill({ contentType: "image/png", headers: { "access-control-allow-origin": "*" }, body: STUB_PNG });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(BASE, { waitUntil: "load" });
  await page.waitForFunction(() => /[1-9]\d* items/.test(document.body.innerText), null, { timeout: 60_000 });
  await page.waitForLoadState("networkidle", { timeout: 180_000 });
  const cdp = await context.newCDPSession(page);

  const report = async (name, rec) => {
    const squares = [];
    for (const f of rec.frames) squares.push(await page.evaluate(countPlaceholderPixels, f.data));
    const worst = squares.indexOf(Math.max(0, ...squares));
    if (worst >= 0) writeFileSync(`${prefix}-${name}-max-rm.png`, Buffer.from(rec.frames[worst].data, "base64"));
    console.log(
      `${name}:`,
      JSON.stringify({ ...rec.probe, screenFrames: rec.frames.length, placeholderPixelsMax: Math.max(0, ...squares), worstFrame: worst }),
    );
    await sheet(browser, rec.frames, `${prefix}-${name}.png`);
  };

  // ONモーフ: onReady直後からカードが縮んでいく途中
  await page.mouse.move(1, 1);
  // DOMグリッドで画像が出ていたノード（3Dで RM になったら数える）
  await page.evaluate(() => {
    window.__gridLoaded = [...document.images].filter((i) => i.complete && i.naturalWidth > 0).map((i) => i.getAttribute("src"));
  });
  await page.click(TOGGLE);
  await page.waitForFunction(() => window.__bench.readyAt > 0, null, { timeout: READY_TIMEOUT_MS, polling: 50 });
  await report("on-morph", await record(page, cdp, async () => {}, 3000));
  for (const wait of [0, 3000, 12_000]) {
    await page.waitForTimeout(wait);
    console.log(`after on-morph +${wait}ms:`, JSON.stringify(await page.evaluate(countMissing)));
  }

  // ズームアウト: 接近した状態から引いていく途中
  await page.evaluate(approach);
  await page.waitForTimeout(4000);
  await report("zoom-out", await record(page, cdp, () => page.evaluate(dolly, { factor: 8, durationMs: 1000 })));

  // パネルを閉じる: クリック接近 → Esc/閉じるで元のカメラへ戻る途中
  await page.evaluate(dolly, { factor: 1, durationMs: 10 });
  await page.waitForTimeout(3000);
  await page.evaluate(approach);
  await page.waitForTimeout(3000);
  await page.evaluate(dolly, { factor: 4, durationMs: 500 });
  await page.waitForTimeout(2000);
  const close = page.getByRole("button", { name: /閉じる|close/i }).first();
  // 揺れで当たり損ねることがあるので、開くまで数回クリックする
  for (let i = 0; i < 8 && !(await close.count()); i++) {
    const p = await page.evaluate(screenPosOfTarget);
    await page.mouse.move(p.x - 1, p.y);
    await page.mouse.move(p.x, p.y);
    await page.waitForTimeout(500);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(3000);
  }
  console.log("panel close button:", await close.count());
  // クリックがノードを外すことがある。パネルが開かなければ飛ばして残りの計測を続ける
  if (await close.count()) await report("panel-close", await record(page, cdp, () => close.click()));

  // 遠近の往復中の最長フレーム（計測フックなし）。プロファイラ起動の停止分はフレーム計測に含めない
  await page.waitForTimeout(5000);
  await cdp.send("Profiler.enable");
  await cdp.send("Profiler.start");
  await page.waitForTimeout(1000);
  console.log("round-trip frames:", JSON.stringify(await roundTrip(page)));
  const { profile } = await cdp.send("Profiler.stop");
  console.log("busy in long frames:", JSON.stringify(busyTop(profile), null, 1));
  console.log("errors:", JSON.stringify(errors));
  await context.close();
}

// --morph=<dir> --tag=main|branch: ONモーフ/OFFモーフ/ズームアウトを、仮想時計でちょうど0.1秒ずつ
// 進めて撮る(ビルド間で経過時間tが揃う)。mainとbranchの両方が<dir>にそろうと横並びのシートを作る。
function virtualClock() {
  const realNow = performance.now.bind(performance);
  const raf = window.requestAnimationFrame.bind(window);
  let frozen = false;
  let vnow = 0;
  let offset = 0;
  let held = [];
  performance.now = () => (frozen ? vnow : realNow() - offset);
  window.requestAnimationFrame = (cb) => raf(() => (frozen ? held.push(cb) : cb(performance.now())));
  window.__freeze = () => {
    if (frozen) return;
    vnow = performance.now();
    frozen = true;
  };
  window.__unfreeze = () => {
    offset = realNow() - vnow;
    frozen = false;
    for (const cb of held.splice(0)) window.requestAnimationFrame(cb);
  };
  const settle = () => new Promise((r) => raf(() => raf(r)));
  window.__step = async (ms) => {
    await settle();
    vnow += ms;
    for (const cb of held.splice(0)) cb(vnow);
    await settle();
  };
  const timeout = window.setTimeout;
  window.setTimeout = function (fn, ms, ...rest) {
    // onReady(initScriptと同じ目印)でONモーフの直前に止める
    if (ms === 4000 && window.__bench?.clickAt) window.__freeze();
    return timeout.call(window, fn, ms, ...rest);
  };
}

const MORPH_FRAMES = { "on": 19, "off": 14, "zoom-out": 12 };

async function morph(browser, dir, tag) {
  mkdirSync(dir, { recursive: true });
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  await context.addInitScript(initScript);
  await context.addInitScript(sceneHook);
  await context.addInitScript(markPlaceholder);
  await context.addInitScript(virtualClock);
  await context.route("**/*", (route) => {
    const req = route.request();
    if (req.url().startsWith(BASE) || !["image", "fetch"].includes(req.resourceType())) return allowLocal(route);
    return route.fulfill({ contentType: "image/png", headers: { "access-control-allow-origin": "*" }, body: STUB_PNG });
  });
  const page = await context.newPage();
  // 画像の取得状況。撮影前に出そろうのを待ち、両ビルドを同じ読み込み状態で比べる
  let loaded = 0;
  let inflight = 0;
  let lastChange = Date.now();
  const track = (req, delta) => {
    if (req.resourceType() !== "image") return;
    inflight += delta;
    if (delta < 0) loaded++;
    lastChange = Date.now();
  };
  page.on("request", (req) => track(req, 1));
  page.on("requestfinished", (req) => track(req, -1));
  page.on("requestfailed", (req) => track(req, -1));
  const waitImages = async (label) => {
    const deadline = Date.now() + 180_000;
    // 読み込み開始前の静かな時間で抜けないよう、全ノードの「RM」canvasが無くなるまで待つ
    const unpainted = () =>
      page.evaluate(() => {
        const groups = window.__map()?.groups ?? [];
        return groups.filter((g) => {
          const p = g.userData.image.material.map.image.getContext("2d").getImageData(10, 10, 1, 1).data;
          return p[0] > 220 && p[1] < 80 && p[2] > 220;
        }).length;
      });
    while ((inflight > 0 || Date.now() - lastChange < 3000 || (await unpainted()) > 0) && Date.now() < deadline)
      await page.waitForTimeout(500);
    console.log(`${tag} ${label}: images ${loaded} done, ${inflight} inflight`);
  };
  await page.goto(BASE, { waitUntil: "load" });
  await page.waitForFunction(() => /[1-9]\d* items/.test(document.body.innerText), null, { timeout: 60_000, polling: 200 });
  await page.waitForLoadState("networkidle", { timeout: 180_000 });

  const pose = () =>
    page.evaluate(() => {
      const map = window.__map();
      if (!map) return "";
      return map.groups.slice(0, 40).map((g) => `${g.position.x},${g.position.y},${g.userData.image.scale.x}`).join(";");
    });
  const shoot = async (name, i) =>
    page.screenshot({ path: path.join(dir, `${name}-${tag}-${String(i).padStart(2, "0")}.png`) });
  // 16msずつ進めて最初に動いたコマをt=0とし、以後100msずつ(16ms刻み)進めて撮る
  const capture = async (name, start) => {
    await waitImages(name);
    await start();
    const before = await pose();
    let waited = 0;
    while ((await pose()) === before) {
      await page.evaluate(() => window.__step(16));
      if (++waited > 300) throw new Error(`${name}: morph did not start`);
    }
    for (let i = 0; i < MORPH_FRAMES[name]; i++) {
      await shoot(name, i);
      for (const ms of [16, 17, 17, 16, 17, 17]) await page.evaluate((d) => window.__step(d), ms);
    }
    console.log(`${tag} ${name}: started after ${waited} steps`);
  };

  await page.mouse.move(1, 1);
  await page.click(TOGGLE);
  await page.waitForFunction(() => window.__bench.readyAt > 0, null, { timeout: READY_TIMEOUT_MS, polling: 50 });
  await capture("on", async () => {});

  await page.evaluate(() => window.__unfreeze());
  await page.waitForTimeout(8000);
  await page.evaluate(approach);
  await page.waitForTimeout(4000);
  await page.evaluate(() => window.__freeze());
  await capture("zoom-out", () =>
    page.evaluate(() => {
      const { camera } = window.__map();
      const from = camera.position.clone();
      let start = null;
      const tick = (now) => {
        start ??= now;
        const t = Math.min(1, (now - start) / 1000);
        camera.position.copy(from).multiplyScalar(8 ** t);
        if (t < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }),
  ).catch((e) => console.log(e.message));

  await page.evaluate(() => window.__unfreeze());
  await page.waitForTimeout(4000);
  await page.evaluate(() => window.__freeze());
  await capture("off", () => page.click(TOGGLE));
  await context.close();
  await composeMorph(browser, dir);
}

async function composeMorph(browser, dir) {
  const read = (file) => {
    try {
      return readFileSync(path.join(dir, file)).toString("base64");
    } catch {
      return null;
    }
  };
  const context = await browser.newContext({ viewport: { width: 1280, height: 400 } });
  const page = await context.newPage();
  for (const [name, count] of Object.entries(MORPH_FRAMES)) {
    for (let from = 0, part = 1; from < count; from += 5, part++) {
      const cells = [];
      for (let i = from; i < Math.min(from + 5, count); i++) {
        for (const tag of ["main", "branch"]) {
          const data = read(`${name}-${tag}-${String(i).padStart(2, "0")}.png`);
          if (!data) continue;
          cells.push(
            `<div style="position:relative;height:400px;border:1px solid #f00;box-sizing:border-box"><img width="638" height="398" src="data:image/png;base64,${data}"><b style="position:absolute;left:4px;bottom:4px;font:bold 22px sans-serif;background:#000;color:#ff0;padding:2px 8px">${name} ${tag} t=${(i / 10).toFixed(1)}s</b></div>`,
          );
        }
      }
      if (cells.length !== Math.min(5, count - from) * 2) continue;
      await page.setContent(
        `<body style="margin:0;display:grid;grid-template-columns:640px 640px;background:#000">${cells.join("")}</body>`,
      );
      await page.screenshot({ path: path.join(dir, `sheet-${name}-${part}.png`), fullPage: true });
    }
  }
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
  if (args.burst) await burst(browser, args.burst);
  if (args.morph) await morph(browser, args.morph, args.tag ?? "branch");
  if (!args["shot-only"] && !args.shots && !args.sway && !args.burst && !args.morph) {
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
