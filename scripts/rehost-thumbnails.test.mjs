// scripts/rehost-thumbnails.mjs の単体テスト（ネットワーク/claude呼び出しは全てモック）
// 実行: node --test scripts/rehost-thumbnails.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs/promises";
import os from "os";
import path from "path";
import sharp from "sharp";
import { csvRow, orderCandidates, processCase, isFlatImage, listTargets, shardOf, channelMatchesCase, processManualCase, resolveManualFiles, imageReferencedByPage, doneSheetItems, readStateStrict, writeJsonAtomic, revalidateManualDone, rejectManualDone, approveManualReview } from "./rehost-thumbnails.mjs";
import { applyPatch } from "./apply-thumbnail-patch.mjs";
import { buildContactSheetHtml, sourceLabel } from "./lib/manual-contact-sheet.mjs";
import { isRedirectHostForbidden } from "./lib/image-source-policy.mjs";

async function mkCtx(t, deps) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rehost-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const pub = path.join(dir, "public");
  for (const d of ["thumbnails", "thumbnails-sm", "thumbnails-graph"]) await fs.mkdir(path.join(pub, d), { recursive: true });
  const ctx = { publicDir: pub, archiveDir: path.join(dir, "archive"), deps: { verifyMatch: async () => ({ match: true, reason: "ok" }), verifyYoutubeThumb: async () => ({ match: true, reason: "ok" }), ...deps } };
  return ctx;
}
const touch = (ctx, sub, name) => fs.writeFile(path.join(ctx.publicDir, sub, name), "x");
const exists = (p) => fs.access(p).then(() => true, () => false);

test("csvRow: カンマ/引用符をエスケープ", () => {
  assert.equal(csvRow(["a", "b,c", 'd"e']), 'a,"b,c","d""e"');
});

test("orderCandidates: 公式ページ→プレスリリース→YouTube の順、不明kindは除外", () => {
  const out = orderCandidates([
    { kind: "youtube", videoId: "aaaaaaaaaaa" },
    { kind: "press_release", url: "https://x/pr" },
    { kind: "bogus", url: "https://x/b" },
    { kind: "official_page", url: "https://x/o" },
  ]);
  assert.deepEqual(out.map((c) => c.kind), ["official_page", "press_release", "youtube"]);
});

test("processCase: 公式ページ採用 → 旧ファイルをarchiveへ移動しthumbnail更新", async (t) => {
  const ctx = await mkCtx(t, {
    search: async () => ({ candidates: [{ kind: "official_page", url: "https://www.milkbone.com/lick" }], queries: ["q1"] }),
    saveFromPage: async (id) => {
      const raw = Buffer.alloc(64 * 64 * 3); for (let i = 0; i < raw.length; i++) raw[i] = (i * 97) % 256;
      await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } }).jpeg().toFile(path.join(ctx.publicDir, "thumbnails", `${id}.jpg`));
      return `/thumbnails/${id}.jpg`;
    },
    fetchYouTubeInfo: async () => null,
  });
  await touch(ctx, "thumbnails", "c1.jpg"); await touch(ctx, "thumbnails-sm", "c1.webp"); await touch(ctx, "thumbnails-graph", "c1.jpg");
  const c = { id: "c1", title: "Lick", client: "Milk-Bone", agency: "Leo", link: "https://www.adsoftheworld.com/x", thumbnail: "/thumbnails/c1.jpg" };
  const r = await processCase(c, ctx);
  assert.equal(r.status, "done");
  assert.equal(r.kind, "brand");
  assert.equal(c.thumbnail, "/thumbnails/c1.jpg");
  assert.notEqual(await fs.readFile(path.join(ctx.publicDir, "thumbnails/c1.jpg"), "utf8"), "x", "新ファイルに置換");
  assert.equal(await fs.readFile(path.join(ctx.archiveDir, "thumbnails/c1.jpg"), "utf8"), "x");
  assert.ok(await exists(path.join(ctx.archiveDir, "thumbnails-graph/c1.jpg")));
});

