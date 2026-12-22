// createGraphBatch を実物の three とDOMの代役で動かし、near/far の切替の「途中」を検証する。
import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { createGraphBatch } from "./graphBatch";
import { createNodeObject, getUserData, setNodeNear, warmThumbnailCache } from "./graphSprites";

// ── DOM の代役 ─────────────────────────────
// drawImage に時間がかかる状況（同期デコード）を作る
let slowDrawMs = 0;
const noopCtx = () =>
  new Proxy({} as Record<string, unknown>, {
    get: (target, prop: string) => {
      if (prop === "measureText") return (s: string) => ({ width: s.length * 20 });
      if (prop === "drawImage")
        return () => {
          const until = performance.now() + slowDrawMs;
          while (performance.now() < until);
        };
      return prop in target ? target[prop] : () => {};
    },
  });
const g = globalThis as unknown as Record<string, unknown>;
g.document = {
  createElement: () => {
    const ctx = noopCtx();
    return { width: 0, height: 0, getContext: () => ctx };
  },
};
g.Image = class {
  width = 256;
  height = 256;
  onload: () => void = () => {};
  onerror: () => void = () => {};
  private url = "";
  set src(v: string) {
    this.url = v;
    if (v.includes("hang")) return;
    queueMicrotask(() => (v.includes("fail") ? this.onerror() : this.onload()));
  }
  get src() {
    return this.url;
  }
};
g.fetch = async () => ({ ok: true, blob: async () => ({}) });
let autoDecode = false;
const pendingDecodes: Array<() => void> = [];
g.createImageBitmap = () =>
  new Promise((resolve) => {
    const done = () => resolve({ width: 128, height: 128, close() {} });
    if (autoDecode) done();
    else pendingDecodes.push(done);
  });

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
async function finishDecodes() {
  await tick();
  for (const done of pendingDecodes.splice(0)) done();
  await tick();
}

// ── グラフの代役 ───────────────────────────
type FakeNode = { __threeObj: THREE.Group; id: string };
let serial = 0;
async function makeNodes(count: number): Promise<FakeNode[]> {
  const specs = Array.from({ length: count }, () => {
    const id = `n${serial++}`;
    return { id, title: id, thumbSources: [`/t/${id}.webp`] };
  });
  warmThumbnailCache(specs);
  for (let i = 0; i <= count / 12 + 2; i++) await tick();
  return specs.map((spec, i) => {
    const group = createNodeObject(spec);
    group.position.set((i % 10) - 5, (Math.floor(i / 10) % 10) - 5, 0);
    return { __threeObj: group, id: spec.id };
  });
}

function setup(options: Parameters<typeof createGraphBatch>[1] = {}) {
  const scene = new THREE.Scene();
  let nodes: FakeNode[] = [];
  let uploads = 0;
  const domElement = new EventTarget();
  const renderer = {
    capabilities: { maxTextureSize: 4096 },
    domElement,
    initTexture() {},
    copyTextureToTexture() {
      uploads++;
    },
    getDrawingBufferSize: (v: THREE.Vector2) => v.set(1000, 1000),
  };
  const batch = createGraphBatch(
    {
      scene: () => scene,
      renderer: () => renderer as unknown as THREE.WebGLRenderer,
      graphData: () => ({ nodes, links: [] }),
    },
    options
  );
  const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 10000);
  return {
    scene,
    batch,
    domElement,
    uploads: () => uploads,
    setNodes(next: FakeNode[]) {
      for (const n of nodes) scene.remove(n.__threeObj);
      nodes = next;
      for (const n of nodes) scene.add(n.__threeObj);
    },
    frame(distance: number) {
      camera.position.z = distance;
      scene.updateMatrixWorld();
      camera.updateMatrixWorld();
      (scene.onBeforeRender as (...a: unknown[]) => void)(renderer, scene, camera);
    },
  };
}

const NEAR = 100;
const FAR = 1000;
const PLACEHOLDER_UV = 0.5 / 4096;

