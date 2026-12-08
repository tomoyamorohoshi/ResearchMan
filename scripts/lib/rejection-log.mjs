/**
 * 却下候補ログ。収集パイプラインが「なぜその候補を採用しなかったか」を
 * logs/rejections-YYYY-MM.jsonl（gitignored・月次で自然ローテ）に追記する。
 * キュレーション精度の改善ループ（却下理由の分布を見て収集プロンプト/検証を調整する）の基盤。
 * dry-run では呼ばないこと（呼び出し側の責務）。
 */
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOGS_DIR = path.join(__dirname, "../../logs");

export async function logRejection({ pipeline, title, reason, detail = "", link = "" }) {
  try {
    await fs.mkdir(LOGS_DIR, { recursive: true });
    const month = new Date().toISOString().slice(0, 7);
    const file = path.join(LOGS_DIR, `rejections-${month}.jsonl`);
    const entry = { date: new Date().toISOString(), pipeline, title, reason, detail, link };
    await fs.appendFile(file, JSON.stringify(entry) + "\n");
  } catch {
    // ログ書き込み失敗はパイプライン本体を止めない
  }
}

// ───────── 日をまたぐ落選の記憶 ─────────
/** 「作品そのものが基準に合わない/別枠行き」＝日を置いても結論が変わらない理由。
 *  thumbnail-unverified・article-generation-failed・link-dead・*-over-cap・exception など一時的な失敗は含めない。 */
export const PERMANENT_REJECT_REASONS = {
  cc: ["no-creative-merit", "routed-to-exhibition", "link-duplicate"],
  // exhibition は恒久扱いにする却下理由なし（below-threshold は LLM が毎日再採点する）
  exhibition: [],
};
/** 理由が恒久でも detail が一時的な失敗を示す行は除外（LLM出力形式崩れ＝翌日は直る） */
const TEMPORARY_DETAIL = /^invalid-output:/;
/** exhibition-unverified.json の reason（先頭トークン）のうち、再投入しても同じ結果になるもの。
 *  再調査を使い切った pending-expired だけ。official-* は会場名照合の改善などで翌日通ることがあるので含めない。 */
export const PERMANENT_UNVERIFIED_REASONS = ["pending-expired"];
export const REMEMBER_DAYS = 14;

const dedupeKey = (t) => String(t).toLowerCase().replace(/[\s　（）()【】\[\]、。・,.:：/|]/g, "");

function latestUnique(rows) {
  rows.sort((a, b) => a.t - b.t);
  const latest = new Map();
  for (const r of rows) { latest.delete(dedupeKey(r.title)); latest.set(dedupeKey(r.title), r.title); }
  return [...latest.values()];
}

/** 直近 days 日の恒久的な却下タイトル（古い→新しい順・正規化タイトルで重複除去し新しい方を残す）。 */
export async function recentPermanentRejectionTitles({ pipeline = "cc", days = REMEMBER_DAYS, now = new Date(), logsDir = LOGS_DIR, reasons } = {}) {
  const allow = new Set(reasons ?? PERMANENT_REJECT_REASONS[pipeline] ?? []);
  const since = now.getTime() - days * 86400000;
  const months = new Set([new Date(since).toISOString().slice(0, 7), now.toISOString().slice(0, 7)]);
  const rows = [];
  for (const m of months) {
    let text = "";
    try { text = await fs.readFile(path.join(logsDir, `rejections-${m}.jsonl`), "utf8"); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        const t = Date.parse(r.date);
        if (r.pipeline === pipeline && allow.has(r.reason) && !(r.reason === "no-creative-merit" && TEMPORARY_DETAIL.test(String(r.detail || ""))) && r.title && t >= since && t <= now.getTime() + 86400000) rows.push({ t, title: String(r.title) });
      } catch { /* 壊れた行は無視 */ }
    }
  }
  return latestUnique(rows);
}

/** exhibition-unverified.json の items から、直近 days 日の恒久理由タイトル（古い→新しい順・重複除去）。 */
export function permanentUnverifiedTitles(items, { days = REMEMBER_DAYS, now = new Date() } = {}) {
  const since = now.getTime() - days * 86400000;
  const rows = [];
  for (const it of Array.isArray(items) ? items : []) {
    const head = String(it?.reason || "").split(/[:\s(]/)[0];
    const t = Date.parse(it?.at);
    if (it?.title && PERMANENT_UNVERIFIED_REASONS.includes(head) && Number.isFinite(t) && t >= since) rows.push({ t, title: String(it.title) });
  }
  return latestUnique(rows);
}

/** exhibition 収集に渡す「記憶する落選タイトル」。unverified ファイルは実データの形 {version, items} を読む。 */
export async function rememberedExhibitionRejects({ unverifiedPath, logsDir = LOGS_DIR, now = new Date(), days = REMEMBER_DAYS } = {}) {
  let items = [];
  try {
    const j = JSON.parse(await fs.readFile(unverifiedPath, "utf8"));
    items = Array.isArray(j) ? j : Array.isArray(j?.items) ? j.items : [];
  } catch { /* ファイルなし/壊れ → 空 */ }
  const logged = await recentPermanentRejectionTitles({ pipeline: "exhibition", days, now, logsDir }).catch(() => []);
  return [...permanentUnverifiedTitles(items, { days, now }), ...logged];
}
