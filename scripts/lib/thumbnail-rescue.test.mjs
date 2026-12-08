// cc の thumbnail-unverified 救済の単体テスト（実Claude CLI・実ネットワーク・実描画・実ファイル(本番)なし。deps注入＋一時dir）。
// 方針: タイトルカードは最後の手段。公式画像（standard/hard/youtube 全段）→ 保留キューで再挑戦（計3回・7日以内）→ 使い切った時だけカード。
// 実行: node --test scripts/lib/thumbnail-rescue.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { rescueThumbnail, listDueRetries, loadPending, discardRescueArtifacts, enqueuePending, pruneQueue, retryDisposition, settleQueueEntry, releaseQueueEntry, shouldSkipRediscovery, rescueSlotAvailable, keyOf, classifyQueue, expiredRejection, EXPIRED_REASON } from "./thumbnail-rescue.mjs";

const cand = { title: "テスト作品", client: "テスト社", agency: "代理店", year: 2026, link: "https://example.com/a", youtube_id: "" };

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rescue-test-"));
  return { publicDir: "/pub", archiveDir: "/arc", pendingPath: path.join(dir, "pending.json"), lastResortPath: path.join(dir, "last-resort.json"), dir };
}
const day = (n) => new Date(Date.UTC(2026, 11, 8 + n, 3, 0, 0));
const fail = (extra = {}) => async () => ({ status: "needs_manual", queries: ["[standard] q"], tried: [{ stage: "standard", kind: "official_page", url: "https://brand.example/p", result: "policy:blocked-host" }], ...extra });

test("公式画像が見つかれば採用し、カードは作らず保留にも入れない", async () => {
  const o = await setup();
  let cardCalled = false;
  const r = await rescueThumbnail("case-1", cand, {
    ...o,
    now: day(0),
    deps: {
      processCase: async (c) => { c.thumbnail = "/thumbnails/case-1.jpg"; return { status: "done", kind: "official_page", sourceUrl: "https://brand.example/p" }; },
      produceCard: async () => { cardCalled = true; return { written: ["case-1"] }; },
    },
  });
  assert.deepEqual(r, { thumbnail: "/thumbnails/case-1.jpg", videoId: "", kind: "official_page", sourceUrl: "https://brand.example/p" });
  assert.equal(cardCalled, false);
  assert.deepEqual(await loadPending(o.pendingPath), []);
});

test("探索は standard/hard/youtube の全段を使う（保存禁止ポリシーは processCase 側で維持）", async () => {
  const o = await setup();
  let seen;
  await rescueThumbnail("case-2", cand, { ...o, now: day(0), deps: { processCase: async (c, ctx) => { seen = ctx; return fail()(); }, produceCard: async () => assert.fail("1回目でカード不可") } });
  assert.deepEqual(seen.stages, ["standard", "hard", "youtube"]);
  assert.equal(seen.dry, false);
});

test("1回目の失敗ではタイトルカードを作らず、保留キューに入る", async () => {
  const o = await setup();
  let cardCalled = false;
  const r = await rescueThumbnail("case-3", cand, { ...o, now: day(0), deps: { processCase: fail(), produceCard: async () => { cardCalled = true; return { written: ["case-3"] }; } } });
  assert.equal(cardCalled, false);
  assert.equal(r.pending, true);
  assert.ok(r.error, "呼び出し側が却下せず保留と分かるよう error 文字列は持つ");
  const q = await loadPending(o.pendingPath);
  assert.equal(q.length, 1);
  assert.equal(q[0].attempts, 1);
  assert.equal(q[0].cand.title, "テスト作品");
  assert.equal(q[0].history[0].tried[0].result, "policy:blocked-host", "各段で何を試して何故駄目だったかを記録");
});

test("同じ日の再実行では再挑戦しない（試行回数を消費しない）", async () => {
  const o = await setup();
  let n = 0;
  const deps = { processCase: async () => { n++; return fail()(); }, produceCard: async () => assert.fail("card不可") };
  await rescueThumbnail("a", cand, { ...o, now: day(0), deps });
  const r = await rescueThumbnail("b", cand, { ...o, now: day(0), deps });
  assert.equal(n, 1);
  assert.equal(r.pending, true);
  assert.equal((await loadPending(o.pendingPath))[0].attempts, 1);
});

