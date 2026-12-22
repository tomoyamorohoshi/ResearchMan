// 3Dマップのまとめ描画。client専用（Graph3DViewからのみimport）。
//
// 画面上で小さいノード（far）はSpriteを出さず、アトラス化したテクスチャを
// カメラ正対のインスタンス描画でまとめて描く。リンク線も1本のLineSegmentsにまとめる。
// 毎フレーム scene.onBeforeRender で各Group（位置・画像スケール・ラベル位置と不透明度）から
// 属性を書き直すので、Graph3DView側の整列/モーフ/揺れ/ホバーは従来のコードのまま反映される。
//
// ここで作るアトラス・Mesh・Materialは3d-force-graphの管理外（scene直下）なので、
// ライブラリにdisposeされない。解放は dispose() で行う。
import * as THREE from "three";
import {
  createInstanceArrays,
  createShelfPacker,
  createTimeBudget,
  createDecodeQueue,
  coverSize,
  depthSegments,
  gridSlot,
  isInView,
  nextNear,
  screenSizePx,
  writeInstance,
  writeUvRect,
  type InstanceArrays,
} from "./graphLod";
import {
  CARD_W,
  IMG_H,
  SPRITE_W,
  drawCard,
  drawLabelCanvas,
  getCachedThumbnail,
  getUserData,
  setNodeNear,
  setNodePinned,
} from "./graphSprites";

const PAGE_SIZE = 4096;
const CARD_CELL = 128;
const LABEL_SCALE = 0.25; // ラベルcanvas(高さ96px)に対する縮小率
const LABEL_ROW_H = 24;
const UPLOAD_BUDGET_MS = 4; // 初回以降、1フレームでアトラス更新・Sprite用テクスチャのGPU転送に各々使う時間
const DECODE_LIMIT = 256; // 同時にデコードするサムネの数
const CAMERA_SETTLE_MS = 200; // カメラ・モーフが止まってからGPU先送りを再開するまで
// 毎秒の回転量(rad)・移動量(原点距離比)がこれを超えたら操作中。常時の自動回転(約0.035)は静止とみなす
const CAMERA_MOVING_RATE = 0.2;

// 読み込み済み<img>をそのまま描くと、描画時にメインスレッドで同期デコードされる（1枚約10ms）。
// HTTPキャッシュのBlobから作るImageBitmapは、別スレッドでデコード＋縮小される。
async function decodeForCell(img: HTMLImageElement): Promise<ImageBitmap> {
  const res = await fetch(img.src, { cache: "force-cache" });
  if (!res.ok) throw new Error(`failed to fetch ${img.src}`);
  const [w, h] = coverSize(img.width, img.height, CARD_CELL, (CARD_CELL * IMG_H) / CARD_W);
  return createImageBitmap(await res.blob(), { resizeWidth: w, resizeHeight: h, resizeQuality: "high" });
}

type Graph = {
  scene(): THREE.Scene;
  renderer(): THREE.WebGLRenderer;
  graphData(): { nodes: object[]; links: object[] };
  linkVisibility?(): unknown;
};

type Entry = { page: number; uv: Float32Array };
type FarLabel = { depth: number; x: number; y: number; z: number; sx: number; sy: number; entry: Entry; alpha: number };
type LabelPage = { texture: THREE.DataTexture; segments: PageMesh[] };

const vertexShader = /* glsl */ `
attribute vec3 iPos;
attribute vec2 iScale;
attribute vec4 iUv;
attribute float iAlpha;
varying vec2 vUv;
varying float vAlpha;
void main() {
  vec4 mvPosition = modelViewMatrix * vec4(iPos, 1.0);
  mvPosition.xy += position.xy * iScale;
  gl_Position = projectionMatrix * mvPosition;
  vUv = iUv.xy + vec2(uv.x, 1.0 - uv.y) * iUv.zw;
  vAlpha = iAlpha;
}
`;

const fragmentShader = /* glsl */ `
uniform sampler2D atlas;
varying vec2 vUv;
varying float vAlpha;
void main() {
  vec4 c = texture2D(atlas, vUv);
  gl_FragColor = vec4(c.rgb, c.a * vAlpha);
  #include <colorspace_fragment>
}
`;

function createAtlasTexture(renderer: THREE.WebGLRenderer, size: number): THREE.DataTexture {
  const texture = new THREE.DataTexture(null, size, size);
  texture.source.dataReady = false; // 領域の確保だけして中身は転送しない
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  renderer.initTexture(texture);
  return texture;
}

