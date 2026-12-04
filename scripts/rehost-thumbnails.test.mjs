// scripts/rehost-thumbnails.mjs の単体テスト（ネットワーク/claude呼び出しは全てモック）
// 実行: node --test scripts/rehost-thumbnails.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs/promises";
import os from "os";
import path from "path";
import sharp from "sharp";
import { csvRow, orderCandidates, processCase, isFlatImage, listTargets, shardOf, channelMatchesCase } from "./rehost-thumbnails.mjs";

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
