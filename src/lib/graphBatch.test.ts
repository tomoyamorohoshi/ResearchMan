import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three";
import { createLinkBatch } from "./graphBatch";

test("まとめたリンク線は元の線の描画順を引き継ぐ（ホバー中ノードより後に描く）", () => {
  const scene = new THREE.Scene();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 1, 1]), 3));
  const line = new THREE.Line(geometry, new THREE.LineBasicMaterial({ transparent: true, opacity: 0.2 }));
  line.renderOrder = 10; // three-forcegraphが付ける値
  scene.add(line);

  const batch = createLinkBatch(scene);
  batch.update([{ __lineObj: line }]);

  const merged = scene.children.find((o) => (o as THREE.LineSegments).isLineSegments)!;
  assert.equal(merged.renderOrder, 10);
  assert.equal(line.visible, false);
  batch.dispose();
  assert.equal(scene.children.includes(merged), false);
});