/** 1ページ（1テクスチャ）ぶんのインスタンス描画。 */
function createPageMesh(texture: THREE.Texture, transparent: boolean) {
  const material = new THREE.ShaderMaterial({
    uniforms: { atlas: { value: texture } },
    vertexShader,
    fragmentShader,
    transparent,
    depthWrite: !transparent,
  });
  const quad = new THREE.PlaneGeometry(1, 1);
  const mesh = new THREE.Mesh(new THREE.InstancedBufferGeometry(), material);
  mesh.frustumCulled = false;

  let arrays: InstanceArrays = createInstanceArrays(0);
  let capacity = 0;
  let count = 0;

  function reserve(n: number) {
    if (n <= capacity) return;
    capacity = n;
    arrays = createInstanceArrays(n);
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.index = quad.index;
    geometry.setAttribute("position", quad.getAttribute("position"));
    geometry.setAttribute("uv", quad.getAttribute("uv"));
    const add = (name: string, array: Float32Array, size: number) =>
      geometry.setAttribute(
        name,
        new THREE.InstancedBufferAttribute(array, size).setUsage(THREE.DynamicDrawUsage)
      );
    add("iPos", arrays.pos, 3);
    add("iScale", arrays.scale, 2);
    add("iUv", arrays.uv, 4);
    add("iAlpha", arrays.alpha, 1);
    mesh.geometry.dispose();
    mesh.geometry = geometry;
  }

  return {
    mesh,
    begin(n: number) {
      reserve(n);
      count = 0;
    },
    push(x: number, y: number, z: number, sx: number, sy: number, uv: Float32Array, alpha: number) {
      writeInstance(arrays, count++, x, y, z, sx, sy, uv, 0, alpha);
    },
    end() {
      const geometry = mesh.geometry as THREE.InstancedBufferGeometry;
      geometry.instanceCount = count;
      mesh.visible = count > 0;
      if (count === 0) return;
      for (const name of ["iPos", "iScale", "iUv", "iAlpha"]) {
        geometry.getAttribute(name).needsUpdate = true;
      }
    },
    dispose() {
      mesh.geometry.dispose();
      material.dispose();
      quad.dispose(); // テクスチャは複数のMeshで共有するので呼び出し側が解放する
    },
  };
}

type PageMesh = ReturnType<typeof createPageMesh>;

/** リンク線をまとめる。元の THREE.Line は座標の供給元として残し、描画だけ止める。 */
export function createLinkBatch(scene: THREE.Scene) {
  let lines: THREE.LineSegments<THREE.BufferGeometry, THREE.Material> | null = null;
  let positions = new Float32Array(0);

  return {
    update(links: object[]) {
      let n = 0;
      for (const link of links) {
        const obj = (link as { __lineObj?: THREE.Line }).__lineObj;
        // linkVisibility(false) の時はライブラリがシーンから外すので parent が無い
        if (!obj || !obj.parent) continue;
        const src = obj.geometry.getAttribute("position");
        if (!src || src.array.length !== 6) continue;
        obj.visible = false;
        if (!lines) {
          lines = new THREE.LineSegments(
            new THREE.BufferGeometry(),
            (obj.material as THREE.Material).clone()
          );
          lines.frustumCulled = false;
          lines.renderOrder = obj.renderOrder; // ライブラリは線をノードより後に描く
          lines.raycast = () => {};
          scene.add(lines);
        }
        if (positions.length < (n + 1) * 6) {
          const next = new Float32Array(Math.max(links.length, n + 1) * 6);
          next.set(positions);
          positions = next;
          lines.geometry.dispose();
          lines.geometry = new THREE.BufferGeometry();
        }
        positions.set(src.array as Float32Array, n * 6);
        n++;
      }
      if (!lines) return;
      const geometry = lines.geometry;
      const attr = geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
      if (!attr) {
        geometry.setAttribute(
          "position",
          new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage)
        );
      } else {
        attr.needsUpdate = true;
      }
      geometry.setDrawRange(0, n * 2);
      lines.visible = n > 0;
    },
    dispose() {
      if (!lines) return;
      scene.remove(lines);
      lines.geometry.dispose();
      lines.material.dispose();
    },
  };
}