test("processCase: 非公式ドメインは保存を試みず、全滅なら旧ファイルを復元してneeds_manual", async (t) => {
  let saved = 0;
  const ctx = await mkCtx(t, {
    search: async () => ({ candidates: [{ kind: "official_page", url: "https://random-blog.example.com/p" }], queries: ["q1", "q2"] }),
    saveFromPage: async () => { saved++; return null; },
    fetchYouTubeInfo: async () => null,
  });
  await touch(ctx, "thumbnails", "c2.jpg"); await touch(ctx, "thumbnails-sm", "c2.webp");
  const c = { id: "c2", title: "T", client: "Milk-Bone", agency: "Leo", link: "https://www.adsoftheworld.com/x", thumbnail: "/thumbnails/c2.jpg" };
  const r = await processCase(c, ctx);
  assert.equal(r.status, "needs_manual");
  assert.deepEqual(r.queries, ["[standard] q1", "[standard] q2", "[hard] q1", "[hard] q2", "[youtube] q1", "[youtube] q2"]);
  assert.equal(saved, 0);
  assert.ok(await exists(path.join(ctx.publicDir, "thumbnails/c2.jpg")), "復元されている");
  assert.ok(await exists(path.join(ctx.publicDir, "thumbnails-sm/c2.webp")));
  assert.equal(c.thumbnail, "/thumbnails/c2.jpg");
});

test("processCase: 検証済みvideoId持ちは検索せずホットリンクへ切替（保存しない）", async (t) => {
  let searched = 0;
  const ctx = await mkCtx(t, {
    search: async () => { searched++; return { candidates: [], queries: [] }; },
    saveFromPage: async () => null,
    fetchYouTubeInfo: async () => ({ title: "Lick to Review", author: "Milk-Bone" }),
  });
  await touch(ctx, "thumbnails", "c3.jpg");
  const c = { id: "c3", title: "Lick to Review", client: "Milk-Bone", link: "https://x", videoId: "abcdefghijk", thumbnail: "/thumbnails/c3.jpg" };
  const r = await processCase(c, ctx);
  assert.equal(r.status, "done");
  assert.equal(r.kind, "youtube");
  assert.equal(searched, 0);
  assert.equal(c.thumbnail, "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg");
  assert.ok(!(await exists(path.join(ctx.publicDir, "thumbnails/c3.jpg"))));
  assert.ok(await exists(path.join(ctx.archiveDir, "thumbnails/c3.jpg")));
});

test("processCase: 検索で見つけたYouTube候補は動画照合に通った時だけ採用", async (t) => {
  const ctx = await mkCtx(t, {
    search: async () => ({ candidates: [{ kind: "youtube", videoId: "abcdefghijk" }], queries: ["q"] }),
    saveFromPage: async () => null,
    fetchYouTubeInfo: async () => ({ title: "Totally unrelated cat video", author: "Cats" }),
  });
  await touch(ctx, "thumbnails", "c4.jpg");
  const c = { id: "c4", title: "Lick to Review", client: "Milk-Bone", link: "https://x", thumbnail: "/thumbnails/c4.jpg" };
  const r = await processCase(c, ctx);
  assert.equal(r.status, "needs_manual");
  assert.ok(await exists(path.join(ctx.publicDir, "thumbnails/c4.jpg")));
});

test("processCase: 保存後の画像が単色なら不採用にして旧ファイルを復元", async (t) => {
  const ctx = await mkCtx(t, {
    search: async () => ({ candidates: [{ kind: "official_page", url: "https://www.milkbone.com/x" }], queries: ["q"] }),
    saveFromPage: async (id) => {
      const p = path.join(ctx.publicDir, "thumbnails", `${id}.jpg`);
      await sharp({ create: { width: 64, height: 64, channels: 3, background: "#ffdd00" } }).jpeg().toFile(p);
      return `/thumbnails/${id}.jpg`;
    },
    fetchYouTubeInfo: async () => null,
  });
  await touch(ctx, "thumbnails", "c5.jpg");
  const c = { id: "c5", title: "T", client: "Milk-Bone", link: "https://x", thumbnail: "/thumbnails/c5.jpg" };
  const r = await processCase(c, ctx);
  assert.equal(r.status, "needs_manual");
  assert.equal(await fs.readFile(path.join(ctx.publicDir, "thumbnails/c5.jpg"), "utf8"), "x", "旧ファイルが復元");
});

test("isFlatImage: 単色true / ノイズfalse", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "flat-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const flat = path.join(dir, "f.png"), noisy = path.join(dir, "n.png");
  await sharp({ create: { width: 32, height: 32, channels: 3, background: "#ffdd00" } }).png().toFile(flat);
  const raw = Buffer.alloc(32 * 32 * 3); for (let i = 0; i < raw.length; i++) raw[i] = (i * 97) % 256;
  await sharp(raw, { raw: { width: 32, height: 32, channels: 3 } }).png().toFile(noisy);
  assert.equal(await isFlatImage(flat), true);
  assert.equal(await isFlatImage(noisy), false);
});

