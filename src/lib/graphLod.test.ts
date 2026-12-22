// 3Dマップの LOD 判定・アトラス割当・インスタンス属性書き込み（純関数）のテスト。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LOD_ENTER_PX,
  LOD_EXIT_PX,
  screenSizePx,
  isInView,
  nextNear,
  gridSlot,
  createShelfPacker,
  writeUvRect,
  writeInstance,
  createInstanceArrays,
  createTimeBudget,
  createDecodeQueue,
  coverSize,
  createRetainCache,
  depthSegments,
} from "./graphLod";

test("時間予算は渡した処理の時間だけを数える（呼び出しの合間の時間は含めない）", () => {
  let now = 0;
  const budget = createTimeBudget(8, () => now);
  const work = () => {
    now += 3;
  };
  budget.reset();
  now += 100; // ノード走査などの予算外の時間
  assert.equal(budget.available(), true);
  budget.run(work);
  now += 100;
  budget.run(work);
  assert.equal(budget.available(), true);
  budget.run(work);
  assert.equal(budget.available(), false);
  budget.reset();
  assert.equal(budget.available(), true);
});

test("screenSizePx: 画角いっぱいの大きさは画面高さと同じ", () => {
  const depth = 100;
  const visibleH = 2 * depth * Math.tan((50 * Math.PI) / 360);
  assert.ok(Math.abs(screenSizePx(visibleH, depth, 900, 50) - 900) < 1e-9);
  assert.ok(Math.abs(screenSizePx(visibleH / 2, depth, 900, 50) - 450) < 1e-9);
});

test("screenSizePx: カメラ後方・距離0は0", () => {
  assert.equal(screenSizePx(16, 0, 900, 50), 0);
  assert.equal(screenSizePx(16, -5, 900, 50), 0);
});

test("isInView: ビュー空間（-zが前方）で視錐台の内外を判定する", () => {
  assert.equal(isInView(0, 0, -100, 8, 50, 1.6), true);
  assert.equal(isInView(0, 0, 100, 8, 50, 1.6), false, "後方");
  const halfH = 100 * Math.tan((50 * Math.PI) / 360);
  assert.equal(isInView(0, halfH + 7, -100, 8, 50, 1.6), true, "端にかかる");
  assert.equal(isInView(0, halfH + 9, -100, 8, 50, 1.6), false);
  assert.equal(isInView(halfH * 1.6 + 7, 0, -100, 8, 50, 1.6), true);
  assert.equal(isInView(-(halfH * 1.6 + 9), 0, -100, 8, 50, 1.6), false);
});

test("nextNear: ヒステリシスで境目を往復してもちらつかない", () => {
  assert.ok(LOD_EXIT_PX < LOD_ENTER_PX);
  const mid = (LOD_ENTER_PX + LOD_EXIT_PX) / 2;
  assert.equal(nextNear(false, mid, true, false), false);
  assert.equal(nextNear(true, mid, true, false), true);
  assert.equal(nextNear(false, LOD_ENTER_PX, true, false), true);
  assert.equal(nextNear(true, LOD_EXIT_PX - 0.1, true, false), false);
});

test("nextNear: 画面外は far、ホバー/選択は常に near", () => {
  assert.equal(nextNear(true, 1000, false, false), false);
  assert.equal(nextNear(false, 0, false, true), true);
});

test("gridSlot: ページ内を左上から順に埋める", () => {
  assert.deepEqual(gridSlot(0, 4096, 128), { page: 0, x: 0, y: 0 });
  assert.deepEqual(gridSlot(31, 4096, 128), { page: 0, x: 3968, y: 0 });
  assert.deepEqual(gridSlot(32, 4096, 128), { page: 0, x: 0, y: 128 });
  assert.deepEqual(gridSlot(1024, 4096, 128), { page: 1, x: 0, y: 0 });
});

test("createShelfPacker: 可変幅を行詰めし、重ならない", () => {
  const p = createShelfPacker(256, 24);
  const slots = [] as Array<{ page: number; x: number; y: number; w: number }>;
  for (let i = 0; i < 200; i++) {
    const w = 30 + ((i * 37) % 120);
    slots.push({ ...p.place(w), w });
  }
  for (const s of slots) {
    assert.ok(s.x >= 0 && s.x + s.w <= 256);
    assert.ok(s.y >= 0 && s.y + 24 <= 256);
  }
  for (let i = 0; i < slots.length; i++) {
    for (let j = i + 1; j < slots.length; j++) {
      const a = slots[i];
      const b = slots[j];
      if (a.page !== b.page || a.y !== b.y) continue;
      assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x, `${i} と ${j} が重なる`);
    }
  }
  assert.ok(slots.at(-1)!.page > 0, "複数ページに分かれる");
});

test("writeUvRect: 半テクセル内側の [u0, v0, du, dv]", () => {
  const out = new Float32Array(8);
  writeUvRect(out, 4, 128, 256, 128, 64, 1024);
  assert.deepEqual(Array.from(out.slice(4)), [128.5 / 1024, 256.5 / 1024, 127 / 1024, 63 / 1024]);
});