function meshes(scene: THREE.Scene, transparent: boolean) {
  return scene.children.filter(
    (c): c is THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial> =>
      c instanceof THREE.Mesh && c.visible && c.material.transparent === transparent
  );
}
function cardInstances(scene: THREE.Scene) {
  let total = 0;
  let placeholder = 0;
  for (const mesh of meshes(scene, false)) {
    const uv = mesh.geometry.getAttribute("iUv").array;
    for (let i = 0; i < mesh.geometry.instanceCount; i++) {
      total++;
      if (uv[i * 4] === PLACEHOLDER_UV && uv[i * 4 + 1] === PLACEHOLDER_UV) placeholder++;
    }
  }
  return { total, placeholder };
}
const labelInstances = (scene: THREE.Scene) =>
  meshes(scene, true).reduce((n, m) => n + m.geometry.instanceCount, 0);
const nearCount = (nodes: FakeNode[]) => nodes.filter((n) => getUserData(n.__threeObj).near).length;

test("アトラスのセルが無い間は near のまま残し、プレースホルダを出さない", async () => {
  autoDecode = false;
  const nodes = await makeNodes(8);
  const s = setup();
  s.setNodes(nodes);
  s.frame(NEAR);
  assert.equal(nearCount(nodes), 8);
  s.frame(FAR); // デコードが終わる前にズームアウト
  assert.equal(nearCount(nodes), 8);
  assert.equal(cardInstances(s.scene).total, 0);
  await finishDecodes();
  s.frame(FAR);
  assert.equal(nearCount(nodes), 0);
  assert.deepEqual(cardInstances(s.scene), { total: 8, placeholder: 0 });
  s.batch.dispose();
});

test("画像が読み込み済みなら、最初から遠景でもセルができるまで Sprite で描き RM にしない", async () => {
  autoDecode = false;
  const nodes = await makeNodes(8);
  const s = setup();
  s.setNodes(nodes);
  s.frame(FAR);
  assert.equal(nearCount(nodes), 8);
  assert.equal(cardInstances(s.scene).total, 0);
  await finishDecodes();
  s.frame(FAR);
  assert.deepEqual(cardInstances(s.scene), { total: 8, placeholder: 0 });
  s.batch.dispose();
});

test("読み込み中に絞り込みとズームを繰り返しても、デコードの枠が漏れない", async () => {
  autoDecode = false;
  const groups = [await makeNodes(200), await makeNodes(200), await makeNodes(200)];
  const s = setup();
  // 要求したまま二度と表示されないノードで、枠（256）を使い切る
  s.setNodes(await makeNodes(300));
  s.frame(FAR);
  await finishDecodes();
  for (let round = 0; round < 6; round++) {
    s.setNodes(groups[round % 3]);
    s.frame(FAR);
    s.frame(NEAR); // 要求後に near になる
    s.setNodes(groups[(round + 1) % 3].slice(0, 20)); // 要求後にフィルタで消える
    s.frame(FAR);
    await finishDecodes();
  }
  for (const nodes of groups) {
    s.setNodes(nodes);
    for (let i = 0; i < 4; i++) {
      s.frame(FAR);
      await finishDecodes();
    }
    s.frame(FAR);
    assert.deepEqual(cardInstances(s.scene), { total: 200, placeholder: 0 });
  }
  s.batch.dispose();
});

test("不透明度0のラベルも先に登録し、不透明度が上がった最初の描画で全部出る", async () => {
  autoDecode = true;
  const nodes = await makeNodes(30);
  const s = setup();
  s.setNodes(nodes);
  for (const n of nodes) getUserData(n.__threeObj).label.material.opacity = 0;
  s.frame(FAR);
  const after = s.uploads();
  await tick();
  s.frame(FAR);
  for (const n of nodes) getUserData(n.__threeObj).label.material.opacity = 0.4;
  s.frame(FAR);
  assert.equal(labelInstances(s.scene), 30);
  assert.ok(after >= 31, `ラベルが先に登録されていない: ${after}`); // プレースホルダ1 + ラベル30
  s.batch.dispose();
});

