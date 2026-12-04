// 規約上コピー禁止のソース（AotW / LtW / YouTube保存）由来のサムネを、公式ソース由来へ差し替える。
//
// 使い方:
//   node scripts/rehost-thumbnails.mjs <id> [<id> ...]
//   node scripts/rehost-thumbnails.mjs --targets ids.txt      # 1行1ID または JSON配列
//   オプション: --dry（ファイル/JSONを変更しない。検索と判定のみ実行）, --state <file>, --archive <dir>
//
// 候補の優先順: (a) ブランド/代理店の公式ページ → (b) 公式プレスリリース → (c) 公式YouTube動画（ホットリンク表示）
// 画像の保存は必ず scripts/save-thumbnail.mjs（= scripts/lib/image-source-policy.mjs 経由）。
// 旧ファイルは削除せず ResearchMan_archive/thumbnails/ へ移動。差し替え失敗時は元に戻す。
// 再開可能・冪等: 状態は <archive>/rehost-state.json、ログは <archive>/log.csv（id,old_file,new_source_url,kind）。
// 候補ゼロ/全滅は needs_manual（試した検索クエリ付き）に記録し、黙って諦めない。
//
// フェーズ2: 探索は3段（standard → hard: 代理店サイト/ブランドNewsroom/現地語/プレスキット → youtube: 公式アップロード）。
// JS描画ページは Playwright(Chrome) で描画して画像を取る。新規画像は必ず claude -p(sonnet) の「事例との一致判定」を通す。
// cases.json は書かない（日次ジョブとの競合回避）。結果は state の done[id].thumbnail/videoId に残り、
// scripts/apply-thumbnail-patch.mjs が id キーで最新の cases.json に適用する（再実行可）。
//   --auto            対象を cases.json から自動算出（videoId持ち=ホットリンク切替 / 禁止ホストlinkでvideoIdなし=探索）
//   --shard i/n       対象を n 分割した i 番目だけ処理（状態ファイルは --state で別名にする）
import fs from "fs/promises";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import sharp from "sharp";
import os from "os";
import { classifySource, youtubeHotlinkUrl, isYouTubeHotlink, isBlockedHost, nameTokens } from "./lib/image-source-policy.mjs";
import { verifyImageMatch } from "./lib/match-verify.mjs";
import { closeRenderer } from "./lib/render-page.mjs";
import { saveThumbnailFromPage } from "./save-thumbnail.mjs";
import { fetchYouTubeInfo, videoMatchesCase, isHumanVerifiedVideo } from "./verify-video.mjs";
import { resolveClaudeBin, runClaudeJson } from "./lib/claude-cli.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const CASES_PATH = path.join(ROOT, "data/cases.json");
const DEFAULT_ARCHIVE = path.resolve(ROOT, "../ResearchMan_archive/thumbnails");
const SEARCH_TIMEOUT_MS = 5 * 60 * 1000;
const STAGES = ["standard", "hard", "youtube"];
const KIND_ORDER = ["official_page", "press_release", "youtube"];
const DERIV_DIRS = ["thumbnails", "thumbnails-sm", "thumbnails-graph"]; // 旧ファイルと派生物

