// createGraphBatch を実物の three とDOMの代役で動かし、near/far の切替の「途中」を検証する。
import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { createGraphBatch } from "./graphBatch";
import { createNodeObject, getUserData, setNodeHover, setNodeNear, warmThumbnailCache } from "./graphSprites";

// ── DOM の代役 ─────────────────────────────
// drawImage に時間がかかる状況（同期デコード）を作る
let slowDrawMs = 0;
// canvas の生成と drawImage の回数
let canvasCreated = 0;
let drawCalls = 0;
const busy = (ms: number) => {
  const until = performance.now() + ms;
  while (performance.now() < until);
};
const noopCtx = () =>
  new Proxy({} as Record<string, unknown>, {
    get: (target, prop: string) => {
      if (prop === "measureText") return (s: string) => ({ width: s.length * 20 });
      if (prop === "drawImage")
        return () => {
          drawCalls++;
          busy(slowDrawMs);
        };
      return prop in target ? target[prop] : () => {};
    },
  });
const g = globalThis as unknown as Record<string, unknown>;
g.document = {
  createElement: () => {
    canvasCreated++;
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
  let links: object[] = [];
  let linksVisible = true;
  let uploads = 0;
  const inits: THREE.Texture[] = [];
  let slowInitMs = 0;
  const domElement = new EventTarget();
  const renderer = {
    capabilities: { maxTextureSize: 4096 },
    domElement,
    initTexture(texture: THREE.Texture) {
      if (!(texture instanceof THREE.CanvasTexture)) return; // アトラスの確保は数えない
      inits.push(texture);
      busy(slowInitMs);
    },
    copyTextureToTexture() {
      uploads++;
    },
    getDrawingBufferSize: (v: THREE.Vector2) => v.set(1000, 1000),
  };
  const batch = createGraphBatch(
    {
      scene: () => scene,
      renderer: () => renderer as unknown as THREE.WebGLRenderer,
      graphData: () => ({ nodes, links }),
      linkVisibility: () => linksVisible,
    },
    options
  );
  const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 10000);
  return {
    scene,
    batch,
    domElement,
    uploads: () => uploads,
    inits,
    slowInit(ms: number) {
      slowInitMs = ms;
    },
    setNodes(next: FakeNode[]) {
      for (const n of nodes) scene.remove(n.__threeObj);
      nodes = next;
      for (const n of nodes) scene.add(n.__threeObj);
    },
    // ライブラリの再構築前の状態を作る(シーンには触らない)
    setData(nextNodes: FakeNode[], nextLinks: object[], visible = true) {
      nodes = nextNodes;
      links = nextLinks;
      linksVisible = visible;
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

const maps = (node: FakeNode) => {
  const { image, label } = getUserData(node.__threeObj);
  return [image.material.map, label.material.map];
};

test("近景用テクスチャはノード生成時に作り、near/far の切替では作り直さない", async () => {
  autoDecode = true;
  const nodes = await makeNodes(8);
  const created = nodes.map(maps);
  assert.ok(created.flat().every(Boolean), "生成時にテクスチャがある");
  const s = setup();
  s.setNodes(nodes);
  for (let i = 0; i < 3; i++) {
    s.frame(FAR);
    await tick();
  }
  assert.equal(nearCount(nodes), 0);
  const versions = created.flat().map((t) => t!.version);
  canvasCreated = 0;
  drawCalls = 0;
  for (const distance of [NEAR, FAR, NEAR]) s.frame(distance);
  assert.equal(nearCount(nodes), 8);
  assert.equal(canvasCreated, 0);
  assert.equal(drawCalls, 0);
  nodes.forEach((n, i) => maps(n).forEach((t, k) => assert.equal(t, created[i][k])));
  assert.deepEqual(created.flat().map((t) => t!.version), versions);
  s.batch.dispose();
});

test("遠景ノードのテクスチャは、大きく映る順に1フレーム4ms以内で少しずつGPUへ送る", async () => {
  autoDecode = true;
  const nodes = await makeNodes(6);
  nodes.forEach((n, i) => n.__threeObj.position.set(0, 0, i * 40)); // 後ろの番号ほど手前
  const s = setup();
  s.setNodes(nodes);
  s.slowInit(6);
  s.frame(FAR);
  assert.equal(nearCount(nodes), 6); // セルが無い間は Sprite（three が描画時に送る）
  assert.equal(s.inits.length, 0);
  await tick();
  s.frame(FAR);
  assert.equal(nearCount(nodes), 0);
  assert.equal(s.inits.length, 1);
  assert.equal(s.inits[0], maps(nodes[5])[0]);
  s.slowInit(0);
  s.frame(FAR);
  s.frame(FAR);
  assert.equal(s.inits.length, 12);
  assert.equal(new Set(s.inits).size, 12, "同じものを送り直さない");
  s.batch.dispose();
});

test("カメラ移動中はGPUへ0件送り、静止してから約200msで送る", async () => {
  autoDecode = true;
  const nodes = await makeNodes(6);
  const s = setup();
  s.setNodes(nodes);
  s.frame(FAR);
  await tick();
  for (let i = 1; i <= 4; i++) s.frame(FAR + i * 10);
  assert.equal(nearCount(nodes), 0, "前提: 遠景になっている");
  assert.equal(s.inits.length, 0);
  s.frame(FAR + 40); // 止まった直後はまだ送らない
  assert.equal(s.inits.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 250));
  s.frame(FAR + 40);
  assert.ok(s.inits.length > 0);
  s.batch.dispose();
});

test("モーフ中はGPUへ送らず、終わってから送る", async () => {
  autoDecode = true;
  const nodes = await makeNodes(6);
  let morphing = true;
  const s = setup({ isMorphing: () => morphing });
  s.setNodes(nodes);
  s.frame(FAR);
  await tick();
  s.frame(FAR);
  s.frame(FAR);
  assert.equal(s.inits.length, 0);
  morphing = false;
  await new Promise((resolve) => setTimeout(resolve, 250));
  s.frame(FAR);
  assert.ok(s.inits.length > 0);
  s.batch.dispose();
});

test("GPUへ送る順は、画面内が先で、その中は大きく映る順", async () => {
  autoDecode = true;
  const nodes = await makeNodes(3);
  nodes[0].__threeObj.position.set(5000, 0, 500); // 画面外だが手前で大きい
  nodes[1].__threeObj.position.set(0, 0, 0);
  nodes[2].__threeObj.position.set(0, 0, 200);
  let morphing = true; // 全ノードが遠景の候補にそろってから送り始める
  const s = setup({ isMorphing: () => morphing });
  s.setNodes(nodes);
  s.slowInit(6);
  s.frame(FAR);
  await tick();
  s.frame(FAR);
  morphing = false;
  await new Promise((resolve) => setTimeout(resolve, 250));
  s.frame(FAR);
  assert.equal(s.inits[0], maps(nodes[2])[0]);
  s.batch.dispose();
});

test("__threeObj や __lineObj が付くまでは、前のフレームのバッチを描き続ける", async () => {
  autoDecode = true;
  const nodes = await makeNodes(4);
  const s = setup();
  const makeLink = () => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 1, 1]), 3));
    const line = new THREE.Line(geometry, new THREE.LineBasicMaterial());
    s.scene.add(line);
    return { __lineObj: line };
  };
  const lines = () => s.scene.children.find((c): c is THREE.LineSegments => c instanceof THREE.LineSegments)!;
  s.setNodes(nodes);
  s.setData(nodes, [makeLink(), makeLink()]);
  s.frame(FAR);
  await tick();
  s.frame(FAR);
  assert.deepEqual(cardInstances(s.scene), { total: 4, placeholder: 0 });
  const labelsBefore = labelInstances(s.scene);
  assert.equal(lines().geometry.drawRange.count, 4);

  s.setData([{ id: "new" } as unknown as FakeNode, nodes[0]], [{}]);
  s.frame(FAR);
  assert.deepEqual(cardInstances(s.scene), { total: 4, placeholder: 0 });
  assert.equal(labelInstances(s.scene), labelsBefore);
  assert.ok(lines().visible);
  assert.equal(lines().geometry.drawRange.count, 4);

  s.setData(nodes, [{}]); // ノードは再利用され、線だけ作り直し待ち
  s.frame(FAR);
  assert.ok(lines().visible);
  assert.equal(lines().geometry.drawRange.count, 4);

  s.setData(nodes, [{}], false); // linkVisibility(false) は待たずに消す
  s.frame(FAR);
  assert.equal(lines().visible, false);
  s.batch.dispose();
});