test("listDueRetries: 当日試した分は含めず、翌日以降は含める", async () => {
  const o = await setup();
  await rescueThumbnail("a", cand, { ...o, now: day(0), deps: { processCase: fail(), produceCard: async () => assert.fail("x") } });
  assert.equal((await listDueRetries({ pendingPath: o.pendingPath, now: day(0) })).length, 0);
  const due = await listDueRetries({ pendingPath: o.pendingPath, now: day(1) });
  assert.equal(due.length, 1);
  assert.equal(due[0].cand.title, "テスト作品");
});

test("再挑戦で公式画像が見つかっても、採用が確定するまで保留に残す（試行回数は消費しない）", async () => {
  const o = await setup();
  await rescueThumbnail("a", cand, { ...o, now: day(0), deps: { processCase: fail(), produceCard: async () => assert.fail("x") } });
  const r = await rescueThumbnail("a2", cand, { ...o, now: day(1), deps: { processCase: async (c) => { c.thumbnail = "/thumbnails/a2.jpg"; return { status: "done", kind: "official_page" }; }, produceCard: async () => assert.fail("x") } });
  assert.equal(r.kind, "official_page");
  const q = await loadPending(o.pendingPath);
  assert.equal(q.length, 1);
  assert.equal(q[0].attempts, 1);
  await releaseQueueEntry(o.pendingPath, cand);
  assert.deepEqual(await loadPending(o.pendingPath), []);
});

test("YouTube ホットリンクはタイトルカードより先に試され、採用されればカードは作らない", async () => {
  const o = await setup();
  const calls = [];
  const r = await rescueThumbnail("case-y", cand, {
    ...o,
    now: day(0),
    deps: {
      processCase: async (c, ctx) => { calls.push(`official:${ctx.stages.join(",")}`); c.thumbnail = "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg"; c.videoId = "abcdefghijk"; return { status: "done", kind: "youtube", sourceUrl: "https://www.youtube.com/watch?v=abcdefghijk" }; },
      produceCard: async () => { calls.push("card"); return { written: ["case-y"] }; },
    },
  });
  assert.deepEqual(calls, ["official:standard,hard,youtube"]);
  assert.equal(r.kind, "youtube");
  assert.equal(r.videoId, "abcdefghijk");
});

test("再挑戦を使い切った（3回目の失敗）時だけタイトルカード。last-resort の印と試した手の記録を残す", async () => {
  const o = await setup();
  const calls = [];
  const deps = { processCase: async () => { calls.push("official"); return fail()(); }, produceCard: async (a) => { calls.push("card"); return { written: [a.ids[0]], refused: [] }; } };
  const r1 = await rescueThumbnail("a", cand, { ...o, now: day(0), deps });
  const r2 = await rescueThumbnail("a", cand, { ...o, now: day(1), deps });
  assert.equal(r1.pending, true);
  assert.equal(r2.pending, true);
  assert.deepEqual(calls, ["official", "official"], "ここまでカードなし");
  const r3 = await rescueThumbnail("a3", cand, { ...o, now: day(3), deps });
  assert.deepEqual(calls, ["official", "official", "official", "card"], "公式画像の3回目が先、その後にカード");
  assert.equal(r3.kind, "titlecard");
  assert.equal(r3.lastResort, true);
  assert.equal(r3.thumbnail, "/thumbnails/a3.jpg");
  const q3 = await loadPending(o.pendingPath);
  assert.equal(q3.length, 1, "採用確定まで保留に残す");
  assert.equal(q3[0].lastResortReached, true);
  assert.equal(q3[0].attempts, 3);
  const rec = JSON.parse(await fs.readFile(o.lastResortPath, "utf8"));
  assert.equal(rec.length, 1);
  assert.equal(rec[0].id, "a3");
  assert.equal(rec[0].attempts, 3);
  assert.equal(rec[0].history.length, 3);
  assert.equal(rec[0].history[0].tried[0].result, "policy:blocked-host");
});

test("7日を超えた保留は、次の失敗でカードに進む（回数未達でも）", async () => {
  const o = await setup();
  const deps = { processCase: fail(), produceCard: async (a) => ({ written: [a.ids[0]], refused: [] }) };
  await rescueThumbnail("a", cand, { ...o, now: day(0), deps });
  const r = await rescueThumbnail("a2", cand, { ...o, now: day(8), deps });
  assert.equal(r.lastResort, true);
});