const noisePage = (ctx) => async (id) => {
  const raw = Buffer.alloc(64 * 64 * 3); for (let i = 0; i < raw.length; i++) raw[i] = (i * 97) % 256;
  await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } }).jpeg().toFile(path.join(ctx.publicDir, "thumbnails", `${id}.jpg`));
  return `/thumbnails/${id}.jpg`;
};

test("processCase: 一致判定が不一致なら新ファイルを消して旧ファイルを復元", async (t) => {
  const ctx = await mkCtx(t, {
    search: async () => ({ candidates: [{ kind: "official_page", url: "https://www.milkbone.com/x" }], queries: ["q"] }),
    saveFromPage: (id) => noisePage(ctx)(id),
    fetchYouTubeInfo: async () => null,
    verifyMatch: async () => ({ match: false, reason: "別の案件" }),
  });
  await touch(ctx, "thumbnails", "c6.jpg");
  const c = { id: "c6", title: "T", client: "Milk-Bone", link: "https://x", thumbnail: "/thumbnails/c6.jpg" };
  const r = await processCase(c, ctx);
  assert.equal(r.status, "needs_manual");
  assert.equal(await fs.readFile(path.join(ctx.publicDir, "thumbnails/c6.jpg"), "utf8"), "x");
  assert.ok(r.tried.some((x) => String(x.result).startsWith("match-false")));
});

test("processCase: 標準段で全滅しても hard 段の候補で採用される（段を進める）", async (t) => {
  const stages = [];
  const ctx = await mkCtx(t, {
    search: async (c, { stage }) => { stages.push(stage); return { candidates: stage === "hard" ? [{ kind: "official_page", url: "https://www.milkbone.com/y" }] : [], queries: ["q"] }; },
    saveFromPage: (id) => noisePage(ctx)(id),
    fetchYouTubeInfo: async () => null,
  });
  await touch(ctx, "thumbnails", "c7.jpg");
  const c = { id: "c7", title: "T", client: "Milk-Bone", link: "https://x", thumbnail: "/thumbnails/c7.jpg" };
  const r = await processCase(c, ctx);
  assert.equal(r.status, "done");
  assert.deepEqual(stages, ["standard", "hard"]);
});

test("processCase: 検索YouTubeは公式チャンネルでなければ不採用", async (t) => {
  const ctx = await mkCtx(t, {
    search: async () => ({ candidates: [{ kind: "youtube", videoId: "abcdefghijk" }], queries: ["q"] }),
    saveFromPage: async () => null,
    fetchYouTubeInfo: async () => ({ title: "Lick to Review Milk-Bone", author: "Random Reuploader" }),
  });
  await touch(ctx, "thumbnails", "c8.jpg");
  const c = { id: "c8", title: "Lick to Review", client: "Milk-Bone", link: "https://x", thumbnail: "/thumbnails/c8.jpg" };
  const r = await processCase(c, ctx);
  assert.equal(r.status, "needs_manual");
  assert.ok(r.tried.some((x) => String(x.result).startsWith("channel-not-official")));
});

test("processCase: 公式チャンネル+題名一致+サムネ一致ならホットリンク採用", async (t) => {
  const ctx = await mkCtx(t, {
    search: async () => ({ candidates: [{ kind: "youtube", videoId: "abcdefghijk" }], queries: ["q"] }),
    saveFromPage: async () => null,
    fetchYouTubeInfo: async () => ({ title: "Lick to Review", author: "Milk-Bone" }),
  });
  await touch(ctx, "thumbnails", "c9.jpg");
  const c = { id: "c9", title: "Lick to Review", client: "Milk-Bone", link: "https://x", thumbnail: "/thumbnails/c9.jpg" };
  const r = await processCase(c, ctx);
  assert.equal(r.status, "done");
  assert.equal(c.thumbnail, "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg");
  assert.equal(c.videoId, "abcdefghijk");
});

test("listTargets: videoId持ち未切替=switch / 禁止ホストlinkでvideoIdなし=search / 他は対象外", () => {
  const cases = [
    { id: "a", videoId: "abcdefghijk", thumbnail: "/thumbnails/a.jpg", link: "https://x.com" },
    { id: "b", videoId: "abcdefghijk", thumbnail: "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg", link: "https://x.com" },
    { id: "c", thumbnail: "/thumbnails/c.jpg", link: "https://www.adsoftheworld.com/x" },
    { id: "d", thumbnail: "/thumbnails/d.jpg", link: "https://brand.com/x" },
  ];
  assert.deepEqual(listTargets(cases), [{ id: "a", mode: "switch" }, { id: "c", mode: "search" }]);
});

