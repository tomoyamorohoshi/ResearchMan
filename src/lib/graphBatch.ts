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
} from "./graphSprites";

const PAGE_SIZE = 4096;
const CARD_CELL = 128;
const LABEL_SCALE = 0.25; // ラベルcanvas(高さ96px)に対する縮小率
const LABEL_ROW_H = 24;
const UPLOAD_BUDGET_MS = 16; // 初回以降、1フレームでアトラス更新に使う時間
const PROMOTE_PER_FRAME = 200; // 1フレームでSprite用テクスチャを作る上限（ホバー/選択は除く）
const DECODE_LIMIT = 256; // 同時にデコード中/転送待ちにするサムネの数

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
};

type Entry = { page: number; uv: Float32Array };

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
  mesh.renderOrder = transparent ? 0.5 : 0;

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
      texture.dispose();
      quad.dispose();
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

export function createGraphBatch(graph: Graph) {
  const scene = graph.scene();
  const renderer = graph.renderer();
  const pageSize = Math.min(PAGE_SIZE, renderer.capabilities.maxTextureSize);

  const cardPages: PageMesh[] = [];
  const labelPages: PageMesh[] = [];
  const cards = new Map<string, Entry>(); // thumbKey → セル
  const labels = new Map<string, Entry>(); // タイトル → セル
  const labelPacker = createShelfPacker(pageSize, LABEL_ROW_H);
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

  function pageFor(pages: PageMesh[], page: number, transparent: boolean): PageMesh {
    while (pages.length <= page) {
      const created = createPageMesh(createAtlasTexture(renderer, pageSize), transparent);
      pages.push(created);
      scene.add(created.mesh);
    }
    return pages[page];
  }

  function upload(canvas: HTMLCanvasElement, page: PageMesh, x: number, y: number) {
    const src = new THREE.CanvasTexture(canvas);
    const dst = (page.mesh.material as THREE.ShaderMaterial).uniforms.atlas.value as THREE.Texture;
    renderer.copyTextureToTexture(src, dst, null, dstPosition.set(x, y));
    src.dispose();
  }

  function addCard(key: string, img: HTMLImageElement | ImageBitmap | null): Entry {
    const slot = gridSlot(cards.size, pageSize, CARD_CELL);
    cardCtx.setTransform(CARD_CELL / CARD_W, 0, 0, CARD_CELL / CARD_W, 0, 0);
    drawCard(cardCtx, img);
    upload(cardCanvas, pageFor(cardPages, slot.page, false), slot.x, slot.y);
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
    upload(labelCanvas, pageFor(labelPages, slot.page, true), slot.x, slot.y);
    const entry = { page: slot.page, uv: new Float32Array(4) };
    writeUvRect(entry.uv, 0, slot.x, slot.y, full.width * LABEL_SCALE, LABEL_ROW_H, pageSize);
    labels.set(title, entry);
    return entry;
  }

  // セル0は未ロード/失敗の画像が共有するプレースホルダ
  const placeholder = addCard("", null);

  const view = new THREE.Vector3();
  const bufferSize = new THREE.Vector2();
  let firstFrame = true;
  const budget = createTimeBudget(UPLOAD_BUDGET_MS);
  const decoder = createDecodeQueue<HTMLImageElement, ImageBitmap>(DECODE_LIMIT, decodeForCell, (b) => b.close());

  function update(camera: THREE.PerspectiveCamera) {
    const { nodes, links: linkData } = graph.graphData();
    links.update(linkData);

    const viewportH = renderer.getDrawingBufferSize(bufferSize).y;
    budget.reset();
    let promotions = PROMOTE_PER_FRAME;

    for (const p of cardPages) p.begin(nodes.length);
    for (const p of labelPages) p.begin(nodes.length);
    // このフレーム中に増えたページは作成直後に begin する
    const begun = new Set<PageMesh>([...cardPages, ...labelPages]);
    const ready = (p: PageMesh) => {
      if (!begun.has(p)) {
        p.begin(nodes.length);
        begun.add(p);
      }
      return p;
    };

    let processed = false;
    for (const node of nodes) {
      const group = (node as { __threeObj?: THREE.Object3D }).__threeObj;
      if (!group || !group.parent || !group.visible) continue;
      processed = true;
      const data = getUserData(group);
      const { image, label } = data;
      const e = group.matrixWorld.elements;
      const x = e[12];
      const y = e[13];
      const z = e[14];

      view.set(x, y, z).applyMatrix4(camera.matrixWorldInverse);
      // 余白は右側に浮くラベルまで含める
      const inView = isInView(view.x, view.y, view.z, image.scale.x * 2.5, camera.fov, camera.aspect);
      const size = screenSizePx(image.scale.x, -view.z, viewportH, camera.fov);
      const forced = data.hovered || data.pinned;
      let near = nextNear(data.near, size, inView, forced);
      if (near && !data.near && !forced) {
        if (promotions > 0) promotions--;
        else near = false;
      }
      setNodeNear(group, near);
      if (near) continue;

      let card = cards.get(data.thumbKey);
      if (!card) {
        const img = getCachedThumbnail(data.thumbKey);
        if (img) {
          const source = budget.available() ? decoder.take(data.thumbKey) : undefined;
          if (source) {
            card = budget.run(() => addCard(data.thumbKey, source));
            if ("close" in source) source.close();
          } else {
            decoder.request(data.thumbKey, img);
          }
        }
      }
      card ??= placeholder;
      ready(cardPages[card.page]).push(x, y, z, image.scale.x || SPRITE_W, image.scale.y, card.uv, 1);

      const opacity = label.material.opacity;
      if (opacity <= 0) continue;
      let entry = labels.get(data.spec.title);
      if (!entry && (firstFrame || budget.available())) entry = budget.run(() => addLabel(data.spec.title));
      if (!entry) continue;
      const lp = label.position;
      ready(labelPages[entry.page]).push(
        x + lp.x,
        y + lp.y,
        z + lp.z,
        label.scale.x,
        label.scale.y,
        entry.uv,
        opacity
      );
    }

    for (const p of cardPages) ready(p).end();
    for (const p of labelPages) ready(p).end();
    // ラベルは全件を最初の描画でまとめて作る（groupがまだ無いフレームは数えない）
    if (processed) firstFrame = false;
  }

  // updateMatrixWorld の後・描画対象の収集より前に呼ばれる
  const previous = scene.onBeforeRender;
  scene.onBeforeRender = function (this: THREE.Scene, ...args) {
    previous.apply(this, args);
    update(args[2] as THREE.PerspectiveCamera);
  };

  return {
    dispose() {
      scene.onBeforeRender = previous;
      links.dispose();
      decoder.dispose();
      for (const p of [...cardPages, ...labelPages]) {
        scene.remove(p.mesh);
        p.dispose();
      }
    },
  };
}