export function csvRow(fields) {
  return fields.map((f) => {
    const s = String(f ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(",");
}

export function orderCandidates(cands) {
  return (cands || [])
    .filter((c) => c && KIND_ORDER.includes(c.kind))
    .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
}

/**
 * 公式ソース探索を headless `claude -p`（sonnet）に委ねる。
 * 採用理由: 既存の日次パイプライン（auto-research-cc.mjs）と同じ実行基盤・認証（サブスク。APIキーは渡さない）で、
 * 検索APIの追加契約が不要。WebSearch/WebFetch は 2026-11-05 以降 --tools で名指ししないと使えない（claude-cli.mjs が付与）。
 * LLMの出力は「候補」に過ぎず、採用可否は必ず policy（公式ドメイン判定）・画像一致判定・動画照合で機械的に決める。
 */
export function buildSearchPrompt(c, stage = "standard", tried = []) {
  const head = `広告/クリエイティブ事例の「公式な画像の出典」を探してください。実在する公開キャンペーンなので、公式の画像は必ずどこかにあります。簡単に諦めないこと。
事例: "${c.title}" / クライアント: ${c.client || "不明"} / 代理店: ${c.agency || "不明"} / 年: ${c.year || "不明"}
${c.overview ? `概要: ${String(c.overview).replace(/\s+/g, " ").slice(0, 300)}\n` : ""}`;
  const ban = `禁止: adsoftheworld.com / lovethework.com / canneslions.com / clios.com / musebyclios.com のページは見に行かない・返さない。
ニュース記事・まとめ・ブログ・個人SNSは返さない。実在をWebSearch/WebFetchで確認できたURLだけ返す（推測URLは禁止）。`;
  const triedTxt = tried.length ? `\n既に試して不採用のURL（再提案しない）:\n${tried.slice(-15).join("\n")}` : "";
  const tail = `\n最後に次のJSONだけを出力: {"candidates":[{"kind":"official_page|press_release|youtube","url":"...","videoId":"(youtubeのみ)"}],"queries":["実際に使った検索クエリ"]}\n見つからなければ candidates を空配列にする。`;
  if (stage === "youtube") {
    return `${head}\nこの事例の公式YouTube動画だけを探す。クライアントまたは代理店の公式チャンネルが公開した動画（videoId 11文字）を、英語タイトル・現地語タイトル・ブランド名+キャンペーン名で検索して探す。\nkind は youtube のみ。\n${ban}${triedTxt}${tail}`;
  }
  if (stage === "hard") {
    return `${head}\n前回の探索では見つからなかった。次の経路を順に広げて探す:
 1. 代理店の公式サイトの work / case / portfolio ページ（代理店名で検索し、サイト内の事例一覧から該当事例を探す）
 2. クライアント/ブランドの公式 newsroom / press / media ページ、プレスキットのページ
 3. タイトル・ブランド名の現地語表記（日本語・スペイン語・ポルトガル語・フランス語・ドイツ語・韓国語等、クライアントの国の言語）での検索
 4. 公式のプレスリリース（PR TIMES / Business Wire / PR Newswire 等で発行元が本人のもの）
 5. クライアント/代理店の公式SNS投稿に紐づく公式サイトのページ
kind は official_page / press_release / youtube のいずれか。画像が JS で描画されるページでも構わない（こちらで描画する）。\n${ban}${triedTxt}${tail}`;
  }
  return `${head}次の優先順で、実在を確認できたURLだけを返す:
 1. official_page: クライアントまたは代理店自身の公式サイト上の、この事例の紹介ページ
 2. press_release: クライアントまたは代理店が出した公式プレスリリース（自社サイト or PR TIMES / Business Wire / PR Newswire 等で発行元が本人のもの）
 3. youtube: クライアントまたは代理店の公式チャンネルが公開した、この事例の動画（videoId 11文字）
${ban}${triedTxt}${tail}`;
}

export async function searchOfficial(c, { stage = "standard", tried = [] } = {}) {
  const out = runClaudeJson(resolveClaudeBin(), buildSearchPrompt(c, stage, tried), {
    timeout: SEARCH_TIMEOUT_MS, marker: '"candidates"', model: "sonnet", allowedTools: "WebSearch,WebFetch",
  });
  return { candidates: Array.isArray(out?.candidates) ? out.candidates : [], queries: Array.isArray(out?.queries) ? out.queries : [] };
}

/** YouTubeチャンネル名（oEmbed author）がクライアント/代理店の名前と整合するか（公式アップロード判定）。 */
export function channelMatchesCase(author, c) {
  const a = String(author || "").normalize("NFKD").toLowerCase().replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9fff]+/g, "");
  if (!a) return false;
  for (const f of [c.client, c.agency]) {
    for (const tok of nameTokens(f)) if (a.includes(tok) || (a.length >= 4 && tok.includes(a))) return true;
  }
  return false;
}

/** 自動で処理対象を決める。switch=videoId持ち（ホットリンク切替）/ search=禁止ホストのlinkでvideoIdなし（公式探索）。 */
export function listTargets(cases) {
  const out = [];
  for (const c of cases) {
    if (c.videoId) { if (!isYouTubeHotlink(c.thumbnail, c.videoId)) out.push({ id: c.id, mode: "switch" }); }
    else if (c.link && isBlockedHost(c.link)) out.push({ id: c.id, mode: "search" });
  }
  return out;
}

/** i/n のシャード（0始まり）。 */
export function shardOf(ids, spec) {
  const m = /^(\d+)\/(\d+)$/.exec(spec || "");
  if (!m) return ids;
  const [i, n] = [Number(m[1]), Number(m[2])];
  return ids.filter((_, k) => k % n === i);
}

/** ほぼ単色（ロゴ無しのベタ塗り・プレースホルダ等）の画像か。各チャンネルの標準偏差の平均が閾値未満なら true。 */
export async function isFlatImage(file, threshold = 12) {
  try {
    const { channels } = await sharp(file).stats();
    const mean = channels.slice(0, 3).reduce((a, ch) => a + ch.stdev, 0) / Math.min(3, channels.length);
    return mean < threshold;
  } catch {
    return true; // 読めない画像は不採用
  }
}

/** 検索で見つけた YouTube 動画のサムネ(hqdefault)を一時ファイルに落として一致判定する（保存しない・判定後に削除）。 */
async function verifyYoutubeThumbMatch(c, videoId) {
  const url = youtubeHotlinkUrl(videoId);
  const tmp = path.join(os.tmpdir(), `rehost-yt-${videoId}.jpg`);
  try {
    const res = await fetch(url);
    if (!res.ok) return { match: false, reason: "ytimg取得失敗", error: true };
    await fs.writeFile(tmp, Buffer.from(await res.arrayBuffer()));
    return await verifyImageMatch(c, tmp);
  } finally { await fs.rm(tmp, { force: true }); }
}

const defaultDeps = {
  search: searchOfficial, saveFromPage: saveThumbnailFromPage, fetchYouTubeInfo,
  verifyMatch: verifyImageMatch, verifyYoutubeThumb: verifyYoutubeThumbMatch,
};
const exists = (p) => fs.access(p).then(() => true, () => false);

/** 旧ファイル（本体・sm・graph）を archive へ移動（削除しない）。移動した {from,to} の一覧を返す。 */
async function archiveOld(id, ctx) {
  const moved = [];
  for (const sub of DERIV_DIRS) {
    const dir = path.join(ctx.publicDir, sub);
    let names = [];
    try { names = await fs.readdir(dir); } catch { continue; }
    for (const n of names) {
      if (path.parse(n).name !== id) continue;
      const from = path.join(dir, n);
      const to = path.join(ctx.archiveDir, sub, n);
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.copyFile(from, to);
      await fs.rm(from);
      moved.push({ from, to });
    }
  }
  return moved;
}
async function restoreOld(moved) {
  for (const { from, to } of moved) { await fs.copyFile(to, from); }
}

/** 今保存した新ファイル（本体・sm）だけ消す。旧ファイルは archive にあり、graph は触らない。 */
async function removeNew(id, ctx) {
  for (const d of ["thumbnails", "thumbnails-sm"]) {
    for (const n of await fs.readdir(path.join(ctx.publicDir, d)).catch(() => [])) {
      if (path.parse(n).name === id) await fs.rm(path.join(ctx.publicDir, d, n), { force: true });
    }
  }
}

/**
 * 1事例を処理する。c.thumbnail / c.videoId を更新（保存は呼び出し側）。
 * 探索は standard → hard → youtube の3段。全段の全候補が不採用のときだけ needs_manual。
 * @returns {{status:"done"|"needs_manual", kind?:string, sourceUrl?:string, oldFile?:string, queries?:string[], tried?:object[]}}
 */
export async function processCase(c, ctx) {
  const deps = { ...defaultDeps, ...(ctx.deps || {}) };
  const oldFile = c.thumbnail || "";
  const tried = [];
  const queries = [];
  const seen = new Set();

  // 検証済みvideoId持ちは検索不要（公式動画とみなせる）。検索で見つけた動画は oEmbed 照合を通った時だけ採用。
  const verifiedYt = async (videoId) => {
    if (await isHumanVerifiedVideo(c.id, videoId).catch(() => false)) return true;
    const info = await deps.fetchYouTubeInfo(videoId);
    return Boolean(info) && videoMatchesCase(info, c.title, c.client);
  };

  const moved = ctx.dry ? [] : await archiveOld(c.id, ctx);
  const finish = (r) => ({ ...r, oldFile });
  try {
    if (c.videoId && (await verifiedYt(c.videoId))) {
      if (!ctx.dry) c.thumbnail = youtubeHotlinkUrl(c.videoId);
      return finish({ status: "done", kind: "youtube", sourceUrl: `https://www.youtube.com/watch?v=${c.videoId}` });
    }

    for (const stage of ctx.stages || STAGES) {
      const r = await deps.search(c, { stage, tried: [...seen] });
      queries.push(...(r.queries || []).map((q) => `[${stage}] ${q}`));
      for (const cand of orderCandidates(r.candidates)) {
        const key = cand.url || cand.videoId;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const rec = (result) => tried.push({ stage, kind: cand.kind, url: cand.url, videoId: cand.videoId, result });

        if (cand.kind === "youtube") {
          const url = youtubeHotlinkUrl(cand.videoId);
          if (!url) { rec("bad-videoId"); continue; }
          if (cand.videoId !== c.videoId) {
            const info = await deps.fetchYouTubeInfo(cand.videoId);
            const human = await isHumanVerifiedVideo(c.id, cand.videoId).catch(() => false);
            if (!human) {
              if (!info || !videoMatchesCase(info, c.title, c.client)) { rec("video-mismatch"); continue; }
              if (!channelMatchesCase(info.author, c)) { rec(`channel-not-official:${info.author}`); continue; }
              const m = await deps.verifyYoutubeThumb(c, cand.videoId);
              if (!m.match) { rec(`match-false:${m.reason}`); continue; }
            }
          }
          if (!ctx.dry) { c.thumbnail = url; c.videoId = c.videoId || cand.videoId; }
          return finish({ status: "done", kind: "youtube", sourceUrl: `https://www.youtube.com/watch?v=${cand.videoId}` });
        }

        const opts = { verifiedPressRelease: cand.kind === "press_release", render: true };
        const verdict = classifySource(cand.url, c, opts);
        if (!verdict.ok) { rec(`policy:${verdict.reason}`); continue; }
        if (ctx.dry) return finish({ status: "done", kind: verdict.kind, sourceUrl: cand.url });
        const saved = await deps.saveFromPage(c.id, cand.url, c, opts);
        if (!saved) { rec("no-image"); continue; }
        if (saved.startsWith("/thumbnails/")) {
          const file = path.join(ctx.publicDir, saved);
          if (await isFlatImage(file)) { await removeNew(c.id, ctx); rec("flat-image"); continue; }
          const m = await deps.verifyMatch(c, file);
          if (!m.match) { await removeNew(c.id, ctx); rec(`${m.error ? "match-error" : "match-false"}:${m.reason}`); continue; }
        }
        c.thumbnail = saved;
        return finish({ status: "done", kind: verdict.kind, sourceUrl: cand.url });
      }
    }
  } catch (e) {
    tried.push({ error: String(e?.message || e).slice(0, 200) });
  }
  await restoreOld(moved); // 全滅 → 元に戻す（黙って画像を失わない）
  return { status: "needs_manual", oldFile, queries, tried };
}

async function readJson(p, fallback) { try { return JSON.parse(await fs.readFile(p, "utf-8")); } catch { return fallback; } }

async function main() {
  const argv = process.argv.slice(2);
  const opt = { ids: [], dry: false, state: null, archive: DEFAULT_ARCHIVE, targets: null, auto: false, shard: null, stages: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry") opt.dry = true;
    else if (a === "--targets") opt.targets = argv[++i];
    else if (a === "--auto") opt.auto = true;
    else if (a === "--shard") opt.shard = argv[++i];
    else if (a === "--stages") opt.stages = argv[++i].split(",");
    else if (a === "--state") opt.state = argv[++i];
    else if (a === "--archive") opt.archive = path.resolve(argv[++i]);
    else opt.ids.push(a);
  }
  if (opt.targets) {
    const raw = (await fs.readFile(opt.targets, "utf-8")).trim();
    opt.ids.push(...(raw.startsWith("[") ? JSON.parse(raw) : raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)));
  }
  const cases = JSON.parse(await fs.readFile(CASES_PATH, "utf-8"));
  if (opt.auto) opt.ids.push(...listTargets(cases).map((t) => t.id));
  opt.ids = shardOf([...new Set(opt.ids)], opt.shard);
  if (!opt.ids.length) { console.error("usage: rehost-thumbnails.mjs <ids...|--targets file|--auto> [--shard i/n] [--dry]"); process.exit(2); }

  const ctx = { publicDir: path.join(ROOT, "public"), archiveDir: opt.archive, dry: opt.dry, stages: opt.stages };
  await fs.mkdir(ctx.archiveDir, { recursive: true });
  const statePath = opt.state || path.join(ctx.archiveDir, "rehost-state.json");
  const logPath = path.join(ctx.archiveDir, "log.csv");
  const state = await readJson(statePath, { done: {}, needs_manual: {} });
  if (!opt.dry && !(await exists(logPath))) await fs.writeFile(logPath, csvRow(["id", "old_file", "new_source_url", "kind"]) + "\n");

  const byId = new Map(cases.map((c) => [c.id, c]));
  for (const id of opt.ids) {
    const c = byId.get(id);
    if (!c) { console.log(`[skip] ${id}: cases.json に無い`); continue; }
    if (state.done[id]) { console.log(`[skip] ${id}: 処理済み(${state.done[id].kind})`); continue; }
    if (isYouTubeHotlink(c.thumbnail, c.videoId)) { console.log(`[skip] ${id}: 既にホットリンク`); continue; }
    const t0 = Date.now();
    const r = await processCase(c, ctx);
    const sec = Math.round((Date.now() - t0) / 1000);
    console.log(`[${r.status}] ${id} ${r.kind || ""} ${r.sourceUrl || ""} (${sec}s)`);
    if (opt.dry) continue;
    if (r.status === "done") {
      state.done[id] = { kind: r.kind, sourceUrl: r.sourceUrl, thumbnail: c.thumbnail, videoId: c.videoId || "", sec };
      delete state.needs_manual[id];
      await fs.appendFile(logPath, csvRow([id, r.oldFile, r.sourceUrl, r.kind]) + "\n");
    } else {
      state.needs_manual[id] = { queries: r.queries, tried: r.tried, sec };
    }
    await fs.writeFile(statePath, JSON.stringify(state, null, 2));
  }
  await closeRenderer();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