test("カード生成も失敗なら error（pending でない）を返し投げない。保留は残す", async () => {
  const o = await setup();
  const deps = { processCase: fail(), produceCard: async () => { throw new Error("browser missing"); } };
  await rescueThumbnail("a", cand, { ...o, now: day(0), deps });
  await rescueThumbnail("a", cand, { ...o, now: day(1), deps });
  const r = await rescueThumbnail("a", cand, { ...o, now: day(2), deps });
  assert.ok(r.error);
  assert.ok(!r.pending);
  assert.equal((await loadPending(o.pendingPath)).length, 1);
});

test("discardRescueArtifacts: 救済が作った画像3種・manifest・run-state・last-resort 記録を全部消す（他idは残す）", async () => {
  const o = await setup();
  const publicDir = path.join(o.dir, "public");
  const archiveDir = path.join(o.dir, "archive");
  for (const [d, ext] of [["thumbnails", "jpg"], ["thumbnails-sm", "webp"], ["thumbnails-graph", "jpg"]]) {
    await fs.mkdir(path.join(publicDir, d), { recursive: true });
    await fs.writeFile(path.join(publicDir, d, `x1.${ext}`), "a");
    await fs.writeFile(path.join(publicDir, d, `keep.${ext}`), "b");
  }
  await fs.mkdir(path.join(archiveDir, "titlecards"), { recursive: true });
  await fs.writeFile(path.join(archiveDir, "titlecards", "manifest.json"), JSON.stringify({ version: 1, entries: { x1: { id: "x1" }, keep: { id: "keep" } } }));
  await fs.writeFile(path.join(archiveDir, "run-state-titlecards.json"), JSON.stringify({ done: { x1: { kind: "titlecard" }, keep: { kind: "titlecard" } } }));
  await fs.writeFile(o.lastResortPath, JSON.stringify([{ id: "x1" }, { id: "keep" }]));
  await discardRescueArtifacts("x1", { publicDir, archiveDir, lastResortPath: o.lastResortPath });
  for (const [d, ext] of [["thumbnails", "jpg"], ["thumbnails-sm", "webp"], ["thumbnails-graph", "jpg"]]) {
    await assert.rejects(fs.access(path.join(publicDir, d, `x1.${ext}`)));
    await fs.access(path.join(publicDir, d, `keep.${ext}`));
  }
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(path.join(archiveDir, "titlecards", "manifest.json"), "utf8")).entries), ["keep"]);
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(path.join(archiveDir, "run-state-titlecards.json"), "utf8")).done), ["keep"]);
  assert.deepEqual(JSON.parse(await fs.readFile(o.lastResortPath, "utf8")), [{ id: "keep" }]);
  // 何も無くても投げない
  await discardRescueArtifacts("nothing", { publicDir, archiveDir: path.join(o.dir, "none"), lastResortPath: path.join(o.dir, "none.json") });
});

test("enqueuePending: 上限超えの候補を試行回数を消費せず保留に入れ、翌日以降の再挑戦対象になる", async () => {
  const o = await setup();
  await enqueuePending(o.pendingPath, cand, { now: day(0), note: "rescue-cap" });
  await enqueuePending(o.pendingPath, cand, { now: day(0), note: "rescue-cap" }); // 重複しない
  const q = await loadPending(o.pendingPath);
  assert.equal(q.length, 1);
  assert.equal(q[0].attempts, 0);
  assert.equal((await listDueRetries({ pendingPath: o.pendingPath, now: day(0) })).length, 1);
  assert.equal((await listDueRetries({ pendingPath: o.pendingPath, now: day(1) })).length, 1);
});

test("processCase が例外でも投げず、失敗として保留に入る。done でも thumbnail が空なら採用しない", async () => {
  const o = await setup();
  const r = await rescueThumbnail("e", cand, { ...o, now: day(0), deps: { processCase: async () => { throw new Error("cli crashed"); }, produceCard: async () => assert.fail("x") } });
  assert.equal(r.pending, true);
  const o2 = await setup();
  const r2 = await rescueThumbnail("e2", cand, { ...o2, now: day(0), deps: { processCase: async () => ({ status: "done", kind: "official_page" }), produceCard: async () => assert.fail("x") } });
  assert.equal(r2.pending, true);
});

