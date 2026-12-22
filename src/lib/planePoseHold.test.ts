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

// ON 中の絞り込み解除で増えたノードや、rect が無くて置かれなかったノードは原点に残さない
test("ポーズ中に追加されたノードはレイアウト位置に置き、置済みのノードは動かさない", async () => {
  (globalThis as unknown as { window: unknown }).window = globalThis;
  const { default: ThreeForceGraph } = await import("three-forcegraph");
  const phase = { current: "idle" };
  const graph = new ThreeForceGraph();
  holdPosedPositions(graph, phase);
  const objects = new Map<string, THREE.Group>();
  const a = { id: "a" };
  graph
    .nodeThreeObject((node) => {
      const group = new THREE.Group();
      objects.set((node as { id: string }).id, group);
      return group;
    })
    .warmupTicks(1)
    .cooldownTicks(0)
    .graphData({ nodes: [a], links: [] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  graph.tickFrame();
  phase.current = "posed";
  objects.get("a")!.position.set(1, 2, 3);
  const b: { id: string; x?: number; y?: number; z?: number } = { id: "b" };
  graph.graphData({ nodes: [a, b], links: [] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  graph.tickFrame();
  assert.deepEqual(objects.get("a")!.position.toArray(), [1, 2, 3]);
  assert.notDeepEqual(objects.get("b")!.position.toArray(), [0, 0, 0]);
  assert.deepEqual(objects.get("b")!.position.toArray(), [b.x, b.y, b.z]);
});

// cooldownTicks が0でないとシミュレーションが回り続け、追加ノードの座標も毎 tick 変わる
test("ポーズ中に追加されたノードは、ポーズが解けるまで毎 tick レイアウト位置に追従する", async () => {
  (globalThis as unknown as { window: unknown }).window = globalThis;
  const { default: ThreeForceGraph } = await import("three-forcegraph");
  const phase = { current: "idle" };
  const graph = new ThreeForceGraph();
  holdPosedPositions(graph, phase);
  const objects = new Map<string, THREE.Group>();
  const a = { id: "a" };
  graph
    .nodeThreeObject((node) => {
      const group = new THREE.Group();
      objects.set((node as { id: string }).id, group);
      return group;
    })
    .warmupTicks(1)
    .cooldownTicks(100)
    .graphData({ nodes: [a], links: [] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  graph.tickFrame();
  phase.current = "posed";
  objects.get("a")!.position.set(1, 2, 3);
  const b: { id: string; x?: number; y?: number; z?: number } = { id: "b" };
  graph.graphData({ nodes: [a, b], links: [] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const seen = new Set<string>();
  for (let i = 0; i < 5; i++) {
    graph.tickFrame();
    assert.deepEqual(objects.get("b")!.position.toArray(), [b.x, b.y, b.z]);
    seen.add(`${b.x},${b.y},${b.z}`);
  }
  assert.ok(seen.size > 1, "前提: レイアウトが動いている");
  assert.deepEqual(objects.get("a")!.position.toArray(), [1, 2, 3]);
  // ポーズ側が置き直した後は上書きしない
  objects.get("b")!.position.set(4, 5, 6);
  graph.tickFrame();
  assert.deepEqual(objects.get("b")!.position.toArray(), [4, 5, 6]);
});

// linkVisibility の切替はエンジン再開を次のタスクへ遅らせるので、座標の上書きは
// モーフ開始後にも届く。その時点の自前トゥイーン座標を失ってはいけない
for (const morphing of ["toLayout", "toPlane"]) {
  test(`モーフ中(${morphing})は、遅れて届くエンジン再開でトゥイーン座標が上書きされない`, async () => {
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
      .graphData({ nodes: [{ id: "a" }], links: [] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    graph.tickFrame();
    phase.current = morphing;
    group.position.set(1, 2, 3);
    graph.resetCountdown();
    graph.tickFrame();
    assert.deepEqual(group.position.toArray(), [1, 2, 3]);
  });
}