test("shardOf: i/n で重複なく分割、指定なしは全件", () => {
  const ids = ["a", "b", "c", "d", "e"];
  assert.deepEqual(shardOf(ids, "0/3"), ["a", "d"]);
  assert.deepEqual(shardOf(ids, "1/3"), ["b", "e"]);
  assert.deepEqual(shardOf(ids, null), ids);
});

test("channelMatchesCase: クライアント/代理店名を含むチャンネルだけ公式", () => {
  const c = { client: "Milk-Bone", agency: "Leo Burnett" };
  assert.equal(channelMatchesCase("Milk-Bone", c), true);
  assert.equal(channelMatchesCase("Random Reuploader", c), false);
});

// ───────── --manual モード ─────────
const mcase = () => ({ id: "m1", title: "Safe Drive", client: "Danish Road Safety Council", agency: "&Co.", link: "https://www.adsoftheworld.com/x", thumbnail: "/thumbnails/m1.jpg" });
const setupManual = async (t, deps, id = "m1") => {
  const ctx = await mkCtx(t, { fetchYouTubeInfo: async () => null, ...deps });
  await touch(ctx, "thumbnails", `${id}.jpg`);
  return ctx;
};

test("manual page: 名前トークン不一致でも officialEvidence があれば採用し監査証跡を残す", async (t) => {
  const saves = [];
  const ctx = await setupManual(t, {
    fetchPageHtml: async () => ({ html: '<img src="https://cdn.sikkertrafik.dk/a/b.jpg">' }),
    saveImage: async (id, url) => { saves.push(url); return noisePage(ctx)(id); },
    saveFromPage: async () => { throw new Error("使わない"); },
  });
  const c = mcase();
  const r = await processManualCase(c, { id: "m1", status: "found", kind: "official_page", pageUrl: "https://sikkertrafik.dk/kampagne", imageUrl: "https://cdn.sikkertrafik.dk/a/b.jpg", evidence: "ev", officialEvidence: "kampagnens eget domæne" }, ctx);
  assert.equal(r.status, "done");
  assert.equal(r.manualOfficial, "kampagnens eget domæne");
  assert.equal(r.manualEvidence, "ev");
  assert.deepEqual(saves, ["https://cdn.sikkertrafik.dk/a/b.jpg"]);
  assert.equal(c.thumbnail, "/thumbnails/m1.jpg");
});

test("manual page: officialEvidence 無しなら従来通り policy:not-official で不採用・旧ファイル復元", async (t) => {
  let saved = 0;
  const ctx = await setupManual(t, { fetchPageHtml: async () => ({ html: "" }), saveImage: async () => { saved++; return null; }, saveFromPage: async () => { saved++; return null; } });
  const r = await processManualCase(mcase(), { id: "m1", status: "found", kind: "official_page", pageUrl: "https://sikkertrafik.dk/k", imageUrl: "https://sikkertrafik.dk/i.jpg", evidence: "ev" }, ctx);
  assert.equal(r.status, "needs_manual");
  assert.ok(r.tried.some((x) => x.result === "policy:not-official"));
  assert.equal(saved, 0);
  assert.equal(await fs.readFile(path.join(ctx.publicDir, "thumbnails/m1.jpg"), "utf8"), "x");
});

test("manual page: 禁止ホスト/業界メディア/SNS は officialEvidence があっても必ず不採用", async (t) => {
  let saved = 0;
  const ctx = await setupManual(t, { fetchPageHtml: async () => ({ html: "" }), saveImage: async () => { saved++; return null; }, saveFromPage: async () => { saved++; return null; } });
  for (const pageUrl of ["https://www.adsoftheworld.com/c", "https://vimeo.com/1", "https://www.thedrum.com/news/x", "https://www.instagram.com/p/1", "https://www.canneslions.com/w"]) {
    const r = await processManualCase(mcase(), { id: "m1", status: "found", kind: "official_page", pageUrl, imageUrl: "https://sikkertrafik.dk/i.jpg", evidence: "e", officialEvidence: "official!" }, ctx);
    assert.equal(r.status, "needs_manual", pageUrl);
  }
  assert.equal(saved, 0);
});

