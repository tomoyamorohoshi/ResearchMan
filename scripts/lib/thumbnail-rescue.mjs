/**
 * cc の「検証済みサムネイル取得不可（thumbnail-unverified）」を救済する。タイトルカードは最後の手段。
 *  1. 公式ソース画像: rehost-thumbnails の processCase の全段（standard → hard → youtube）。
 *     ブランド/代理店の公式ページ（og:image＋本文画像）・プレスリリース/プレスキット・制作者ポートフォリオ・
 *     公式YouTubeのホットリンク（i.ytimg.com・保存しない）。画像の保存は必ず image-source-policy 経由なので、
 *     保存禁止/未確認ホスト（Vimeo 等）の方針は緩めない。各段で何を試して何故駄目だったかを tried に記録する。
 *  2. 見つからない日は保留キュー（pendingPath）に入れ、翌日以降の日次ジョブで再挑戦（合計 MAX_ATTEMPTS 回・初回から WINDOW_DAYS 日以内）。
 *  3. 全再挑戦を使い切った時だけ、タイトルカード（方向C）を last-resort として作る。
 *     印: 戻り値 lastResort:true ＋ lastResortPath に {id,title,attempts,history}（試した手の全記録）を追記。
 *     カード自体の印は既存と同じ（<archive>/titlecards/manifest.json と run-state-titlecards.json の kind:"titlecard"）。
 * 投げない。
 */
