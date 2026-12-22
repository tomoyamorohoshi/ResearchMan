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
} from "./graphLod";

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
