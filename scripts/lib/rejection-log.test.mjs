// scripts/lib/rejection-log.mjs のテスト（node:test）。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { recentPermanentRejectionTitles, permanentUnverifiedTitles, rememberedExhibitionRejects } from "./rejection-log.mjs";

const NOW = new Date("2026-12-08T03:00:00Z");
const rec = (date, pipeline, title, reason) => JSON.stringify({ date, pipeline, title, reason, detail: "", link: "" });

function fixture(linesByMonth) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rej-"));
  for (const [m, lines] of Object.entries(linesByMonth)) fs.writeFileSync(path.join(dir, `rejections-${m}.jsonl`), lines.join("\n") + "\n");
  return dir;
}

test("cc: 恒久的な却下理由だけ・直近14日だけ・月またぎ・重複除去・古い順", async () => {
  const logsDir = fixture({
    "2026-11": [
      rec("2026-11-30T01:00:00Z", "cc", "月またぎA", "no-creative-merit"),
      rec("2026-11-20T01:00:00Z", "cc", "古すぎる", "no-creative-merit"),
    ],
    "2026-12": [
      rec("2026-12-02T01:00:00Z", "cc", "ルート済み", "routed-to-exhibition"),
      rec("2026-12-05T01:00:00Z", "cc", "サムネ失敗", "thumbnail-unverified"),
      rec("2026-12-05T01:00:00Z", "cc", "生成失敗", "article-generation-failed"),
      rec("2026-12-06T01:00:00Z", "cc", "枠超過", "borderline-over-cap"),
      rec("2026-12-06T01:00:00Z", "tech", "別パイプライン", "no-creative-merit"),
      rec("2026-12-07T01:00:00Z", "cc", "月またぎA", "no-creative-merit"),
      "壊れた行",
    ],
  });
  const t = await recentPermanentRejectionTitles({ pipeline: "cc", now: NOW, logsDir });
  assert.deepEqual(t, ["ルート済み", "月またぎA"]);
});

test("ログが無くても空配列", async () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), "rej-empty-"));
  assert.deepEqual(await recentPermanentRejectionTitles({ pipeline: "cc", now: NOW, logsDir }), []);
});

test("exhibition unverified: 恒久理由のみ・直近14日", () => {
  const items = [
    { title: "あわい", reason: "official-venue-mismatch: X", at: "2026-12-05T01:00:00Z" },
    { title: "URLなし", reason: "official-url-missing", at: "2026-12-01T01:00:00Z" },
    { title: "期限切れ", reason: "pending-expired", at: "2026-12-05T01:00:00Z" },
    { title: "古い", reason: "official-date-mismatch", at: "2026-11-01T01:00:00Z" },
    { title: "取得失敗", reason: "official-fetch-failed", at: "2026-12-05T01:00:00Z" },
  ];
  assert.deepEqual(permanentUnverifiedTitles(items, { now: NOW }), ["期限切れ"]);
});

test("cc: link-blocked と invalid-output: で始まる no-creative-merit は恒久扱いにしない", async () => {
  const mk = (date, title, reason, detail) => JSON.stringify({ date, pipeline: "cc", title, reason, detail, link: "" });
  const logsDir = fixture({
    "2026-12": [
      mk("2026-12-05T01:00:00Z", "ブロックhost", "link-blocked", ""),
      mk("2026-12-05T01:00:00Z", "形式崩れ", "no-creative-merit", "invalid-output:borderline:x"),
      mk("2026-12-05T01:00:00Z", "本当に基準外", "no-creative-merit", "discovery:新規性なし"),
    ],
  });
  assert.deepEqual(await recentPermanentRejectionTitles({ pipeline: "cc", now: NOW, logsDir }), ["本当に基準外"]);
});

test("exhibition: below-threshold は日ごとにスコアが変わるので恒久扱いにしない", async () => {
  const logsDir = fixture({ "2026-12": [rec("2026-12-05T01:00:00Z", "exhibition", "低スコア", "below-threshold")] });
  assert.deepEqual(await recentPermanentRejectionTitles({ pipeline: "exhibition", now: NOW, logsDir }), []);
});

test("exhibition unverified: venue-mismatch/date/title/url-missing は恒久にしない（会場名照合の改善で拾えるようになる）", () => {
  const at = "2026-12-05T01:00:00Z";
  const items = ["official-venue-mismatch: X", "official-url-missing", "official-date-mismatch: Y", "official-title-mismatch: Z"].map((reason, i) => ({ title: `t${i}`, reason, at }));
  assert.deepEqual(permanentUnverifiedTitles(items, { now: NOW }), []);
});

test("rememberedExhibitionRejects: 実データの形 {version, items} のファイルから pending-expired を拾う", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rej-ex-"));
  const unverifiedPath = path.join(dir, "exhibition-unverified.json");
  fs.writeFileSync(unverifiedPath, JSON.stringify({ version: 1, items: [
    { title: "期限切れ展", venue: "V", link: "", reason: "pending-expired: 14回再調査しても", at: "2026-12-05T01:00:00Z", intakeUrl: "" },
    { title: "会場不一致展", venue: "V", link: "", reason: "official-venue-mismatch: x", at: "2026-12-05T01:00:00Z", intakeUrl: "" },
  ] }));
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), "rej-ex-logs-"));
  assert.deepEqual(await rememberedExhibitionRejects({ unverifiedPath, logsDir, now: NOW }), ["期限切れ展"]);
  assert.deepEqual(await rememberedExhibitionRejects({ unverifiedPath: path.join(dir, "none.json"), logsDir, now: NOW }), []);
});
