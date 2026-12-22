// graph.ts の高速化が「結果を一切変えない」ことの検証。
// 参照実装(reference*)は高速化前の graph.ts をそのまま写したもの（全ペアO(n²)版）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildGraphData,
  keySimilarity,
  swayOffset,
  swayOffsetInto,
  swayParamsForId,
  DEFAULT_TOP_K,
  DEFAULT_MIN_SIM,
  type GraphData,
  type GraphLink,
  type GraphNode,
} from "./graph";
import { caseGraphAdapter } from "./caseGraphAdapter";

type Opts<T> = Parameters<typeof buildGraphData<T>>[1];
type BuildGraphDataOptions<T> = Opts<T>;

// 参照実装: マージベース 9dfbb6ce の src/lib/graph.ts の keySimilarity / buildGraphData 本文の逐語コピー
// (関数名のみ reference* に変更)。最適化版と出力が完全一致することを確認する。
function referenceKeySimilarity(a: string[], b: string[], weight: (key: string) => number): number {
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

function referenceBuildGraphData<T>(items: T[], opts: BuildGraphDataOptions<T>): GraphData<T> {
  const { getId, getKeys, keyWeight = () => 1.0, topK = DEFAULT_TOP_K, minSim = DEFAULT_MIN_SIM } = opts;
  const n = items.length;
  const ids = items.map(getId);
  const keysByIndex = items.map(getKeys);

  const nodes: GraphNode<T>[] = items.map((item, i) => ({ id: ids[i], item }));
  const candidatesByIndex: Array<Array<{ j: number; sim: number }>> = items.map(() => []);

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const sim = referenceKeySimilarity(keysByIndex[i], keysByIndex[j], keyWeight);
      if (sim < minSim) continue;
      candidatesByIndex[i].push({ j, sim });
      candidatesByIndex[j].push({ j: i, sim });
    }
  }

  const linkMap = new Map<string, GraphLink>();
  for (let i = 0; i < n; i++) {
    const top = candidatesByIndex[i].sort((a, b) => b.sim - a.sim).slice(0, topK);
    for (const { j, sim } of top) {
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

type Item = { id: string; keys: string[] };
const itemOpts: Opts<Item> = { getId: (x) => x.id, getKeys: (x) => x.keys };
const weight = (k: string) => (k.startsWith("Tech/") ? 1.5 : k.startsWith("Zero/") ? 0 : k.startsWith("Odd/") ? 0.7 : 1);

function assertSame<T>(items: T[], opts: Opts<T>, label: string) {
  const expected = referenceBuildGraphData(items, opts);
  const actual = buildGraphData(items, opts);
  assert.deepStrictEqual(actual.nodes, expected.nodes, `${label}: nodes`);
  assert.deepStrictEqual(actual.links, expected.links, `${label}: links（順序とsimを含む）`);
}

// 決定的な擬似乱数（mulberry32）
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function synthetic(seed: number, n: number): Item[] {
  const r = rng(seed);
  const vocab = ["Tech/AI", "Tech/AR", "Form/Film", "Form/OOH", "Theme/Eco", "Odd/a", "Odd/b", "Zero/z", "", "x", "y"];
  return Array.from({ length: n }, (_, i) => ({
    // 一部のidは意図的に重複させる
    id: `id-${r() < 0.03 ? Math.floor(r() * 5) : i}`,
    // 空配列・重複キー・空文字キーを含む
    keys: Array.from({ length: Math.floor(r() * 5) }, () => vocab[Math.floor(r() * vocab.length)]),
  }));
}

test("buildGraphData: 合成データ（重み・重複キー・空キー・重複id）で参照実装と完全一致", () => {
  for (let seed = 1; seed <= 25; seed++) {
    const items = synthetic(seed, 20 + seed * 8);
    assertSame(items, { ...itemOpts, keyWeight: weight }, `seed ${seed}`);
    assertSame(items, itemOpts, `seed ${seed} (重みなし)`);
    assertSame(items, { ...itemOpts, keyWeight: weight, topK: 1, minSim: 0.5 }, `seed ${seed} (topK=1)`);
    assertSame(items, { ...itemOpts, keyWeight: weight, topK: 100, minSim: 1e-9 }, `seed ${seed} (minSim≈0)`);
    assertSame(items, { ...itemOpts, keyWeight: weight, topK: 0 }, `seed ${seed} (topK=0)`);
  }
});

test("buildGraphData: minSim<=0 のときは共通キーの無いペアも従来どおり候補にする", () => {
  const items = synthetic(7, 40);
  assertSame(items, { ...itemOpts, minSim: 0, topK: 50 }, "minSim=0");
  assertSame(items, { ...itemOpts, minSim: -1, topK: 50 }, "minSim<0");
});

test("buildGraphData: fixtureと実データで参照実装と完全一致", () => {
  const snapshot = JSON.parse(readFileSync("src/lib/__fixtures__/cannes-cases-snapshot.json", "utf8")) as Array<{
    id: string;
    award: string;
  }>;
  assertSame(
    snapshot.map((c) => ({ id: c.id, keys: c.award.split(/\s+/) })),
    itemOpts,
    "snapshot",
  );
  const cases = (JSON.parse(readFileSync("data/cases.json", "utf8")) as Parameters<typeof caseGraphAdapter.id>[0][]).slice(0, 1000);
  assertSame(
    cases,
    { getId: caseGraphAdapter.id, getKeys: caseGraphAdapter.groupKeys, keyWeight: caseGraphAdapter.keyWeight },
    "cases",
  );
});

test("buildGraphData: 共通キーの無いペアは類似度計算をしない", () => {
  let calls = 0;
  const items = Array.from({ length: 200 }, (_, i) => ({ id: `n${i}`, keys: [`only-${i}`] }));
  buildGraphData(items, {
    ...itemOpts,
    keyWeight: () => {
      calls++;
      return 1;
    },
  });
  assert.equal(calls, 0);
});

test("swayOffsetInto: キャッシュしたparamsからの出力が swayOffset と完全一致し、outを再利用する", () => {
  const out = { dx: 0, dy: 0, dz: 0 };
  for (let i = 0; i < 300; i++) {
    const id = `case-${i}-${"あ".repeat(i % 4)}`;
    const params = swayParamsForId(id);
    for (const t of [0, 0.016, 1.234, 59.9, 86400.5]) {
      const { phase, freq, ampSeed } = swayParamsForId(id);
      const amp = 1.5 + ampSeed * 1.0;
      const expected = {
        dx: amp * Math.sin(t * freq + phase),
        dy: amp * Math.sin(t * freq * 0.8 + phase * 1.3 + 1.0),
        dz: amp * Math.sin(t * freq * 1.1 + phase * 0.7 + 2.0),
      };
      const result = swayOffsetInto(params, t, out);
      assert.equal(result, out);
      assert.deepStrictEqual({ ...out }, expected);
      assert.deepStrictEqual(swayOffset(id, t), expected);
    }
  }
});

test("n=0 / n=1 で参照実装と一致", () => {
  assertSame<Item>([], itemOpts, "n=0");
  assertSame<Item>([{ id: "a", keys: [] }], itemOpts, "n=1 keysなし");
  assertSame<Item>([{ id: "a", keys: ["x"] }], { ...itemOpts, minSim: 0 }, "n=1 minSim=0");
});

test("data/cases.json 全件で参照実装と一致", () => {
  const cases = JSON.parse(readFileSync("data/cases.json", "utf8"));
  const list = Array.isArray(cases) ? cases : cases.cases;
  assertSame(list, { getId: caseGraphAdapter.id, getKeys: caseGraphAdapter.groupKeys, keyWeight: caseGraphAdapter.keyWeight }, "cases.json 全件");
});