test("writeInstance: i番目の位置に属性を書く", () => {
  const a = createInstanceArrays(3);
  const uv = new Float32Array([0, 0, 0, 0, 0.5, 0.25, 0.125, 0.0625]);
  writeInstance(a, 1, 1, 2, 3, 16, 8, uv, 4, 0.75);
  assert.deepEqual(Array.from(a.pos), [0, 0, 0, 1, 2, 3, 0, 0, 0]);
  assert.deepEqual(Array.from(a.scale), [0, 0, 16, 8, 0, 0]);
  assert.deepEqual(Array.from(a.uv.slice(4, 8)), [0.5, 0.25, 0.125, 0.0625]);
  assert.deepEqual(Array.from(a.alpha), [0, 0.75, 0]);
});

test("縮小デコードの寸法は枠を覆う大きさで縦横比を保つ", () => {
  assert.deepEqual(coverSize(480, 300, 128, 80), [128, 80]);
  assert.deepEqual(coverSize(480, 480, 128, 80), [128, 128]);
  assert.deepEqual(coverSize(1000, 100, 128, 80), [800, 80]);
});

test("デコード待ち行列は同時数を超えず、同じキーを二重に走らせず、結果は1回だけ取り出せる", async () => {
  const started: string[] = [];
  const done = new Map<string, (v: string) => void>();
  const queue = createDecodeQueue<string, string>(2, (source) => {
    started.push(source);
    return new Promise((resolve) => done.set(source, resolve));
  });
  queue.request("a", "A");
  queue.request("a", "A");
  queue.request("b", "B");
  queue.request("c", "C"); // 枠が無いので受け付けない（次のフレームで再要求される）
  assert.deepEqual(started, ["A", "B"]);
  assert.equal(queue.take("a"), undefined);
  done.get("A")!("bitmapA");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(queue.take("a"), "bitmapA");
  assert.equal(queue.take("a"), undefined);
  queue.request("c", "C");
  assert.deepEqual(started, ["A", "B", "C"]);
});

test("デコードに失敗したら元の画像を返し、破棄後に届いた結果は解放する", async () => {
  const released: string[] = [];
  let resolveLate: (v: string) => void = () => {};
  const queue = createDecodeQueue<string, string>(
    4,
    (source) =>
      source === "bad" ? Promise.reject(new Error("x")) : new Promise((resolve) => (resolveLate = resolve)),
    (v) => released.push(v)
  );
  queue.request("x", "bad");
  queue.request("y", "Y");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(queue.take("x"), "bad");
  queue.dispose();
  resolveLate("late");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(released, ["late"]);
});
test("isInView: near のノードは少し画面外に出ても視野内扱い（画面端の作り直しを防ぐ）", () => {
  const depth = 100;
  const edge = depth * Math.tan((75 * Math.PI) / 360);
  assert.equal(isInView(edge * 1.1, 0, -depth, 0, 75, 1), false);
  assert.equal(isInView(edge * 1.1, 0, -depth, 0, 75, 1, true), true);
  assert.equal(isInView(edge * 1.5, 0, -depth, 0, 75, 1, true), false);
});

test("デコードが終わった時点で枠が空き、結果は takeAny で取り出せる", async () => {
  const started: string[] = [];
  const queue = createDecodeQueue<string, string>(2, async (source) => {
    started.push(source);
    return source.toLowerCase();
  });
  queue.request("a", "A");
  queue.request("b", "B");
  await new Promise((r) => setTimeout(r, 0));
  queue.request("c", "C"); // a,b を誰も take していなくても受け付ける
  queue.request("a", "A"); // 結果が残っているキーは二重に要求しない
  assert.deepEqual(started, ["A", "B", "C"]);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(queue.takeAny(), { key: "a", value: "a" });
  assert.deepEqual(queue.takeAny(), { key: "b", value: "b" });
  assert.deepEqual(queue.takeAny(), { key: "c", value: "c" });
  assert.equal(queue.takeAny(), undefined);
});

test("createRetainCache: 上限を超えた古いものから解放し、revive したものは解放しない", () => {
  const released: string[] = [];
  const cache = createRetainCache<string>(2, (v) => released.push(v));
  cache.keep("a");
  cache.keep("b");
  assert.equal(cache.revive("a"), true);
  assert.equal(cache.revive("a"), false);
  cache.keep("c");
  cache.keep("d");
  assert.deepEqual(released, ["b"]);
  cache.clear();
  assert.deepEqual(released, ["b", "c", "d"]);
});

test("depthSegments: 奥から順の深度を、間に挟まる物の深度で区切る", () => {
  assert.deepEqual(depthSegments([90, 80, 40, 10], [50, 20]), [[0, 2], [2, 3], [3, 4]]);
  assert.deepEqual(depthSegments([90, 80], []), [[0, 2]]);
  assert.deepEqual(depthSegments([90, 80], [200, 100, 5]), [[0, 2]]);
  assert.deepEqual(depthSegments([], [50]), []);
});