export function createGraphBatch(
  graph: Graph,
  { isSelected, isMorphing }: { isSelected?: (node: object) => boolean; isMorphing?: () => boolean } = {}
) {
  const scene = graph.scene();
  const renderer = graph.renderer();
  const pageSize = Math.min(PAGE_SIZE, renderer.capabilities.maxTextureSize);

  const cardPages: PageMesh[] = [];
  const labelPages: LabelPage[] = [];
  const cards = new Map<string, Entry>(); // thumbKey → セル
  const labels = new Map<string, Entry>(); // タイトル → セル
  let labelPacker = createShelfPacker(pageSize, LABEL_ROW_H);
  const links = createLinkBatch(scene);

  // アトラスへの部分転送に使う作業用canvas
  const cardCanvas = document.createElement("canvas");
  cardCanvas.width = CARD_CELL;
  cardCanvas.height = CARD_CELL;
  // willReadFrequently: 転送元なのでCPU側のcanvasにする
  const cardCtx = cardCanvas.getContext("2d", { willReadFrequently: true })!;
  cardCtx.imageSmoothingQuality = "high";
  const labelCanvas = document.createElement("canvas");
  const labelCtx = labelCanvas.getContext("2d", { willReadFrequently: true })!;
  const dstPosition = new THREE.Vector2();

  function addPageMesh(texture: THREE.DataTexture, transparent: boolean): PageMesh {
    const created = createPageMesh(texture, transparent);
    scene.add(created.mesh);
    return created;
  }

  function cardTexture(page: number): THREE.Texture {
    while (cardPages.length <= page) {
      cardPages.push(addPageMesh(createAtlasTexture(renderer, pageSize), false));
    }
    return (cardPages[page].mesh.material as THREE.ShaderMaterial).uniforms.atlas.value as THREE.Texture;
  }

  function labelTexture(page: number): THREE.Texture {
    while (labelPages.length <= page) {
      labelPages.push({ texture: createAtlasTexture(renderer, pageSize), segments: [] });
    }
    return labelPages[page].texture;
  }

  function upload(canvas: HTMLCanvasElement, dst: THREE.Texture, x: number, y: number) {
    const src = new THREE.CanvasTexture(canvas);
    renderer.copyTextureToTexture(src, dst, null, dstPosition.set(x, y));
    src.dispose();
  }

  function addCard(key: string, img: HTMLImageElement | ImageBitmap | null): Entry {
    const slot = gridSlot(cards.size, pageSize, CARD_CELL);
    cardCtx.setTransform(CARD_CELL / CARD_W, 0, 0, CARD_CELL / CARD_W, 0, 0);
    drawCard(cardCtx, img);
    upload(cardCanvas, cardTexture(slot.page), slot.x, slot.y);
    const entry = { page: slot.page, uv: new Float32Array(4) };
    writeUvRect(entry.uv, 0, slot.x, slot.y, CARD_CELL, CARD_CELL, pageSize);
    cards.set(key, entry);
    return entry;
  }

  function addLabel(title: string): Entry {
    const full = drawLabelCanvas(title, { cpu: true });
    const w = Math.ceil(full.width * LABEL_SCALE);
    const slot = labelPacker.place(w);
    labelCanvas.width = w;
    labelCanvas.height = LABEL_ROW_H;
    labelCtx.imageSmoothingQuality = "high";
    labelCtx.drawImage(full, 0, 0, full.width * LABEL_SCALE, full.height * LABEL_SCALE);
    upload(labelCanvas, labelTexture(slot.page), slot.x, slot.y);
    const entry = { page: slot.page, uv: new Float32Array(4) };
    writeUvRect(entry.uv, 0, slot.x, slot.y, full.width * LABEL_SCALE, LABEL_ROW_H, pageSize);
    labels.set(title, entry);
    return entry;
  }

  // 読み込み中・読み込み失敗の遠景ノードが共有する「RM」プレースホルダ
  let placeholder = addCard("", null);

  const view = new THREE.Vector3();
  const world = new THREE.Vector3();
  const bufferSize = new THREE.Vector2();
  let firstFrame = true;
  const budget = createTimeBudget(UPLOAD_BUDGET_MS);
  const gpuBudget = createTimeBudget(UPLOAD_BUDGET_MS);
  // GPUへ送ったSprite用テクスチャの版。描き直されたら送り直す
  let sent = new WeakMap<THREE.Texture, number>();
  const decoder = createDecodeQueue<HTMLImageElement, ImageBitmap>(DECODE_LIMIT, decodeForCell, (b) => b.close());

  // デコード済みの画像は、要求したノードの状態に関係なくアトラスへ登録する
  function drainDecoded() {
    while (budget.available()) {
      const next = decoder.takeAny();
      if (!next) break;
      const { key, value } = next;
      if (!cards.has(key)) budget.run(() => addCard(key, value));
      if ("close" in value) value.close();
    }
  }

  const lastPosition = new THREE.Vector3();
  const lastQuaternion = new THREE.Quaternion();
  let lastFrameAt: number | null = null;
  let movedAt = -Infinity;

  // カメラ操作中・モーフ中とその直後はfalse
  function isSettled(camera: THREE.PerspectiveCamera): boolean {
    const now = performance.now();
    let moving = isMorphing?.() ?? false;
    if (lastFrameAt !== null) {
      const limit = (CAMERA_MOVING_RATE * Math.max(now - lastFrameAt, 1)) / 1000;
      moving ||=
        camera.quaternion.angleTo(lastQuaternion) > limit ||
        camera.position.distanceTo(lastPosition) > limit * Math.max(lastPosition.length(), 1);
    }
    lastFrameAt = now;
    lastPosition.copy(camera.position);
    lastQuaternion.copy(camera.quaternion);
    if (moving) movedAt = now;
    return now - movedAt >= CAMERA_SETTLE_MS;
  }

  // 寄った時に止まらないよう、遠景ノードのSprite用テクスチャを画面内・大きく映る順に少しずつGPUへ送る
  function sendSpriteTextures(pending: { texture: THREE.Texture; size: number; inView: boolean }[]) {
    gpuBudget.reset();
    pending.sort((a, b) => Number(b.inView) - Number(a.inView) || b.size - a.size);
    for (const { texture } of pending) {
      if (!gpuBudget.available()) break;
      gpuBudget.run(() => renderer.initTexture(texture));
      sent.set(texture, texture.version);
    }
  }

  function viewDepth(object: THREE.Object3D, camera: THREE.PerspectiveCamera): number {
    return -view.setFromMatrixPosition(object.matrixWorld).applyMatrix4(camera.matrixWorldInverse).z;
  }

  // 半透明の物はthreeがObject単位で奥行き順に描く。間に見出し等が入る位置でMeshを分けて順序を保つ
  function drawFarLabels(farLabels: FarLabel[][], camera: THREE.PerspectiveCamera, cuts: number[]) {
    for (const child of scene.children) {
      const sprite = child as THREE.Sprite;
      if (sprite.isSprite && sprite.visible && sprite.material.opacity > 0) {
        cuts.push(viewDepth(sprite, camera));
      }
    }
    labelPages.forEach((page, pageIndex) => {
      const list = farLabels[pageIndex] ?? [];
      list.sort((a, b) => b.depth - a.depth);
      const ranges = depthSegments(
        list.map((l) => l.depth),
        cuts
      );
      ranges.forEach(([start, end], i) => {
        const segment = (page.segments[i] ??= addPageMesh(page.texture, true));
        const origin = list[start];
        segment.mesh.position.copy(world.set(origin.x, origin.y, origin.z));
        segment.mesh.updateMatrixWorld();
        segment.begin(2 ** Math.ceil(Math.log2(end - start)));
        for (let k = start; k < end; k++) {
          const l = list[k];
          segment.push(l.x - origin.x, l.y - origin.y, l.z - origin.z, l.sx, l.sy, l.entry.uv, l.alpha);
        }
        segment.end();
      });
      for (const segment of page.segments.slice(ranges.length)) {
        segment.begin(0);
        segment.end();
      }
    });
  }

  function update(camera: THREE.PerspectiveCamera) {
    const settled = isSettled(camera);
    const { nodes, links: linkData } = graph.graphData();
    // 絞り込み直後はライブラリの再構築が遅れて届く。届くまで前のフレームのバッチを残す
    const linksPending =
      graph.linkVisibility?.() !== false && linkData.some((l) => !(l as { __lineObj?: object }).__lineObj);
    if (!linksPending) links.update(linkData);
    if (nodes.some((n) => !(n as { __threeObj?: object }).__threeObj)) return;

    const viewportH = renderer.getDrawingBufferSize(bufferSize).y;
    budget.reset();
    // ラベルは不透明度や表示状態に関係なく全ノード分を画像より先に登録し、フェードを欠けさせない
    for (const node of nodes) {
      const { title } = getUserData((node as { __threeObj: THREE.Object3D }).__threeObj).spec;
      if (!labels.has(title) && (firstFrame || budget.available())) budget.run(() => addLabel(title));
    }
    drainDecoded(); // カードのページはここまでに出そろう

    for (const p of cardPages) p.begin(nodes.length);
    const farLabels: FarLabel[][] = [];
    const cuts: number[] = [];
    const offscreen: [string, HTMLImageElement][] = [];
    const unsent: { texture: THREE.Texture; size: number; inView: boolean }[] = [];

    let processed = false;
    for (const node of nodes) {
      const group = (node as { __threeObj?: THREE.Object3D }).__threeObj;
      if (!group) continue;
      const data = getUserData(group);
      const { image, label } = data;

      const text = labels.get(data.spec.title);

      if (!group.parent || !group.visible) continue;
      processed = true;
      if (isSelected) setNodePinned(group, isSelected(node));

      const e = group.matrixWorld.elements;
      const x = e[12];
      const y = e[13];
      const z = e[14];

      view.set(x, y, z).applyMatrix4(camera.matrixWorldInverse);
      // 余白は右側に浮くラベルまで含める
      const inView = isInView(view.x, view.y, view.z, image.scale.x * 2.5, camera.fov, camera.aspect, data.near);
      const depth = -view.z;
      const size = screenSizePx(image.scale.x, depth, viewportH, camera.fov);
      const forced = data.hovered || data.pinned;

      let card = cards.get(data.thumbKey);
      // 画像は読めているがセルがまだ無い
      let awaiting = false;
      if (!card) {
        const img = getCachedThumbnail(data.thumbKey);
        if (img === null) card = placeholder;
        else if (img) {
          awaiting = true;
          if (inView) decoder.request(data.thumbKey, img);
          else offscreen.push([data.thumbKey, img]);
        }
      }

      let near = nextNear(data.near, size, inView, forced);
      // 画像を出せるノードはアトラスの用意ができるまでSpriteで描く（画像→RMに戻さない）
      if ((awaiting && inView) || (data.near && (awaiting || !text))) near = true;
      setNodeNear(group, near);
      if (near) {
        if (forced) cuts.push(depth);
        continue;
      }

      // 読み込み中の画像は、描き直されるまで送らない
      const imageReady = getCachedThumbnail(data.thumbKey) !== undefined;
      for (const texture of [imageReady ? image.material.map : null, label.material.map]) {
        if (texture && sent.get(texture) !== texture.version) unsent.push({ texture, size, inView });
      }

      // 画像が未ロードの間は main と同じく RM（空白にしない）
      const cell = card ?? placeholder;
      cardPages[cell.page].push(x, y, z, image.scale.x || SPRITE_W, image.scale.y, cell.uv, 1);

      const alpha = label.material.opacity;
      if (alpha <= 0 || !text) continue;
      const lp = label.position;
      const lx = x + lp.x;
      const ly = y + lp.y;
      const lz = z + lp.z;
      (farLabels[text.page] ??= []).push({
        depth: -view.set(lx, ly, lz).applyMatrix4(camera.matrixWorldInverse).z,
        x: lx,
        y: ly,
        z: lz,
        sx: label.scale.x,
        sy: label.scale.y,
        entry: text,
        alpha,
      });
    }

    // 画面外のぶんは、画面内の要求を出した後の空き枠で先読みする
    for (const [key, img] of offscreen) decoder.request(key, img);

    for (const p of cardPages) p.end();
    drawFarLabels(farLabels, camera, cuts);
    if (settled) sendSpriteTextures(unsent);
    // ラベルは全件を最初の描画でまとめて作る（groupがまだ無いフレームは数えない）
    if (processed) firstFrame = false;
  }

  function removePages() {
    const textures = new Set<THREE.Texture>(labelPages.map((page) => page.texture));
    for (const p of [...cardPages, ...labelPages.flatMap((page) => page.segments)]) {
      textures.add((p.mesh.material as THREE.ShaderMaterial).uniforms.atlas.value as THREE.Texture);
      scene.remove(p.mesh);
      p.dispose();
    }
    for (const texture of textures) texture.dispose();
    cardPages.length = 0;
    labelPages.length = 0;
  }

  // コンテキスト復帰後はアトラスの中身が消えているので作り直す
  function rebuildAtlas() {
    removePages();
    cards.clear();
    labels.clear();
    sent = new WeakMap();
    labelPacker = createShelfPacker(pageSize, LABEL_ROW_H);
    placeholder = addCard("", null);
    firstFrame = true;
  }
  renderer.domElement.addEventListener("webglcontextrestored", rebuildAtlas);

  // updateMatrixWorld の後・描画対象の収集より前に呼ばれる
  const previous = scene.onBeforeRender;
  scene.onBeforeRender = function (this: THREE.Scene, ...args) {
    previous.apply(this, args);
    update(args[2] as THREE.PerspectiveCamera);
  };

  return {
    dispose() {
      scene.onBeforeRender = previous;
      renderer.domElement.removeEventListener("webglcontextrestored", rebuildAtlas);
      links.dispose();
      decoder.dispose();
      removePages();
    },
  };
}
