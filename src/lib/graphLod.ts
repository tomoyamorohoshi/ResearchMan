// 3Dマップの描画を軽くするための純関数（three に依存しない）。
// 画面上で大きいノードは本物の Sprite、小さいノードはアトラス＋インスタンス描画にする。

// 画像の画面上の大きさ（デバイスpx）。上回ったら near、下回ったら far に戻す。
export const LOD_ENTER_PX = 48;
export const LOD_EXIT_PX = 40;

export function screenSizePx(
  worldSize: number,
  depth: number,
  viewportHeightPx: number,
  fovDeg: number
): number {
  if (depth <= 0) return 0;
  return (worldSize * viewportHeightPx) / (2 * depth * Math.tan((fovDeg * Math.PI) / 360));
}

// near のノードは画面の端から少し出ても視野内扱いにして、作成と破棄の繰り返しを防ぐ
const LOD_VIEW_EXIT = 1.2;

/** ビュー空間座標（カメラは -z を向く）の点が、半径 halfSize の余白込みで視野内か。 */
export function isInView(
  x: number,
  y: number,
  z: number,
  halfSize: number,
  fovDeg: number,
  aspect: number,
  wasNear = false
): boolean {
  const depth = -z;
  if (depth <= 0) return false;
  const halfH = depth * Math.tan((fovDeg * Math.PI) / 360) * (wasNear ? LOD_VIEW_EXIT : 1);
  return Math.abs(x) <= halfH * aspect + halfSize && Math.abs(y) <= halfH + halfSize;
}

/** forced はホバー中・選択中。 */
export function nextNear(wasNear: boolean, sizePx: number, inView: boolean, forced: boolean): boolean {
  if (forced) return true;
  if (!inView) return false;
  return wasNear ? sizePx >= LOD_EXIT_PX : sizePx >= LOD_ENTER_PX;
}

export type AtlasSlot = { page: number; x: number; y: number };

/** 固定サイズのセルを持つアトラスの index 番目。 */
export function gridSlot(index: number, pageSize: number, cell: number): AtlasSlot {
  const perRow = Math.floor(pageSize / cell);
  const perPage = perRow * perRow;
  const i = index % perPage;
  return {
    page: Math.floor(index / perPage),
    x: (i % perRow) * cell,
    y: Math.floor(i / perRow) * cell,
  };
}

/** 高さ固定・幅可変のセルを左上から行詰めする。解放はしない。 */
export function createShelfPacker(pageSize: number, rowHeight: number) {
  let page = 0;
  let x = 0;
  let y = 0;
  return {
    place(width: number): AtlasSlot {
      if (x + width > pageSize) {
        x = 0;
        y += rowHeight;
      }
      if (y + rowHeight > pageSize) {
        x = 0;
        y = 0;
        page++;
      }
      const slot = { page, x, y };
      x += width;
      return slot;
    },
  };
}

/** out[offset..offset+3] = [u0, v0, du, dv]。隣のセルが滲まないよう半テクセル内側を使う。 */
export function writeUvRect(
  out: Float32Array,
  offset: number,
  x: number,
  y: number,
  w: number,
  h: number,
  pageSize: number
): void {
  out[offset] = (x + 0.5) / pageSize;
  out[offset + 1] = (y + 0.5) / pageSize;
  out[offset + 2] = (w - 1) / pageSize;
  out[offset + 3] = (h - 1) / pageSize;
}

export type InstanceArrays = {
  pos: Float32Array;
  scale: Float32Array;
  uv: Float32Array;
  alpha: Float32Array;
};

export function createInstanceArrays(capacity: number): InstanceArrays {
  return {
    pos: new Float32Array(capacity * 3),
    scale: new Float32Array(capacity * 2),
    uv: new Float32Array(capacity * 4),
    alpha: new Float32Array(capacity),
  };
}