// ── 後始末・窓・配線ヘルパー（フォローアップ3）──
const entryOf = (o) => ({ key: "https://example.com/a", firstSeen: "2026-12-08", firstTried: "2026-12-08", attempts: 1, lastTried: "2026-12-08", cand, history: [], ...o });

test("pruneQueue: 採用済み・窓超過・カード生成失敗で残った分を消し、有効な分は残す", () => {
  const now = day(5);
  const keep = entryOf({ key: "k1", cand: { ...cand, link: "https://x/1", title: "T1" } });
  const adopted = entryOf({ key: "https://x/2", cand: { ...cand, link: "https://x/2", title: "T2" } });
  const expired = entryOf({ key: "k3", firstTried: "2026-11-20", cand: { ...cand, link: "https://x/3", title: "T3" } });
  const cardFailed = entryOf({ key: "k4", attempts: 3, cand: { ...cand, link: "https://x/4", title: "T4" } });
  const lastResort = entryOf({ key: "k5", attempts: 3, lastResortReached: true, cand: { ...cand, link: "https://x/5", title: "T5" } });
  const neverTriedOld = entryOf({ key: "k6", firstSeen: "2026-11-01", firstTried: "", attempts: 0, lastTried: "", cand: { ...cand, link: "https://x/6", title: "T6" } });
  const neverTriedNew = entryOf({ key: "k7", firstSeen: "2026-12-07", firstTried: "", attempts: 0, lastTried: "", cand: { ...cand, link: "https://x/7", title: "T7" } });
  const out = pruneQueue([keep, adopted, expired, cardFailed, lastResort, neverTriedOld, neverTriedNew], { now, existingCases: [{ title: "別", link: "https://x/2" }] });
  assert.deepEqual(out.map((e) => e.key), ["k1", "k5", "k7"]);
});

test("pruneQueue: タイトル一致でも採用済みとみなす", () => {
  const out = pruneQueue([entryOf({ cand: { ...cand, link: "https://z/1", title: "同名作品" } })], { now: day(1), existingCases: [{ title: "同名作品", link: "https://other/" }] });
  assert.equal(out.length, 0);
});

test("listDueRetries: 読み込み時に掃除して保存し、上限件数で切る", async () => {
  const o = await setup();
  const mk = (i) => entryOf({ key: `https://x/${i}`, lastTried: "2026-12-07", cand: { ...cand, link: `https://x/${i}`, title: `T${i}` } });
  await fs.writeFile(o.pendingPath, JSON.stringify([mk(1), mk(2), mk(3), mk(4)]));
  const due = await listDueRetries({ pendingPath: o.pendingPath, now: day(0), existingCases: [{ title: "x", link: "https://x/1" }], limit: 2 });
  assert.deepEqual(due.map((e) => e.cand.title), ["T2", "T3"]);
  assert.equal((await loadPending(o.pendingPath)).length, 3, "採用済みT1は掃除されて保存される");
});

test("窓は初めて実際に救済を試した日から数える（保留に入れた日ではない）", async () => {
  const o = await setup();
  await enqueuePending(o.pendingPath, cand, { now: day(0) });
  const deps = { processCase: fail(), produceCard: async () => assert.fail("窓内はカード不可") };
  const r = await rescueThumbnail("a", cand, { ...o, now: day(8), deps });
  assert.equal(r.pending, true, "保留から8日後でも、初試行なので窓は始まったばかり");
  const q = await loadPending(o.pendingPath);
  assert.equal(q[0].firstTried, "2026-12-16");
});

test("retryDisposition: 恒久的な理由は消し、一時的な理由は残す", () => {
  for (const r of ["link-duplicate", "routed-to-exhibition", "no-creative-merit", "link-dead", "duplicate"]) assert.equal(retryDisposition(r), "drop", r);
  for (const r of ["article-budget", "accept-over-cap", "thumbnail-pending", "exception", "link-blocked", "article-generation-failed", "thumbnail-unverified"]) assert.equal(retryDisposition(r), "keep", r);
  assert.equal(retryDisposition("no-creative-merit", "invalid-output"), "keep", "出力不正は関門却下ではない");
});