test("manual page: imageUrl が参照されず別サイトなら従来のページ画像抽出へフォールバック（手動公式を override で通す）", async (t) => {
  let imgSaves = 0, opts;
  const ctx = await setupManual(t, {
    fetchPageHtml: async () => ({ html: "<html>no images</html>" }),
    saveImage: async () => { imgSaves++; return null; },
    saveFromPage: async (id, url, c, o) => { opts = o; return noisePage(ctx)(id); },
  });
  const r = await processManualCase(mcase(), { id: "m1", status: "found", kind: "official_page", pageUrl: "https://andco.dk/work", imageUrl: "https://elsewhere.example.net/z.jpg", evidence: "e", officialEvidence: "agency site" }, ctx);
  assert.equal(r.status, "done");
  assert.equal(imgSaves, 0);
  assert.deepEqual(opts.overrides.byCase.m1, ["andco.dk"]);
});

test("manual page: 一致判定 false は失敗扱いで次の alternate を試す", async (t) => {
  const ctx = await setupManual(t, {
    fetchPageHtml: async () => ({ html: "" }),
    saveImage: (id) => noisePage(ctx)(id),
    verifyMatch: async (c, f) => ({ match: !String(f).includes("never"), reason: "r" }),
  });
  let n = 0;
  ctx.deps.verifyMatch = async () => ({ match: ++n > 1, reason: "別案件" });
  const r = await processManualCase(mcase(), { id: "m1", status: "found", kind: "official_page", pageUrl: "https://a.sikkertrafik.dk/1", imageUrl: "https://a.sikkertrafik.dk/1.jpg", evidence: "e", officialEvidence: "o",
    alternates: [{ kind: "official_page", pageUrl: "https://a.sikkertrafik.dk/2", imageUrl: "https://a.sikkertrafik.dk/2.jpg", evidence: "e2", officialEvidence: "o2" }] }, ctx);
  assert.equal(r.status, "done");
  assert.equal(r.sourceUrl, "https://a.sikkertrafik.dk/2");
  assert.equal(r.manualOfficial, "o2");
});

test("manual youtube: チャンネル名不一致でも officialEvidence で採用（ホットリンク・保存しない）", async (t) => {
  const ctx = await setupManual(t, { fetchYouTubeInfo: async () => ({ title: "Safe Drive", author: "Rådet for Sikker Trafik" }), saveImage: async () => { throw new Error("no"); }, saveFromPage: async () => { throw new Error("no"); } });
  const c = mcase();
  const r = await processManualCase(c, { id: "m1", status: "found", kind: "youtube", videoId: "abcdefghijk", channel: "Rådet for Sikker Trafik", evidence: "ev", officialEvidence: "channel linked from sikkertrafik.dk" }, ctx);
  assert.equal(r.status, "done");
  assert.equal(r.kind, "youtube");
  assert.equal(c.thumbnail, "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg");
  assert.equal(c.videoId, "abcdefghijk");
  assert.equal(r.manualOfficial, "channel linked from sikkertrafik.dk");
  assert.ok(!r.needsHumanReview);
});

test("manual youtube: 動画照合が落ちても officialEvidence+evidence があれば採用し needsHumanReview を立てる", async (t) => {
  const ctx = await setupManual(t, { fetchYouTubeInfo: async () => ({ title: "Helt anden titel", author: "Rådet for Sikker Trafik" }) });
  const r = await processManualCase(mcase(), { id: "m1", status: "found", kind: "youtube", videoId: "abcdefghijk", evidence: "ev", officialEvidence: "own channel" }, ctx);
  assert.equal(r.status, "done");
  assert.equal(r.needsHumanReview, true);
});

test("manual youtube: officialEvidence 無し・動画不在・サムネ不一致は不採用", async (t) => {
  const mk = (info, deps = {}) => setupManual(t, { fetchYouTubeInfo: async () => info, ...deps });
  let ctx = await mk({ title: "Helt anden titel", author: "Ukendt" });
  assert.equal((await processManualCase(mcase(), { id: "m1", status: "found", kind: "youtube", videoId: "abcdefghijk", evidence: "e" }, ctx)).status, "needs_manual");
  ctx = await mk(null);
  assert.equal((await processManualCase(mcase(), { id: "m1", status: "found", kind: "youtube", videoId: "abcdefghijk", evidence: "e", officialEvidence: "o" }, ctx)).status, "needs_manual");
  ctx = await mk({ title: "Safe Drive", author: "x" }, { verifyYoutubeThumb: async () => ({ match: false, reason: "別物" }) });
  assert.equal((await processManualCase(mcase(), { id: "m1", status: "found", kind: "youtube", videoId: "abcdefghijk", evidence: "e", officialEvidence: "o" }, ctx)).status, "needs_manual");
});