import fs from "fs/promises";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { todayJst } from "./exhibition-status.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.join(HERE, "..");
const RESCUE_STAGES = ["standard", "hard", "youtube"]; // 手は全部使う（youtube は保存せずホットリンクのみ）
export const MAX_ATTEMPTS = 3;
export const WINDOW_DAYS = 7;
const DAY_MS = 86400000;
const NEVER_TRIED_DAYS = 14; // 一度も救済を試していない保留は、保留に入れた日からこの日数で掃除する
export const RETRY_SLOT_MAX = 2; // 1回の実行で再挑戦に使える救済枠（残りは新規候補用に必ず空ける）
export const RESCUE_SLOT_MAX = 3;
const dayKey = (d) => todayJst(d); // cc の todayJst と同じ（JST）
const TRACKING_PARAM = /^(utm_|fbclid$|gclid$|mc_|igshid$|si$|ref$)/i;
// ?v= などの識別クエリは残し、追跡用パラメータと # だけ除く（クエリ値は大小を保つ: YouTube の動画IDは大文字小文字を区別する）
export const keyOf = (cand) => {
  const raw = String(cand.link || cand.title || "").replace(/#.*$/, "").trim();
  const i = raw.indexOf("?");
  const base = (i < 0 ? raw : raw.slice(0, i)).toLowerCase().replace(/\/+$/, "");
  const q = i < 0 ? "" : raw.slice(i + 1).split("&").filter((kv) => kv && !TRACKING_PARAM.test(kv.split("=")[0])).join("&");
  return q ? `${base}?${q}` : base;
};
const daysBetween = (fromDay, now) => (Date.parse(`${dayKey(now)}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / DAY_MS;
const normT = (t) => String(t || "").toLowerCase().replace(/\s+/g, "");

/** 保留を「残す／期限切れで落とす」に分ける。採用済みは expired に入れない（正常終了）。 */
export function classifyQueue(list, { now = new Date(), existingCases = [] } = {}) {
  const linkKeys = new Set(existingCases.map((c) => keyOf({ link: c.link })).filter(Boolean));
  const titleKeys = new Set(existingCases.map((c) => normT(c.title)).filter(Boolean));
  const kept = [], expired = [];
  for (const e of list) {
    if (!e || !e.cand) continue;
    if ((e.key && linkKeys.has(e.key)) || titleKeys.has(normT(e.cand.title))) continue;
    let why = "";
    if (e.firstTried) {
      if (daysBetween(e.firstTried, now) > WINDOW_DAYS) why = "window";
      else if (!e.lastResortReached && e.attempts >= MAX_ATTEMPTS) why = "card-failed";
    } else if (daysBetween(e.firstSeen || dayKey(now), now) > NEVER_TRIED_DAYS) why = "never-tried";
    if (why) expired.push({ entry: e, why }); else kept.push(e);
  }
  return { kept, expired };
}

/** 終わった保留を落とす（純粋関数）: 採用済み／窓（初めて試した日から WINDOW_DAYS）超過／カード生成失敗で残った分／未試行のまま長期滞留。 */
export function pruneQueue(list, opts = {}) {
  return classifyQueue(list, opts).kept;
}

/** 期限切れで消す保留の記録内容（rejection-log 用）。恒久的な落選の記憶には入れない（再発見されたらまた試す）。 */
export const EXPIRED_REASON = "thumbnail-pending-expired";
export function expiredRejection({ entry, why }) {
  return {
    reason: EXPIRED_REASON,
    title: entry.cand?.title || "",
    link: entry.cand?.link || "",
    detail: JSON.stringify({ id: entry.key, title: entry.cand?.title || "", attempts: entry.attempts ?? 0, firstTried: entry.firstTried || "", why }),
  };
}

export async function loadPending(file) {
  let txt;
  try { txt = await fs.readFile(file, "utf8"); } catch { return []; }
  try { const j = JSON.parse(txt); return Array.isArray(j) ? j : []; } catch {
    // 壊れたJSONを空キューで上書きして履歴を失わないよう、退避コピーを残す
    await fs.writeFile(`${file}.corrupt-${dayKey(new Date())}`, txt).catch(() => {});
    return [];
  }
}
async function savePending(file, list) {
  const body = JSON.stringify(list, null, 2);
  try { if ((await fs.readFile(file, "utf8")) === body) return; } catch {} // 変化なしなら書かない
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await fs.writeFile(tmp, body);
  await fs.rename(tmp, file);
}
/** 読み込み＋掃除（変化があれば保存）。 */
async function loadPruned(file, now, existingCases, onExpire) {
  const raw = await loadPending(file);
  const { kept: pruned, expired } = classifyQueue(raw, { now, existingCases });
  if (pruned.length !== raw.length) await savePending(file, pruned);
  if (expired.length && onExpire) { try { await onExpire(expired); } catch {} }
  return pruned;
}
/** 翌日以降に再挑戦すべき保留（当日試した分・カード生成失敗済みは除く）。掃除も行う。limit で件数を絞る。 */
export async function listDueRetries({ pendingPath, now = new Date(), existingCases = [], limit = Infinity, onExpire }) {
  const today = dayKey(now);
  return (await loadPruned(pendingPath, now, existingCases, onExpire))
    .filter((e) => e.lastTried !== today && (e.lastResortReached || e.attempts < MAX_ATTEMPTS))
    .slice(0, limit);
}

/** 1回の実行での救済上限を超えた候補を、試行回数を消費せず保留に入れる（翌日以降の日次ジョブが再挑戦）。同じ候補は重複しない。 */
export async function enqueuePending(pendingPath, cand, { now = new Date(), note = "rescue-cap", lens = 0 } = {}) {
  const key = keyOf(cand);
  const queue = await loadPending(pendingPath);
  if (queue.some((e) => e.key === key)) return;
  queue.push({ key, firstSeen: dayKey(now), firstTried: "", attempts: 0, lastTried: "", lens, cand, history: [{ date: dayKey(now), tried: [], queries: [], note }] });
  await savePending(pendingPath, queue);
}

/** 保留から外す（採用が確定した／恒久的に不要になった時）。 */
export async function releaseQueueEntry(pendingPath, cand) {
  const key = keyOf(cand);
  const queue = await loadPending(pendingPath);
  if (queue.some((e) => e.key === key)) await savePending(pendingPath, queue.filter((e) => e.key !== key));
}

/** 再挑戦が救済に届かず終わった時の保留の扱い。恒久的な理由は "drop"、一時的な理由は "keep"（試行回数は消費しない）。 */
const DROP_REASONS = new Set(["link-duplicate", "duplicate", "routed-to-exhibition", "no-creative-merit", "link-dead"]);
export function retryDisposition(reason, detail = "") {
  if (reason === "no-creative-merit" && /invalid-output/.test(detail)) return "keep";
  return DROP_REASONS.has(reason) ? "drop" : "keep";
}
export async function settleQueueEntry(pendingPath, cand, reason, detail = "") {
  const key = keyOf(cand);
  const queue = await loadPending(pendingPath);
  if (!queue.some((e) => e.key === key)) return "none";
  const d = retryDisposition(reason, detail);
  if (d === "drop") await savePending(pendingPath, queue.filter((e) => e.key !== key));
  return d;
}

/** LLM が同じ日に同じ候補を再発見した時、救済枠を消費せずスキップするか（当日試した／当日保留に入れた分）。 */
export async function shouldSkipRediscovery(pendingPath, cand, now = new Date()) {
  const e = (await loadPending(pendingPath)).find((x) => x.key === keyOf(cand));
  if (!e) return false;
  const today = dayKey(now);
  return e.lastTried === today || (e.firstSeen === today && e.attempts === 0 && !e.lastTried);
}

/** 1回の救済枠（RESCUE_SLOT_MAX）を再挑戦と新規候補で分け合う。再挑戦は最大 RETRY_SLOT_MAX 件で、新規候補が飢えない。 */
export function rescueSlotAvailable({ fromRetry, retryUsed, newUsed, max = RESCUE_SLOT_MAX, retryMax = RETRY_SLOT_MAX }) {
  if (retryUsed + newUsed >= max) return false;
  return fromRetry ? retryUsed < retryMax : true;
}

async function readJsonSafe(p) {
  try { return JSON.parse(await fs.readFile(p, "utf8")); } catch { return null; }
}
async function writeJsonAtomic(p, v) {
  const tmp = `${p}.tmp-${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify(v, null, 2));
  await fs.rename(tmp, p);
}

/**
 * 救済した画像が最終的に採用されなかった時（記事生成失敗・関門2却下・枠超過・例外・dry-run 等）の後始末。
 * 救済が作った画像3種（thumbnails/.jpg・thumbnails-sm/.webp・thumbnails-graph/.jpg）と、
 * タイトルカードの manifest / run-state / last-resort 記録のこの id の項目を消す。無ければ何もしない・投げない。
 */
export async function discardRescueArtifacts(id, { publicDir, archiveDir, lastResortPath }) {
  for (const [d, ext] of [["thumbnails", "jpg"], ["thumbnails-sm", "webp"], ["thumbnails-graph", "jpg"]]) {
    await fs.rm(path.join(publicDir, d, `${id}.${ext}`), { force: true }).catch(() => {});
  }
  try {
    const mp = path.join(archiveDir, "titlecards", "manifest.json");
    const m = await readJsonSafe(mp);
    if (m?.entries?.[id]) { delete m.entries[id]; await writeJsonAtomic(mp, m); }
    const sp = path.join(archiveDir, "run-state-titlecards.json");
    const s = await readJsonSafe(sp);
    if (s?.done?.[id]) { delete s.done[id]; await writeJsonAtomic(sp, s); }
    if (lastResortPath) {
      const l = await readJsonSafe(lastResortPath);
      if (Array.isArray(l) && l.some((r) => r?.id === id)) await writeJsonAtomic(lastResortPath, l.filter((r) => r?.id !== id));
    }
  } catch { /* 後始末の失敗でパイプラインを止めない */ }
}

/** 本番用: Playwright(msedge) でテンプレートを描画して produceTitleCards に渡す。 */
async function defaultProduceCard(args) {
  const { produceTitleCards, SPEC_FNS, W, H } = await import("../make-title-cards.mjs");
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ channel: "msedge" });
  try {
    const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    await page.goto(pathToFileURL(path.join(SCRIPTS, "title-card-template.html")).href);
    await page.evaluate(() => document.fonts.ready);
    const renderPng = async (dir, c) => {
      const res = await page.evaluate((s) => window.renderCard(s), SPEC_FNS[dir](c));
      await page.evaluate(() => document.fonts.ready);
      return { png: await page.locator("#card").screenshot(), overflow: res.overflow };
    };
    return await produceTitleCards({ ...args, renderPng });
  } finally {
    await browser.close();
  }
}

