/**
 * Research(Case Study) 実パイプラインの純粋関数群（ネットワーク/git/Agent SDKに触れない部分）。
 * P0のダミー実装をP1で実収集パイプラインへ差し替えるにあたり、単体テスト可能なロジックを
 * ここに集約する（DESIGN.md §6・auto-research-cc.mjsのtoId/normTitle等を移植・TS化）。
 */
import { clampCount } from "../jobs.js";
import { normLink, isBlockedLinkHost } from "../../../scripts/lib/norm-link.mjs";

// ── リクエスト検証 ──────────────────────────────────────────────

export type ResearchKind = "Case Study" | "Technology" | "両方";

const RESEARCH_KINDS: ResearchKind[] = ["Case Study", "Technology", "両方"];

export interface ValidatedResearchRequest {
  kind: ResearchKind;
  theme: string;
  viewpoint: string;
  refUrl: string;
  count: number;
}

export type ValidationResult =
  | { ok: true; value: ValidatedResearchRequest }
  | { ok: false; error: string };

const RESEARCH_COUNT_MIN = 1;
// 上限を設けない＝ユーザー指示 2026-08-12（idea側のIDEA_COUNT_MAXとは無関係）
const RESEARCH_COUNT_MAX = Number.POSITIVE_INFINITY;
const RESEARCH_COUNT_DEFAULT = 10;

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/**
 * Research タブのリクエストを検証する（DESIGN.md §10 P2: Case Study/Technology/両方の
 * 3種別すべてに対応。種別ごとのパイプライン分岐は jobs.ts::createJob が
 * value.kind を見て行う）。
 */
export function validateResearchRequest(request: Record<string, unknown>): ValidationResult {
  const kindRaw = str(request.kind);
  if (!RESEARCH_KINDS.includes(kindRaw as ResearchKind)) {
    return { ok: false, error: "リサーチ種別を選択してください（Case Study / Technology / 両方）" };
  }
  const kind = kindRaw as ResearchKind;
  const theme = str(request.theme);
  if (!theme) {
    return { ok: false, error: "テーマを入力してください" };
  }
  const viewpoint = str(request.viewpoint);
  const refUrl = str(request.refUrl);
  const count = clampCount(request.count, RESEARCH_COUNT_MIN, RESEARCH_COUNT_MAX, RESEARCH_COUNT_DEFAULT);
  return { ok: true, value: { kind, theme, viewpoint, refUrl, count } };
}

// ── 収集角度 ────────────────────────────────────────────────────

/**
 * case-collectorを並列実行する角度を組み立てる（DESIGN.md §6: 角度別並列）。
 * 観点が指定されていれば角度ラベルにも織り込み、収集精度を上げる。
 */
export function buildAngles(theme: string, viewpoint: string): string[] {
  const base = viewpoint ? `${theme}（観点: ${viewpoint}）` : theme;
  return [`${base} — 海外事例中心`, `${base} — 国内事例中心`];
}

// ── id / タイトル正規化（auto-research-cc.mjsのtoId/normTitleを移植） ──────

function shortHash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