export function writeInstance(
  a: InstanceArrays,
  i: number,
  x: number,
  y: number,
  z: number,
  sx: number,
  sy: number,
  uvSrc: Float32Array,
  uvOffset: number,
  alpha: number
): void {
  a.pos[i * 3] = x;
  a.pos[i * 3 + 1] = y;
  a.pos[i * 3 + 2] = z;
  a.scale[i * 2] = sx;
  a.scale[i * 2 + 1] = sy;
  for (let k = 0; k < 4; k++) a.uv[i * 4 + k] = uvSrc[uvOffset + k];
  a.alpha[i] = alpha;
}

/** 1フレーム内で処理に使える時間の枠。run() に渡した処理の時間だけを数える。 */
export function createTimeBudget(ms: number, now: () => number = () => performance.now()) {
  let spent = 0;
  return {
    reset() {
      spent = 0;
    },
    available: () => spent < ms,
    run<T>(fn: () => T): T {
      const start = now();
      const result = fn();
      spent += now() - start;
      return result;
    },
  };
}

/** boxを覆う（cover）縮小寸法。縦横比は保つ。 */
export function coverSize(width: number, height: number, boxW: number, boxH: number): [number, number] {
  const scale = Math.max(boxW / width, boxH / height);
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

/**
 * 非同期デコードの待ち行列。同時にデコードする数をlimit以下に抑える。
 * 枠はデコードが終わった時点で空く。結果は take / takeAny で取り出すまで保持する。
 * 枠が無い要求は捨てる（呼び出し側が次のフレームで再要求する）。
 * デコードに失敗したキーは元の画像をそのまま返す。
 */
export function createDecodeQueue<S, B>(
  limit: number,
  decode: (source: S) => Promise<B>,
  release: (value: B) => void = () => {}
) {
  const held = new Set<string>(); // デコード中＋取り出し待ち（二重要求を防ぐ）
  const ready = new Map<string, { value: B } | { source: S }>();
  let running = 0;
  let disposed = false;
  function take(key: string): B | S | undefined {
    const entry = ready.get(key);
    if (!entry) return undefined;
    ready.delete(key);
    held.delete(key);
    return "value" in entry ? entry.value : entry.source;
  }
  return {
    request(key: string, source: S) {
      if (held.has(key) || running >= limit) return;
      held.add(key);
      running++;
      decode(source).then(
        (value) => {
          running--;
          if (disposed) release(value);
          else ready.set(key, { value });
        },
        () => {
          running--;
          ready.set(key, { source });
        }
      );
    },
    take,
    takeAny(): { key: string; value: B | S } | undefined {
      const key = ready.keys().next().value;
      return key === undefined ? undefined : { key, value: take(key)! };
    },
    dispose() {
      disposed = true;
      for (const entry of ready.values()) if ("value" in entry) release(entry.value);
      ready.clear();
    },
  };
}

/** 使わなくなったものを新しい順にlimit件まで残し、あふれた古いものから解放する。 */
export function createRetainCache<T>(limit: number, release: (item: T) => void) {
  const items = new Set<T>();
  return {
    keep(item: T) {
      items.delete(item);
      items.add(item);
      for (const oldest of items) {
        if (items.size <= limit) break;
        items.delete(oldest);
        release(oldest);
      }
    },
    /** 残っていれば解放対象から外して true。 */
    revive: (item: T) => items.delete(item),
    clear() {
      for (const item of items) release(item);
      items.clear();
    },
  };
}

/**
 * 奥から手前の順に並んだ深度を、cuts（間に描かれる別の物の深度）をまたぐ位置で区切る。
 * 返り値は [開始, 終了) の組。
 */
export function depthSegments(depths: number[], cuts: number[]): [number, number][] {
  const sorted = [...cuts].sort((a, b) => b - a);
  const out: [number, number][] = [];
  let start = 0;
  let c = 0;
  for (let i = 0; i < depths.length; i++) {
    let crossed = false;
    while (c < sorted.length && sorted[c] > depths[i]) {
      c++;
      crossed = true;
    }
    if (crossed && i > start) {
      out.push([start, i]);
      start = i;
    }
  }
  if (depths.length > start) out.push([start, depths.length]);
  return out;
}