async function defaultProcessCase(c, ctx) {
  const { processCase } = await import("../rehost-thumbnails.mjs");
  return processCase(c, ctx);
}

/**
 * @param {string} id  採番済みの事例ID
 * @param {object} cand  発見候補 { title, client, agency, year, link, youtube_id, ... }
 * @param {{publicDir:string, archiveDir:string, pendingPath:string, lastResortPath:string, now?:Date, deps?:object}} opts
 * @returns {Promise<{thumbnail:string, videoId:string, kind:string, sourceUrl?:string, lastResort?:boolean}|{pending:true,error:string}|{error:string}>}
 */
export async function rescueThumbnail(id, cand, { publicDir, archiveDir, pendingPath, lastResortPath, now = new Date(), lens = 0, deps = {} }) {
  const processCase = deps.processCase || defaultProcessCase;
  const produceCard = deps.produceCard || defaultProduceCard;
  const key = keyOf(cand);
  const today = dayKey(now);
  let queue = await loadPending(pendingPath);
  let entry = queue.find((e) => e.key === key);

  // 同じ日に二度試さない（試行回数を消費しない）
  if (entry && entry.lastTried === today) {
    return { pending: true, error: `rescue-pending: ${entry.attempts}/${MAX_ATTEMPTS} 回目は本日実施済み（再挑戦は翌日以降）` };
  }

  const record = { date: today, tried: [], queries: [], note: "" };
  // 1) 公式ソース画像（全段・policy 通過・事例との一致判定つき）。last-resort 到達済みはもう探さず、すぐカードへ
  if (entry?.lastResortReached) {
    record.note = "last-resort:reached-already";
  } else {
    try {
      const c = {
        id,
        title: cand.title,
        client: cand.client || "",
        agency: cand.agency || "",
        year: cand.year,
        link: cand.link || "",
        videoId: cand.youtube_id || "",
        thumbnail: "",
      };
      const r = await processCase(c, { publicDir, archiveDir, dry: false, stages: RESCUE_STAGES });
      if (r?.status === "done" && c.thumbnail) {
        // 採用が確定するまで保留に残す（後段で却下されたら次回続きから）。呼び出し側が採用後に releaseQueueEntry する
        if (entry) {
          entry.firstTried ||= today;
          entry.lastTried = today;
          await savePending(pendingPath, queue);
        }
        return { thumbnail: c.thumbnail, videoId: c.videoId || "", kind: r.kind || "official", sourceUrl: r.sourceUrl };
      }
      record.tried = (r?.tried || []).slice(0, 40);
      record.queries = (r?.queries || []).slice(0, 20);
      record.note = `official:${r?.status || "none"}`;
    } catch (e) {
      record.note = `official:exception(${String(e?.message || e).slice(0, 80)})`;
    }
  }

  if (!entry) {
    entry = { key, firstSeen: today, firstTried: "", attempts: 0, lastTried: "", lens, cand, history: [] };
    queue = [...queue, entry];
  }
  entry.firstTried ||= today; // 窓（WINDOW_DAYS）は初めて実際に試した日から数える
  entry.lens ??= lens;
  entry.lastTried = today;
  if (!entry.lastResortReached) entry.attempts += 1;
  entry.history.push(record);

  const exhausted = entry.lastResortReached || entry.attempts >= MAX_ATTEMPTS || daysBetween(entry.firstTried, now) > WINDOW_DAYS;
  if (!exhausted) {
    await savePending(pendingPath, queue);
    return { pending: true, error: `rescue-pending: 公式画像なし ${entry.attempts}/${MAX_ATTEMPTS} 回目（${record.note}）→ 翌日以降に再挑戦` };
  }

  // 2) 最後の手段: タイトルカード（方向C）。thumbnail/videoId を空にして produceTitleCards の refuse 条件に掛からないようにする
  try {
    const card = { id, title: cand.title, client: cand.client || "", agency: cand.agency || "", year: cand.year };
    const out = await produceCard({ ids: [id], cases: [card], direction: "C", publicDir, archiveDir, blockedIds: new Set(), force: false });
    if (out?.written?.includes(id)) {
      let rec = [];
      try { const j = JSON.parse(await fs.readFile(lastResortPath, "utf8")); if (Array.isArray(j)) rec = j; } catch {}
      rec.push({ id, title: cand.title, link: cand.link || "", date: today, attempts: entry.attempts, history: entry.history });
      await fs.mkdir(path.dirname(lastResortPath), { recursive: true });
      await fs.writeFile(lastResortPath, JSON.stringify(rec, null, 2));
      // 採用確定まで保留に残す。「カードまで使い切った」印を履歴に残し、後段で却下されても3日サイクルには戻さない
      entry.lastResortReached = true;
      record.note += "; titlecard:written(last-resort-reached)";
      await savePending(pendingPath, queue);
      return { thumbnail: `/thumbnails/${id}.jpg`, videoId: "", kind: "titlecard", lastResort: true, attempts: entry.attempts };
    }
    record.note += `; titlecard:not-written${out?.refused?.length ? `(${out.refused[0].reason})` : ""}`;
  } catch (e) {
    record.note += `; titlecard:exception(${String(e?.message || e).slice(0, 80)})`;
  }
  await savePending(pendingPath, queue);
  return { error: `rescue-failed: ${record.note}` };
}