test("settleQueueEntry: drop は消し、keep は試行回数を変えずに残す", async () => {
  const o = await setup();
  await enqueuePending(o.pendingPath, cand, { now: day(0) });
  assert.equal(await settleQueueEntry(o.pendingPath, cand, "article-budget"), "keep");
  const q = await loadPending(o.pendingPath);
  assert.equal(q.length, 1);
  assert.equal(q[0].attempts, 0);
  assert.equal(await settleQueueEntry(o.pendingPath, cand, "link-dead"), "drop");
  assert.deepEqual(await loadPending(o.pendingPath), []);
  assert.equal(await settleQueueEntry(o.pendingPath, cand, "link-dead"), "none");
});

test("enqueuePending: 発見時のレンズを保存し、listDueRetries で取り出せる", async () => {
  const o = await setup();
  await enqueuePending(o.pendingPath, cand, { now: day(0), lens: 2 });
  assert.equal((await listDueRetries({ pendingPath: o.pendingPath, now: day(1) }))[0].lens, 2);
});

test("rescueThumbnail: 新規に保留へ入る時もレンズを記録する", async () => {
  const o = await setup();
  await rescueThumbnail("a", cand, { ...o, now: day(0), lens: 3, deps: { processCase: fail(), produceCard: async () => assert.fail("x") } });
  assert.equal((await loadPending(o.pendingPath))[0].lens, 3);
});

test("shouldSkipRediscovery: 当日試した/当日保留した候補は再救済しない", async () => {
  const o = await setup();
  assert.equal(await shouldSkipRediscovery(o.pendingPath, cand, day(0)), false);
  await enqueuePending(o.pendingPath, cand, { now: day(0) });
  assert.equal(await shouldSkipRediscovery(o.pendingPath, cand, day(0)), true);
  assert.equal(await shouldSkipRediscovery(o.pendingPath, cand, day(1)), false);
  await rescueThumbnail("a", cand, { ...o, now: day(1), deps: { processCase: fail(), produceCard: async () => assert.fail("x") } });
  assert.equal(await shouldSkipRediscovery(o.pendingPath, cand, day(1)), true);
});

test("rescueSlotAvailable: 再挑戦は最大2件、新規候補の枠を必ず1件残す", () => {
  assert.equal(rescueSlotAvailable({ fromRetry: true, retryUsed: 0, newUsed: 0 }), true);
  assert.equal(rescueSlotAvailable({ fromRetry: true, retryUsed: 2, newUsed: 0 }), false);
  assert.equal(rescueSlotAvailable({ fromRetry: false, retryUsed: 2, newUsed: 0 }), true);
  assert.equal(rescueSlotAvailable({ fromRetry: false, retryUsed: 2, newUsed: 1 }), false);
  assert.equal(rescueSlotAvailable({ fromRetry: false, retryUsed: 0, newUsed: 3 }), false);
  assert.equal(rescueSlotAvailable({ fromRetry: true, retryUsed: 1, newUsed: 2 }), false);
});

test("last-resort 到達済みの保留は公式探索をやり直さず、すぐカードに進む", async () => {
  const o = await setup();
  const calls = [];
  const deps = { processCase: async () => { calls.push("official"); return fail()(); }, produceCard: async (a) => { calls.push("card"); return { written: [a.ids[0]], refused: [] }; } };
  for (const n of [0, 1, 2]) await rescueThumbnail("a", cand, { ...o, now: day(n), deps });
  calls.length = 0;
  const r = await rescueThumbnail("a", cand, { ...o, now: day(4), deps });
  assert.deepEqual(calls, ["card"]);
  assert.equal(r.lastResort, true);
});

test("loadPending: 壊れたJSONは退避コピーを残して空を返す（上書きで消さない）", async () => {
  const o = await setup();
  await fs.writeFile(o.pendingPath, "{broken");
  assert.deepEqual(await loadPending(o.pendingPath), []);
  const files = await fs.readdir(o.dir);
  assert.ok(files.some((f) => f.startsWith("pending.json.corrupt-")));
});

test("保存内容が変わらない時はファイルを書き換えない", async () => {
  const o = await setup();
  await enqueuePending(o.pendingPath, cand, { now: day(0) });
  const t0 = (await fs.stat(o.pendingPath)).mtimeMs;
  await new Promise((r) => setTimeout(r, 30));
  await listDueRetries({ pendingPath: o.pendingPath, now: day(1) });
  assert.equal((await fs.stat(o.pendingPath)).mtimeMs, t0);
});
