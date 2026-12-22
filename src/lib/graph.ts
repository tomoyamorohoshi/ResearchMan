// 3Dノードグラフのデータ構築（純関数のみ・ランタイムimportゼロ）。ドメイン非依存の汎用実装。
// Node直実行でスモークテスト可能に保つこと（計画書 Phase 2 参照）。
// ドメイン固有の意味（Case: id/tags, Tech: id/domains 等）は呼び出し側がgetId/getKeys/keyWeightで
// 注入する（src/lib/graphDomain.ts の GraphDomainAdapter 参照）。このファイル自体はどのドメイン型も
// importしない（Case/Tech双方のスモークテストが同一モジュールに対して成立することの前提）。
export type GraphNode<T> = { id: string; item: T; x?: number; y?: number; z?: number };
export type GraphLink = { source: string; target: string; sim: number };
export type GraphData<T> = { nodes: GraphNode<T>[]; links: GraphLink[] };

export const DEFAULT_TOP_K = 4; // 1ノードあたりのリンク候補上限
export const DEFAULT_MIN_SIM = 0.2; // これ未満はリンクしない

// 重み付きJaccard係数: Σw(共通キー) / Σw(和集合キー)。どちらか空なら0、完全一致なら1
export function keySimilarity(a: string[], b: string[], weight: (key: string) => number): number {
  if (!a || !b || a.length === 0 || b.length === 0) return 0;
  const setB = new Set(b);
  const seen = new Set<string>();
  let intersectionWeight = 0;
  let unionWeight = 0;
  for (const k of a) {
    if (seen.has(k)) continue;
    seen.add(k);
    const w = weight(k);
    unionWeight += w;
    if (setB.has(k)) intersectionWeight += w;
  }
  for (const k of b) {
    if (seen.has(k)) continue;
    seen.add(k);
    unionWeight += weight(k);
  }
  return unionWeight === 0 ? 0 : intersectionWeight / unionWeight;
}

export type BuildGraphDataOptions<T> = {
  getId: (item: T) => string;
  getKeys: (item: T) => string[];
  // 類似度計算のキー別重み。省略時は全キー等重み(1.0)
  keyWeight?: (key: string) => number;
  topK?: number;
  minSim?: number;
};

/**
 * フィルタ済みアイテム集合からグラフデータを構築する（ドメイン非依存）。
 * 共通キーを持つペア(i<j)の類似度を計算し、各ノードでsim>=minSimの相手をsim降順にtopK件だけ採用、
 * [min(id),max(id)]キーでdedupeしてリンク化する。キー0〜1件のアイテムも全てノード化する
 * （孤立ノードを許容）。戻り値は毎回新規オブジェクト
 * （3d-force-graphがx,y,z等を破壊的に書き込むため呼び出しごとに再生成する必要がある）。
 */