function slugOf(s: string): string {
  return (s || "")
    .toLowerCase()
    .replace(/[^\w]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** cases.json の id 生成ルール（auto-research-cc.mjs::toId と同一アルゴリズム）。 */
export function toCaseId(title: string, year: string | number, client = ""): string {
  let base = slugOf(title);
  // 日本語のみのタイトルはスラッグが空になる → クライアント名 or ハッシュで一意化
  if (base.replace(/[\d-]/g, "").length < 3) {
    const clientSlug = slugOf(client);
    base = clientSlug.replace(/[\d-]/g, "").length >= 3 ? clientSlug : `case-${shortHash(title)}`;
  }
  return `${base}-${year}`.replace(/-+/g, "-").slice(0, 60).replace(/^-+|-+$/g, "");
}

/** id違いの重複検出用タイトル正規化（auto-research-cc.mjs::normTitle と同一アルゴリズム）。 */
export function normalizeTitleKey(title: string): string {
  return (title || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // 結合分音記号を除去
    .replace(/\b20\d{2}\b/g, "")
    .replace(/[^a-z0-9ぁ-んァ-ヶ一-龠]+/g, "");
}

// ── 重複除外 ────────────────────────────────────────────────────

export interface ExistingCaseIndex {
  ids: Set<string>;
  titleKeys: Set<string>;
  links: Set<string>;
}

// H-5再発防止: 従来はここに末尾スラッシュ除去のみの弱いnormalizeLinkを独自定義していたが、
// scripts/lib/norm-link.mjs（host小文字化・fragment除去も行う）と挙動が違い、同一サーバ内
// （addCasePure.tsは既にnorm-link.mjsを使用）で重複判定が食い違っていた（大文字host・
// fragment付きの候補が既存事例とすり抜けて二重掲載される事故）。normLinkに統一する。

export function buildExistingCaseIndex(
  cases: Array<{ id: string; title: string; link?: string }>,
): ExistingCaseIndex {
  return {
    ids: new Set(cases.map((c) => c.id)),
    titleKeys: new Set(cases.map((c) => normalizeTitleKey(c.title))),
    links: new Set(cases.map((c) => normLink(c.link ?? "")).filter(Boolean)),
  };
}

export interface RawCandidate {
  title: string;
  client?: string;
  agency?: string;
  year: string | number;
  link: string;
  award?: string;
  summary?: string;
  youtubeId?: string;
  angle?: string;
}

export interface DedupedCandidate extends RawCandidate {
  id: string;
}

/**
 * 既存事例（data/cases.json）およびジョブ内の候補同士の重複を除外する。
 * id・正規化タイトル・リンクのいずれかが一致すれば重複とみなす
 * （auto-research-cc.mjsのexistingIds/existingTitleKeysと同じ二重防波堤の考え方）。
 */
export function dedupeCandidates(
  candidates: RawCandidate[],
  existing: ExistingCaseIndex,
): DedupedCandidate[] {
  const seenIds = new Set<string>();
  const seenTitleKeys = new Set<string>();
  const seenLinks = new Set<string>();
  const kept: DedupedCandidate[] = [];

  for (const c of candidates) {
    if (!c?.title?.trim() || !c?.year || !c?.link?.trim()) continue;
    if (isBlockedLinkHost(c.link)) continue; // robots.txt/規約でリンク採用不可のホスト
    const id = toCaseId(c.title, c.year, c.client);
    const titleKey = normalizeTitleKey(c.title);
    const linkKey = normLink(c.link);

    if (existing.ids.has(id) || existing.titleKeys.has(titleKey) || (linkKey && existing.links.has(linkKey))) continue;
    if (seenIds.has(id) || seenTitleKeys.has(titleKey) || (linkKey && seenLinks.has(linkKey))) continue;

    seenIds.add(id);
    seenTitleKeys.add(titleKey);
    if (linkKey) seenLinks.add(linkKey);
    kept.push({ ...c, id });
  }
  return kept;
}

// ── Agent応答のJSON抽出 ────────────────────────────────────────

function tryParseArray(s: string): unknown[] | null {
  try {
    const parsed = JSON.parse(s);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// job 66218d63の死因対策: 応答が途中で切れると従来の「最初の[〜最後の]」1回試行では
// 復旧不能だった。末尾の壊れた要素を切り落として`]`で閉じる修復を後方から数回試みる
// （試行回数の上限。無限ループ防止と「浅い壊れ方」のみ復旧対象にする意図の両方を兼ねる）。
const MAX_REPAIR_ATTEMPTS = 5;

/**
 * テキスト中の最初の `[` 〜 最後の `]` をJSON配列としてパースする（説明文混入を許容）。
 * 直接パースに失敗した場合、末尾の壊れた要素を切り落として配列を閉じる機械的な修復を
 * 後方から数回試行する（Agent呼び出しを追加しない。LLM再試行はしない）。
 *
 * レビュー指摘A（修復経路の可観測化）: 修復フォールバックで要素を切り落として復旧した場合、
 * 呼び出し側がそれを検知できず「何件か静かに失われた」ことに気付けなかった。repaired
 * フラグで直接パース成功（false）と修復フォールバック経由の復旧（true）を区別できるようにする。
 */
export function extractJsonArrayDetailed(text: string): { arr: unknown[] | null; repaired: boolean } {
  const start = text.indexOf("[");
  if (start === -1) return { arr: null, repaired: false };

  const end = text.lastIndexOf("]");
  if (end !== -1 && end >= start) {
    const direct = tryParseArray(text.slice(start, end + 1));
    if (direct) return { arr: direct, repaired: false };
  }

  // 修復試行: 直近の完結した要素境界（`}`）まで切り落として`]`を補う。
  let searchEnd = text.length - 1;
  for (let attempt = 0; attempt < MAX_REPAIR_ATTEMPTS; attempt++) {
    const braceIdx = text.lastIndexOf("}", searchEnd);
    if (braceIdx === -1 || braceIdx <= start) return { arr: null, repaired: false };
    const repaired = tryParseArray(`${text.slice(start, braceIdx + 1)}]`);
    if (repaired) return { arr: repaired, repaired: true };
    searchEnd = braceIdx - 1;
  }
  return { arr: null, repaired: false };
}

/** extractJsonArrayDetailed の薄いラッパー（既存呼び出し箇所の互換性維持。挙動は従来どおり）。 */
export function extractJsonArray(text: string): unknown[] | null {
  return extractJsonArrayDetailed(text).arr;
}

// ── 執筆フェーズのチャンク化（caseResearch.ts §4: survivorsを分割してcase-writerを
//    逐次呼び出す。1件のパース失敗がジョブ全体を巻き込まないようにする「部分成功設計」） ──

/** 配列を size 件ずつに分割する（sizeは1以上）。 */
export function chunkArray<T>(items: T[], size: number): T[][] {
  if (size <= 0) throw new Error("chunk size must be a positive integer");
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * 複数チャンクのextractJsonArray結果（失敗チャンクはnull）を1つの配列に結合する。
 * 失敗チャンクは黙って読み飛ばす（「全チャンク失敗」の判定は呼び出し側が別途行う）。
 */
export function mergeParsedChunks(chunks: (unknown[] | null)[]): unknown[] {
  const merged: unknown[] = [];
  for (const c of chunks) {
    if (c) merged.push(...c);
  }
  return merged;
}

// ── タグ語彙フィルタ ────────────────────────────────────────────

export interface TagVocabulary {
  Tech: string[];
  Form: string[];
  Theme: string[];
}

/** data/tag-vocabulary.json の語彙外タグを除外し、最大5個に丸める。 */
export function filterTagsByVocabulary(tags: unknown, vocab: TagVocabulary): string[] {
  if (!Array.isArray(tags)) return [];
  const valid = new Set([...vocab.Tech, ...vocab.Form, ...vocab.Theme]);
  const unique = Array.from(new Set(tags.filter((t): t is string => typeof t === "string" && valid.has(t))));
  return unique.slice(0, 5);
}

// ── cases.json エントリ組み立て ────────────────────────────────

export interface WriterFields {
  summary: string;
  categories: string[];
  award: string;
  regions: string[];
  tags: string[];
  overview: string;
  background: string;
  execution: string;
  evaluationImpact: string;
  relatedWorks: { title: string; description: string; url: string }[];
}

export interface CaseEntry {
  id: string;
  title: string;
  summary: string;
  client: string;
  agency: string;
  categories: string[];
  award: string;
  year: string;
  regions: string[];
  link: string;
  thumbnail: string;
  videoId: string;
  overview: string;
  background: string;
  execution: string;
  evaluationImpact: string;
  relatedWorks: { title: string; description: string; url: string }[];
  sources: string[];
  tags: string[];
}

export function buildCaseEntry(params: {
  id: string;
  title: string;
  client: string;
  agency: string;
  year: string | number;
  link: string;
  thumbnail: string;
  videoId: string;
  sourceTag: string;
  writer: WriterFields;
}): CaseEntry {
  return {
    id: params.id,
    title: params.title,
    summary: params.writer.summary,
    client: params.client,
    agency: params.agency,
    categories: params.writer.categories.length ? params.writer.categories : ["コンテンツ革新"],
    award: params.writer.award || "",
    year: String(params.year),
    regions: params.writer.regions.length ? params.writer.regions : ["グローバル"],
    link: params.link,
    thumbnail: params.thumbnail,
    videoId: params.videoId,
    overview: params.writer.overview || "",
    background: params.writer.background || "",
    execution: params.writer.execution || "",
    evaluationImpact: params.writer.evaluationImpact || "",
    relatedWorks: params.writer.relatedWorks || [],
    sources: [params.sourceTag],
    tags: params.writer.tags,
  };
}

// ── commitメッセージ ────────────────────────────────────────────

export function buildCommitMessage(theme: string, count: number): string {
  return `Studio research: ${theme} ${count}件追加 (Case Study)`;
}

// ── researchSources.ts への新オーダー行追加 ────────────────────

const RADAR_LINE = '  { tag: "Radar", kind: "radar", label: "Radar" },';

function escapeForTsString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export interface UpsertOrderTagResult {
  content: string;
  changed: boolean;
  /** 実際に使われたタグ名。衝突回避で入力(tag)と異なる場合がある。呼び出し側は
   * cases.jsonのsourcesにこの値を使うこと（researchSources.tsとの整合を保つため）。 */
  tag: string;
}

interface ParsedSourceEntry {
  tag: string;
  kind: string;
}

// `{ tag: "...", kind: "...", label: "..." }` 形式の行を kind 問わず全て拾う
// （researchSources.ts の既存フォーマット・エスケープ無しの単純な引用符文字列前提）。
const SOURCE_ENTRY_RE = /\{\s*tag:\s*"([^"]*)",\s*kind:\s*"([^"]*)",\s*label:\s*"([^"]*)"\s*,?\s*\}/g;

function parseSourceEntries(fileContent: string): ParsedSourceEntry[] {
  const entries: ParsedSourceEntry[] = [];
  for (const m of fileContent.matchAll(SOURCE_ENTRY_RE)) {
    entries.push({ tag: m[1], kind: m[2] });
  }
  return entries;
}

/**
 * src/lib/researchSources.ts の RESEARCH_SOURCES 配列に新しい order タグを1行追加する。
 * 挿入位置はRadar行の直前（2026-07-09 Newspaper追加コミットと同じパターン）。
 *
 * adversarial-reviewer指摘#3: 既存タグとの名前一致だけで「再利用」と判定すると、
 * haiku生成のタグ名がたまたま既存の radar/award タグ（例: "Radar"・"Cannes 2026"）と
 * 同名になった場合、新規caseがRadar/Award扱いに誤分類されてしまう。
 * kind==="order" の同名のみ安全に再利用し、他kindと衝突した場合は数字サフィックスで
 * 確実に別名の新規orderタグを作る（サフィックスも衝突していたら更にインクリメント）。
 */
export function upsertOrderTagLine(
  fileContent: string,
  tag: string,
  label: string,
): UpsertOrderTagResult {
  const entries = parseSourceEntries(fileContent);
  const byTag = new Map(entries.map((e) => [e.tag, e.kind]));

  const existingKind = byTag.get(tag);
  if (existingKind === "order") {
    return { content: fileContent, changed: false, tag };
  }

  let finalTag = tag;
  let finalLabel = label;
  if (existingKind !== undefined) {
    // 他kind（radar/award等）と衝突 → 数字サフィックスで確実に新規order名にする
    let n = 2;
    while (byTag.has(`${tag} (${n})`)) n++;
    finalTag = `${tag} (${n})`;
    finalLabel = `${label} (${n})`;
  }

  if (!fileContent.includes(RADAR_LINE)) {
    throw new Error("researchSources.ts の Radar 行が想定フォーマットと一致しません（手動確認が必要）");
  }
  const newLine = `  { tag: "${escapeForTsString(finalTag)}", kind: "order", label: "${escapeForTsString(finalLabel)}" },`;
  const content = fileContent.replace(RADAR_LINE, `${newLine}\n${RADAR_LINE}`);
  return { content, changed: true, tag: finalTag };
}