test("選択中のノードは、作り直されたGroupでも遠景で near のまま", async () => {
  autoDecode = true;
  const nodes = await makeNodes(3);
  let selected = "";
  const s = setup({ isSelected: (node) => (node as FakeNode).id === selected });
  selected = nodes[0].id;
  s.setNodes(nodes);
  s.frame(FAR);
  assert.equal(getUserData(nodes[0].__threeObj).near, true);
  const [other] = await makeNodes(1);
  const rebuilt = { __threeObj: other.__threeObj, id: selected };
  s.setNodes([rebuilt, nodes[1]]);
  s.frame(FAR);
  assert.equal(getUserData(rebuilt.__threeObj).near, true);
  selected = "";
  for (let i = 0; i < 3; i++) {
    await tick();
    s.frame(FAR);
  }
  assert.equal(getUserData(rebuilt.__threeObj).near, false);
  s.batch.dispose();
});

test("WebGLコンテキスト復帰でアトラスを作り直す", async () => {
  autoDecode = true;
  const nodes = await makeNodes(5);
  const s = setup();
  s.setNodes(nodes);
  s.frame(FAR);
  await tick();
  s.frame(FAR);
  const before = s.uploads();
  s.domElement.dispatchEvent(new Event("webglcontextrestored"));
  for (let i = 0; i < 3; i++) {
    s.frame(FAR);
    await tick();
  }
  s.frame(FAR);
  assert.equal(s.uploads() - before, before); // プレースホルダ・カード・ラベルを全部転送し直す
  assert.deepEqual(cardInstances(s.scene), { total: 5, placeholder: 0 });
  assert.equal(labelInstances(s.scene), 5);
  s.batch.dispose();
});

test("遠景ラベルはクラスタ見出しと奥行き順に重なる", async () => {
  autoDecode = true;
  const nodes = await makeNodes(6);
  nodes.forEach((n, i) => n.__threeObj.position.set(0, 0, i < 3 ? -200 : 200));
  const s = setup();
  const heading = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true }));
  s.scene.add(heading);
  s.setNodes(nodes);
  s.frame(FAR);
  await tick();
  s.frame(FAR);
  const labelMeshes = meshes(s.scene, true);
  assert.equal(labelMeshes.length, 2);
  assert.ok(labelMeshes.every((m) => m.renderOrder === 0));
  assert.deepEqual(
    labelMeshes.map((m) => Math.sign(m.position.z)).sort(),
    [-1, 1],
    "見出しより奥のラベルと手前のラベルは別々に奥行きソートされる"
  );
  // インスタンス座標＋Meshの位置が元のワールド座標に一致する
  for (const mesh of labelMeshes) {
    const pos = mesh.geometry.getAttribute("iPos").array;
    for (let i = 0; i < mesh.geometry.instanceCount; i++) {
      assert.ok(Math.abs(Math.abs(pos[i * 3 + 2] + mesh.position.z) - 200) < 1e-3);
    }
  }
  s.batch.dispose();
});

test("読み込み中の遠景ノードは RM、失敗確定も RM のまま", async () => {
  autoDecode = true;
  const nodes = ["/t/hang-far.webp", "/t/fail-far.webp"].map((url) => ({
    __threeObj: createNodeObject({ id: url, title: url, thumbSources: [url] }),
    id: url,
  }));
  const s = setup();
  s.setNodes(nodes);
  for (let i = 0; i < 4; i++) {
    s.frame(FAR);
    assert.deepEqual(cardInstances(s.scene), { total: 2, placeholder: 2 });
    await tick();
  }
  s.batch.dispose();
});

test("読み込み中の近距離Spriteは main と同じく RM を表示する", () => {
  const group = createNodeObject({ id: "h", title: "h", thumbSources: ["/t/hang-near.webp"] });
  setNodeNear(group, true);
  assert.equal(getUserData(group).image.visible, true);
  assert.equal(getUserData(group).image.material.visible, true);
});

test("読み込み済みでセルが無い大きいノードは、時間の上限を超えてもすぐSpriteにする", async () => {
  autoDecode = false;
  const nodes = await makeNodes(8);
  const s = setup();
  s.setNodes(nodes);
  slowDrawMs = 6;
  try {
    s.frame(NEAR);
  } finally {
    slowDrawMs = 0;
  }
  assert.equal(nearCount(nodes), 8);
  await finishDecodes();
  s.batch.dispose();
});