export function buildGraphData<T>(items: T[], opts: BuildGraphDataOptions<T>): GraphData<T> {
  const { getId, getKeys, keyWeight = () => 1.0, topK = DEFAULT_TOP_K, minSim = DEFAULT_MIN_SIM } = opts;
  const n = items.length;
  const ids = items.map(getId);
  const keysByIndex = items.map(getKeys);

  const nodes: GraphNode<T>[] = items.map((item, i) => ({ id: ids[i], item }));
  const candidatesByIndex: Array<Array<{ j: number; sim: number }>> = items.map(() => []);

  // 全候補を溜めて後でsortせず、上位topK件だけを保持する（候補は数百万件になる）。
  // 各リストにはjの昇順で届くので、同simの後ろに挿入すれば安定ソート+sliceと同じ並びになる
  const addCandidate = (list: Array<{ j: number; sim: number }>, j: number, sim: number) => {
    if (topK <= 0 || (list.length >= topK && sim <= list[list.length - 1].sim)) return;
    let pos = list.length;
    while (pos > 0 && list[pos - 1].sim < sim) pos--;
    list.splice(pos, 0, { j, sim });
    if (list.length > topK) list.pop();
  };

  // 重複を除いたキー集合（出現順を保持）。ペアごとのSet生成を避けるため1回だけ作る
  const keySets = keysByIndex.map((keys) => new Set(keys));
  // keySimilarityと同じ値（加算順も同じ）を、事前計算したSetから求める
  const similarity = (i: number, j: number): number => {
    const a = keySets[i];
    const b = keySets[j];
    if (a.size === 0 || b.size === 0) return 0;
    let intersectionWeight = 0;
    let unionWeight = 0;
    for (const k of a) {
      const w = keyWeight(k);
      unionWeight += w;
      if (b.has(k)) intersectionWeight += w;
    }
    for (const k of b) {
      if (!a.has(k)) unionWeight += keyWeight(k);
    }
    return unionWeight === 0 ? 0 : intersectionWeight / unionWeight;
  };

  // キー→そのキーを持つindex（昇順）の転置インデックス。共通キーの無いペアはsim=0なので、
  // minSim>0なら計算せずに除外できる（minSim<=0は全ペアが候補になるため使わない）
  const usePostings = minSim > 0;
  const postings = new Map<string, number[]>();
  if (usePostings) {
    for (let i = 0; i < n; i++) {
      for (const k of keySets[i]) {
        const list = postings.get(k);
        if (list) list.push(i);
        else postings.set(k, [i]);
      }
    }
  }

  // partnerMark[j] === i なら、jはiの相手として収集済み
  const partnerMark = new Int32Array(n).fill(-1);
  const partners = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    let count = 0;
    if (usePostings) {
      for (const k of keySets[i]) {
        const list = postings.get(k)!;
        for (let p = list.length - 1; p >= 0 && list[p] > i; p--) {
          const j = list[p];
          if (partnerMark[j] === i) continue;
          partnerMark[j] = i;
          partners[count++] = j;
        }
      }
      // 全ペア走査と同じ「jの昇順」で積む（同simの並び＝安定ソート後の順序を保つ）
      partners.subarray(0, count).sort();
    } else {
      for (let j = i + 1; j < n; j++) partners[count++] = j;
    }
    for (let c = 0; c < count; c++) {
      const j = partners[c];
      const sim = similarity(i, j);
      if (sim < minSim) continue;
      addCandidate(candidatesByIndex[i], j, sim);
      addCandidate(candidatesByIndex[j], i, sim);
    }
  }

  const linkMap = new Map<string, GraphLink>();
  for (let i = 0; i < n; i++) {
    for (const { j, sim } of candidatesByIndex[i]) {
      const idA = ids[i];
      const idB = ids[j];
      const source = idA < idB ? idA : idB;
      const target = idA < idB ? idB : idA;
      const key = `${source}::${target}`;
      if (!linkMap.has(key)) {
        linkMap.set(key, { source, target, sim });
      }
    }
  }

  return { nodes, links: Array.from(linkMap.values()) };
}

// リンク距離: 類似度が高いほど近い。スプライト幅(16world単位)より常に大きい
export function linkDistance(l: { sim: number }): number {
  return 40 + 140 * (1 - l.sim);
}

// リンク強度: 類似度が高いほど強く引き合う
export function linkStrength(l: { sim: number }): number {
  return 0.2 + 0.8 * l.sim;
}

// id文字列 → 32bit非負整数（FNV-1a）。決定論的（同じidなら常に同じ値）で
// 揺れの位相・周波数をノードごとにばらつかせるために使う（見た目の乱数風だが再現可能）
export function hashId(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export type SwayParams = { phase: number; freq: number; ampSeed: number };
export type SwayOffset = { dx: number; dy: number; dz: number };

// idから決定論的に位相・周波数係数・振幅シードを導出
export function swayParamsForId(id: string): SwayParams {
  const h = hashId(id);
  const phase = ((h % 1000) / 1000) * Math.PI * 2;
  const freq = 0.7 + (((h >>> 10) % 600) / 1000); // 0.7〜1.3倍
  const ampSeed = ((h >>> 20) % 1000) / 1000; // 0〜1
  return { phase, freq, ampSeed };
}

/**
 * レイアウト確定位置からの揺れオフセット（world単位）。tは秒（performance.now()/1000等）。
 * 振幅1.5〜2.5（カード幅16に対し控えめ）、周期5〜9秒相当。軸ごとに位相・周波数をずらし
 * 単純な円運動にならないようにする。純粋関数（同じid・tなら常に同じ値）
 */
export function swayOffset(id: string, t: number): SwayOffset {
  return swayOffsetInto(swayParamsForId(id), t, { dx: 0, dy: 0, dz: 0 });
}

// swayOffsetの毎フレーム版: 事前計算済みのparamsを使い、outに書き込んで返す（割り当てなし）
export function swayOffsetInto(params: SwayParams, t: number, out: SwayOffset): SwayOffset {
  const { phase, freq, ampSeed } = params;
  const amp = 1.5 + ampSeed * 1.0;
  out.dx = amp * Math.sin(t * freq + phase);
  out.dy = amp * Math.sin(t * freq * 0.8 + phase * 1.3 + 1.0);
  out.dz = amp * Math.sin(t * freq * 1.1 + phase * 0.7 + 2.0);
  return out;
}