test("manual: status not_found は処理せず needs_manual（alternates も使わない）", async (t) => {
  const ctx = await setupManual(t, {});
  const r = await processManualCase(mcase(), { id: "m1", status: "not_found", evidence: "none", alternates: [{ kind: "youtube", videoId: "abcdefghijk", evidence: "LOW" }] }, ctx);
  assert.equal(r.status, "needs_manual");
  assert.ok(await exists(path.join(ctx.publicDir, "thumbnails/m1.jpg")));
});

test("resolveManualFiles: glob とファイル名の両方を解決", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mf-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const n of ["result_0.json", "result_2.json", "batch_0.json"]) await fs.writeFile(path.join(dir, n), "[]");
  const g = await resolveManualFiles([path.join(dir, "result_*.json")]);
  assert.deepEqual(g.map((p) => path.basename(p)), ["result_0.json", "result_2.json"]);
  const f = await resolveManualFiles([path.join(dir, "batch_0.json")]);
  assert.equal(f.length, 1);
});

test("applyPatch: 手動モードの done レコード（追加フィールド付き）をそのまま適用できる", () => {
  const cases = [{ id: "a", thumbnail: "/thumbnails/a.jpg" }];
  const r = applyPatch(cases, { a: { kind: "youtube", thumbnail: "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg", videoId: "abcdefghijk", manualOfficial: "o", manualEvidence: "e", needsHumanReview: true } });
  assert.equal(r.applied, 1);
  assert.equal(cases[0].videoId, "abcdefghijk");
});

test("manual page: imageUrl が SNS/汎用プラットフォーム/業界メディアなら officialEvidence があっても不採用", async (t) => {
  let saved = 0;
  const ctx = await setupManual(t, { fetchPageHtml: async () => ({ html: "" }), saveImage: async () => { saved++; return null; }, saveFromPage: async () => { saved++; return null; } });
  for (const imageUrl of ["https://64.media.tumblr.com/a.jpg", "https://live.staticflickr.com/a.jpg", "https://www.flickr.com/a.jpg", "https://i.pinimg.com/a.jpg", "https://foo.wixsite.com/a.jpg", "https://www.thedrum.com/a.jpg", "https://www.instagram.com/a.jpg"]) {
    const r = await processManualCase(mcase(), { id: "m1", status: "found", kind: "official_page", pageUrl: "https://sikkertrafik.dk/k", imageUrl, evidence: "e", officialEvidence: "official" }, ctx);
    assert.equal(r.status, "needs_manual", imageUrl);
  }
  assert.equal(saved, 0);
});

test("imageReferencedByPage: パスだけの一致は認めず、共有ホスティング/2階層サフィックスを同一サイト扱いしない", () => {
  // パスだけ一致（別ホスト）は不可
  assert.equal(imageReferencedByPage('<img src="/media/abcdef123456.jpg">', "https://evil.example.net/media/abcdef123456.jpg", "https://brand.com/p"), false);
  // 完全URLがHTMLに載っていれば可
  assert.equal(imageReferencedByPage('<img src="https://cdn.other.net/a/b.jpg">', "https://cdn.other.net/a/b.jpg", "https://brand.com/p"), true);
  // 同一サイトのサブドメインは可
  assert.equal(imageReferencedByPage("", "https://img.brand.com/a.jpg", "https://www.brand.com/p"), true);
  // 共有ホスティングのテナントは別サイト
  assert.equal(imageReferencedByPage("", "https://aaa.cloudfront.net/a.jpg", "https://bbb.cloudfront.net/p"), false);
  assert.equal(imageReferencedByPage("", "https://x.herokuapp.com/a.jpg", "https://y.herokuapp.com/p"), false);
  assert.equal(imageReferencedByPage("", "https://a.github.io/a.jpg", "https://b.github.io/p"), false);
  assert.equal(imageReferencedByPage("", "https://a.netlify.app/a.jpg", "https://b.netlify.app/p"), false);
  assert.equal(imageReferencedByPage("", "https://a.wixsite.com/x/a.jpg", "https://b.wixsite.com/p"), false);
  // 同一テナントなら可
  assert.equal(imageReferencedByPage("", "https://a.cloudfront.net/a.jpg", "https://a.cloudfront.net/p"), true);
  // 公的2階層サフィックス（co.uk, gov.uk, com.au, co.jp, com.br）は別組織を同一視しない
  for (const [a, b] of [["a.co.uk", "b.co.uk"], ["a.gov.uk", "b.gov.uk"], ["a.com.au", "b.com.au"], ["a.co.jp", "b.co.jp"], ["a.com.br", "b.com.br"]]) {
    assert.equal(imageReferencedByPage("", `https://${a}/i.jpg`, `https://${b}/p`), false, `${a} vs ${b}`);
  }
  assert.equal(imageReferencedByPage("", "https://img.a.co.uk/i.jpg", "https://www.a.co.uk/p"), true);
});

