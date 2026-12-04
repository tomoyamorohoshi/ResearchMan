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
import fs from "fs/promises";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import sharp from "sharp";
import { classifySource, youtubeHotlinkUrl, isYouTubeHotlink } from "./lib/image-source-policy.mjs";
import { saveThumbnailFromPage } from "./save-thumbnail.mjs";
import { fetchYouTubeInfo, videoMatchesCase, isHumanVerifiedVideo } from "./verify-video.mjs";
import { resolveClaudeBin, runClaudeJson } from "./lib/claude-cli.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const CASES_PATH = path.join(ROOT, "data/cases.json");
const DEFAULT_ARCHIVE = path.resolve(ROOT, "../ResearchMan_archive/thumbnails");
const SEARCH_TIMEOUT_MS = 5 * 60 * 1000;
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
 * LLMの出力は「候補」に過ぎず、採用可否は必ず policy（公式ドメイン判定）と動画照合で機械的に決める。
 */
export async function searchOfficial(c) {
  const prompt = `広告/クリエイティブ事例の「公式な画像の出典」を探してください。
事例: "${c.title}" / クライアント: ${c.client || "不明"} / 代理店: ${c.agency || "不明"} / 年: ${c.year || "不明"}
次の優先順で、実在を WebSearch/WebFetch で確認できたURLだけを返す（推測URLは禁止）:
 1. official_page: クライアントまたは代理店自身の公式サイト上の、この事例の紹介ページ
 2. press_release: クライアントまたは代理店が出した公式プレスリリース（自社サイト or PR TIMES / Business Wire / PR Newswire 等で発行元が本人のもの）
 3. youtube: クライアントまたは代理店の公式チャンネルが公開した、この事例の動画（videoId 11文字）
禁止: adsoftheworld.com / lovethework.com / canneslions.com / clios.com / musebyclios.com のページは見に行かない・返さない。
ニュース記事・まとめ・ブログ・SNSは返さない。
最後に次のJSONだけを出力: {"candidates":[{"kind":"official_page|press_release|youtube","url":"...","videoId":"(youtubeのみ)"}],"queries":["実際に使った検索クエリ"]}
見つからなければ candidates を空配列にする。`;
  const out = runClaudeJson(resolveClaudeBin(), prompt, {
    timeout: SEARCH_TIMEOUT_MS, marker: '"candidates"', model: "sonnet", allowedTools: "WebSearch,WebFetch",
  });
  return { candidates: Array.isArray(out?.candidates) ? out.candidates : [], queries: Array.isArray(out?.queries) ? out.queries : [] };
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

const defaultDeps = { search: searchOfficial, saveFromPage: saveThumbnailFromPage, fetchYouTubeInfo };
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

/**
 * 1事例を処理する。c.thumbnail / c.videoId を更新（保存は呼び出し側）。
 * @returns {{status:"done"|"needs_manual", kind?:string, sourceUrl?:string, oldFile?:string, queries?:string[], tried?:object[]}}
 */
export async function processCase(c, ctx) {
  const deps = { ...defaultDeps, ...(ctx.deps || {}) };
  const oldFile = c.thumbnail || "";
  const tried = [];
  let queries = [];

  // 検証済みvideoId持ちは検索不要（公式動画とみなせる）。検索で見つけた動画は oEmbed 照合を通った時だけ採用。
  const verifiedYt = async (videoId) => {
    if (await isHumanVerifiedVideo(c.id, videoId).catch(() => false)) return true;
    const info = await deps.fetchYouTubeInfo(videoId);
    return Boolean(info) && videoMatchesCase(info, c.title, c.client);
  };

  let cands = [];
  if (c.videoId && (await verifiedYt(c.videoId))) {
    cands = [{ kind: "youtube", videoId: c.videoId }];
  } else {
    const r = await deps.search(c);
    queries = r.queries || [];
    cands = orderCandidates(r.candidates);
  }

  const moved = ctx.dry ? [] : await archiveOld(c.id, ctx);
  try {
    for (const cand of cands) {
      if (cand.kind === "youtube") {
        const url = youtubeHotlinkUrl(cand.videoId);
        if (!url) { tried.push({ ...cand, result: "bad-videoId" }); continue; }
        if (cand.videoId !== c.videoId && !(await verifiedYt(cand.videoId))) { tried.push({ ...cand, result: "video-mismatch" }); continue; }
        if (!ctx.dry) { c.thumbnail = url; c.videoId = c.videoId || cand.videoId; }
        return { status: "done", kind: "youtube", sourceUrl: `https://www.youtube.com/watch?v=${cand.videoId}`, oldFile };
      }
      const verdict = classifySource(cand.url, c, { verifiedPressRelease: cand.kind === "press_release" });
      if (!verdict.ok) { tried.push({ ...cand, result: `policy:${verdict.reason}` }); continue; }
      if (ctx.dry) return { status: "done", kind: verdict.kind, sourceUrl: cand.url, oldFile };
      const saved = await deps.saveFromPage(c.id, cand.url, c, { verifiedPressRelease: cand.kind === "press_release" });
      if (!saved) { tried.push({ ...cand, result: "no-image" }); continue; }
      if (saved.startsWith("/thumbnails/") && (await isFlatImage(path.join(ctx.publicDir, saved)))) {
        // 単色プレースホルダ等は不採用。今保存した新ファイルだけ消す（旧ファイルは archive にある）
        await Promise.all(["thumbnails", "thumbnails-sm"].map(async (d) => {
          for (const n of await fs.readdir(path.join(ctx.publicDir, d)).catch(() => [])) {
            if (path.parse(n).name === c.id) await fs.rm(path.join(ctx.publicDir, d, n), { force: true });
          }
        }));
        tried.push({ ...cand, result: "flat-image" });
        continue;
      }
      c.thumbnail = saved;
      return { status: "done", kind: verdict.kind, sourceUrl: cand.url, oldFile };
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
  const opt = { ids: [], dry: false, state: null, archive: DEFAULT_ARCHIVE, targets: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry") opt.dry = true;
    else if (a === "--targets") opt.targets = argv[++i];
    else if (a === "--state") opt.state = argv[++i];
    else if (a === "--archive") opt.archive = path.resolve(argv[++i]);
    else opt.ids.push(a);
  }
  if (opt.targets) {
    const raw = (await fs.readFile(opt.targets, "utf-8")).trim();
    opt.ids.push(...(raw.startsWith("[") ? JSON.parse(raw) : raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)));
  }
  if (!opt.ids.length) { console.error("usage: rehost-thumbnails.mjs <ids...|--targets file> [--dry]"); process.exit(2); }

  const ctx = { publicDir: path.join(ROOT, "public"), archiveDir: opt.archive, dry: opt.dry };
  await fs.mkdir(ctx.archiveDir, { recursive: true });
  const statePath = opt.state || path.join(ctx.archiveDir, "rehost-state.json");
  const logPath = path.join(ctx.archiveDir, "log.csv");
  const state = await readJson(statePath, { done: {}, needs_manual: {} });
  if (!opt.dry && !(await exists(logPath))) await fs.writeFile(logPath, csvRow(["id", "old_file", "new_source_url", "kind"]) + "\n");

  const cases = JSON.parse(await fs.readFile(CASES_PATH, "utf-8"));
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
      state.done[id] = { kind: r.kind, sourceUrl: r.sourceUrl, sec };
      delete state.needs_manual[id];
      await fs.writeFile(CASES_PATH, JSON.stringify(cases, null, 2));
      await fs.appendFile(logPath, csvRow([id, r.oldFile, r.sourceUrl, r.kind]) + "\n");
    } else {
      state.needs_manual[id] = { queries: r.queries, tried: r.tried, sec };
    }
    await fs.writeFile(statePath, JSON.stringify(state, null, 2));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