test("読み込み中の画像テクスチャはGPUへ先送りしない", () => {
  const node = {
    __threeObj: createNodeObject({ id: "hi", title: "hi", thumbSources: ["/t/hang-init.webp"] }),
    id: "hi",
  };
  const s = setup();
  s.setNodes([node]);
  s.frame(FAR);
  s.frame(FAR);
  assert.equal(s.inits.length, 1); // ラベルだけ
  assert.equal(s.inits[0], maps(node)[1]);
  s.batch.dispose();
});

test("アトラスへの登録は1フレーム4msの枠で打ち切る", async () => {
  autoDecode = false;
  const nodes = await makeNodes(8);
  const s = setup();
  s.setNodes(nodes);
  s.frame(FAR);
  await finishDecodes();
  const before = s.uploads();
  slowDrawMs = 5;
  try {
    s.frame(FAR);
  } finally {
    slowDrawMs = 0;
  }
  assert.equal(s.uploads() - before, 1);
  s.batch.dispose();
});

test("近景の画像は不透明として描き（奥の遠景ラベルに上書きされない）、ホバー中だけ前面化する", () => {
  const group = createNodeObject({ id: "o", title: "o", thumbSources: ["/t/o.webp"] });
  const { image } = getUserData(group);
  const opaque = () => {
    assert.equal(image.material.transparent, false);
    assert.equal(image.material.depthWrite, true);
    assert.equal(image.material.depthTest, true);
  };
  opaque();
  setNodeHover(group, true);
  // 不透明の物より後に描くため、ホバー中は半透明パスに入れる
  assert.equal(image.material.transparent, true);
  assert.equal(image.material.depthTest, false);
  assert.equal(image.renderOrder, 1);
  setNodeHover(group, false);
  opaque();
});

test("2000件でも、near/far を切り替える1フレームでは canvas を作らず上限内に収まる", async () => {
  autoDecode = true;
  const nodes = await makeNodes(2000);
  const s = setup();
  s.setNodes(nodes);
  for (let i = 0; i < 400 && (i === 0 || nearCount(nodes) > 0); i++) {
    s.frame(FAR);
    await tick();
  }
  assert.equal(nearCount(nodes), 0);
  canvasCreated = 0;
  drawCalls = 0;
  const times = [NEAR, FAR].map((distance) => {
    const start = performance.now();
    s.frame(distance);
    return performance.now() - start;
  });
  assert.equal(canvasCreated, 0);
  assert.equal(drawCalls, 0);
  assert.ok(Math.max(...times) < 100, `切替1フレームが長い: ${times.join(", ")}ms`);
  s.batch.dispose();
});