test("isRedirectHostForbidden: 禁止/未確認/YouTube/汎用プラットフォーム/業界メディア", () => {
  for (const u of ["https://adsoftheworld.com/x", "https://www.youtube.com/x", "https://x.tumblr.com/a", "https://www.thedrum.com/a", "https://www.instagram.com/a"]) assert.equal(isRedirectHostForbidden(u), true, u);
  for (const u of ["https://brand.com/a", "https://cdn.brand.co.uk/a.jpg"]) assert.equal(isRedirectHostForbidden(u), false, u);
});

test("readStateStrict/writeJsonAtomic: 原子的に書き、壊れた state はバックアップして中断、欠けたキーは補う", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "st-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const p = path.join(dir, "s.json");
  const fresh = await readStateStrict(p);
  assert.deepEqual(fresh, { done: {}, needs_manual: {} });
  await writeJsonAtomic(p, { done: { a: { kind: "youtube" } } });
  assert.deepEqual((await fs.readdir(dir)).filter((n) => n.includes(".tmp")), []);
  const partial = await readStateStrict(p);
  assert.deepEqual(partial.needs_manual, {});
  assert.equal(partial.done.a.kind, "youtube");
  await fs.writeFile(p, "{ broken");
  await assert.rejects(() => readStateStrict(p), /parse|壊れ/i);
  assert.equal(await fs.readFile(p, "utf-8"), "{ broken");
  assert.ok((await fs.readdir(dir)).some((n) => n.startsWith("s.json.corrupt-")));
});

test("buildContactSheetHtml: YouTube は ytimg ホットリンク、保存画像はローカル参照、PNG は作らない", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cs-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const items = [
    { id: "yt-case", kind: "youtube", status: "done", oldSrc: "file:///old/yt-case.jpg", newSrc: "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg", channel: "Heineken", sourceUrl: "https://www.youtube.com/watch?v=abcdefghijk", manualOfficial: true, needsHumanReview: true },
    { id: "pg-case", kind: "official_page", status: "done", oldSrc: "file:///old/pg.jpg", newSrc: "file:///new/pg-case.jpg", sourceUrl: "https://www.le.pub/x" },
    { id: "fail-case", kind: "official_page", status: "needs_manual", oldSrc: "file:///old/f.jpg", newSrc: null, reason: "match-false" },
  ];
  const file = await buildContactSheetHtml(items, dir);
  assert.equal(path.basename(file), "contact_manual.html");
  const html = await fs.readFile(file, "utf-8");
  assert.match(html, /https:\/\/i\.ytimg\.com\/vi\/abcdefghijk\/hqdefault\.jpg/);
  assert.match(html, /file:\/\/\/new\/pg-case\.jpg/);
  for (const w of ["Heineken", "le.pub", "manualOfficial", "REVIEW", "match-false", "yt-case", "official_page"]) assert.ok(html.includes(w), w);
  assert.deepEqual((await fs.readdir(dir)).filter((n) => n.endsWith(".png")), []);
});

test("sourceLabel: YouTube はチャンネル名、ページはホスト、manualOfficial は印を付ける", () => {
  assert.equal(sourceLabel({ kind: "youtube", channel: "Heineken" }), "Heineken");
  assert.equal(sourceLabel({ kind: "official_page", sourceUrl: "https://www.le.pub/x" }), "le.pub");
  assert.equal(sourceLabel({ kind: "youtube", channel: "Z", manualOfficial: true }), "Z [manualOfficial]");
  assert.equal(sourceLabel({ kind: "youtube" }), "");
});

