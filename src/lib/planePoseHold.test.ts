// 実物の three-forcegraph で、onEngineStop 内で置いた平面ポーズが最初の描画まで残ることを確かめる。
import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { holdPosedPositions } from "./planePose";

test("ポーズ中は、エンジン停止直後の座標上書きでポーズが失われない", async () => {
  // three-forcegraph は読み込み時に window を参照する
  (globalThis as unknown as { window: unknown }).window = globalThis;
  const { default: ThreeForceGraph } = await import("three-forcegraph");
  const phase = { current: "idle" };
  const group = new THREE.Group();
  const graph = new ThreeForceGraph();
  holdPosedPositions(graph, phase);
  graph
    .nodeThreeObject(() => group)
    .warmupTicks(1)
    .cooldownTicks(0)
    .onEngineStop(() => {
      phase.current = "posed";
      group.position.set(1, 2, 3);
    })
    .graphData({ nodes: [{ id: "a" }], links: [] });
  return new Promise<void>((resolve) => {
    setTimeout(() => {
      graph.tickFrame();
      assert.deepEqual(group.position.toArray(), [1, 2, 3]);
      phase.current = "idle";
      graph.onEngineStop(() => {}); // 再停止でポーズを置き直さないようにする
      graph.resetCountdown();
      graph.tickFrame();
      assert.notDeepEqual(group.position.toArray(), [1, 2, 3], "ポーズ解除後はライブラリが座標を更新する");
      resolve();
    }, 50);
  });
});