test("doneSheetItems: state.done の全レコードを oldSrc/newSrc 付きの項目にする（YouTube は ytimg URL のまま）", async (t) => {
  const ctx = await setupManual(t, {});
  await fs.mkdir(path.join(ctx.archiveDir, "thumbnails"), { recursive: true });
  await fs.writeFile(path.join(ctx.archiveDir, "thumbnails", "a.jpg"), "x");
  await touch(ctx, "thumbnails", "b.jpg");
  const state = { done: {
    a: { kind: "youtube", sourceUrl: "https://www.youtube.com/watch?v=abcdefghijk", thumbnail: "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg", channel: "Ch" },
    b: { kind: "official_page", sourceUrl: "https://x.example.com/p", thumbnail: "/thumbnails/b.jpg", manualOfficial: "ev", needsHumanReview: true },
  } };
  const items = await doneSheetItems(state, ctx);
  assert.deepEqual(items.map((i) => i.id), ["a", "b"]);
  assert.equal(items[0].channel, "Ch");
  assert.equal(items[0].newSrc, "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg");
  assert.match(items[0].oldSrc, /^file:.*a\.jpg$/);
  assert.match(items[1].newSrc, /^file:.*b\.jpg$/);
  assert.equal(items[1].manualOfficial, true);
  assert.equal(items[1].needsHumanReview, true);
});

test("revalidateManualDone: 新ルールに反する done は新画像を消し旧ファイルを復元して needs_manual に移す", async (t) => {
  const ctx = await setupManual(t, { fetchPageHtml: async () => ({ html: "" }) });
  await fs.mkdir(path.join(ctx.archiveDir, "thumbnails"), { recursive: true });
  await fs.writeFile(path.join(ctx.archiveDir, "thumbnails", "bad.jpg"), "OLD");
  await touch(ctx, "thumbnails", "bad.jpg"); // 新画像（置換後）
  await touch(ctx, "thumbnails", "good.jpg");
  const state = { done: {
    bad: { kind: "official_page", sourceUrl: "https://brand.com/p", thumbnail: "/thumbnails/bad.jpg" },
    good: { kind: "official_page", sourceUrl: "https://brand.com/q", thumbnail: "/thumbnails/good.jpg" },
  }, needs_manual: {} };
  const entries = [
    { id: "bad", status: "found", kind: "official_page", pageUrl: "https://brand.com/p", imageUrl: "https://64.media.tumblr.com/a.jpg" },
    { id: "good", status: "found", kind: "official_page", pageUrl: "https://brand.com/q", imageUrl: "https://img.brand.com/a.jpg" },
  ];
  const rv = await revalidateManualDone(state, entries, ctx);
  assert.deepEqual(rv.reverted.map((r) => r.id), ["bad"]);
  assert.ok(state.needs_manual.bad);
  assert.equal(state.done.bad, undefined);
  assert.ok(state.done.good);
  assert.equal(await fs.readFile(path.join(ctx.publicDir, "thumbnails", "bad.jpg"), "utf-8"), "OLD");
  assert.ok(await exists(path.join(ctx.publicDir, "thumbnails", "good.jpg")));
});

test("rejectManualDone: 旧ファイルを archive から復元・新画像を消し、needs_manual(human-review:rejected) に移す。他の done は触らない", async (t) => {
  const ctx = await mkCtx(t, {});
  await fs.mkdir(path.join(ctx.archiveDir, "thumbnails"), { recursive: true });
  await fs.writeFile(path.join(ctx.archiveDir, "thumbnails", "r1.jpg"), "old");
  await touch(ctx, "thumbnails", "r1.jpg"); // 新画像
  await fs.writeFile(path.join(ctx.publicDir, "thumbnails", "r1.jpg"), "new");
  const state = { done: { r1: { kind: "official_page", sourceUrl: "https://x.example/a", thumbnail: "/thumbnails/r1.jpg" }, keep: { kind: "youtube", sourceUrl: "https://y" } }, needs_manual: {} };
  const rv = await rejectManualDone(state, ["r1", "nope"], ctx);
  assert.deepEqual(rv.rejected, ["r1"]);
  assert.deepEqual(rv.notFound, ["nope"]);
  assert.equal(await fs.readFile(path.join(ctx.publicDir, "thumbnails", "r1.jpg"), "utf-8"), "old");
  assert.ok(!state.done.r1 && state.done.keep);
  assert.equal(state.needs_manual.r1.tried[0].result, "human-review:rejected");
});

test("approveManualReview: needsHumanReview フラグだけ外す", () => {
  const state = { done: { a: { kind: "youtube", needsHumanReview: true, manualOfficial: "e" }, b: { kind: "youtube" } }, needs_manual: {} };
  const rv = approveManualReview(state, ["a", "b", "zz"]);
  assert.deepEqual(rv.approved, ["a"]);
  assert.ok(!("needsHumanReview" in state.done.a));
  assert.equal(state.done.a.manualOfficial, "e");
});
