// scripts/lib/research-health.mjs のテスト（node:test）。
// 実行: node --test scripts/lib/research-health.test.mjs
// 一時ディレクトリにフィクスチャ（git repo・ログ・JSON）を作り、本日(2026-10-20)の実例1〜4が
// それぞれ検知されること、正常データでは findings が空であることを確認する。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { runResearchHealthReview, parseRuns, dayAdd, planResearchHealthRun, readLastRun, writeLastRun } from "./research-health.mjs";

test("planResearchHealthRun: その日まだ実行していなければ実行(時刻非依存)、deepはllm付きで別枠", () => {
  const at = (h) => new Date(`2026-10-20T${String(h).padStart(2, "0")}:30:00+09:00`);
  assert.deepEqual(planResearchHealthRun({ now: at(12) }), { llm: false, slot: "daily" });
  assert.deepEqual(planResearchHealthRun({ now: at(18), lastRun: { daily: "2026-10-19" } }), { llm: false, slot: "daily" });
  assert.equal(planResearchHealthRun({ now: at(18), lastRun: { daily: "2026-10-20" } }), null);
  // 当日dailyが済んでいてもdeepは別枠で実行される
  assert.deepEqual(planResearchHealthRun({ now: at(18), deep: true, lastRun: { daily: "2026-10-20" } }), { llm: true, slot: "deep" });
  assert.equal(planResearchHealthRun({ now: at(18), deep: true, lastRun: { daily: "2026-10-20", deep: "2026-10-20" } }), null);
});

test("writeLastRun/readLastRun: deepはdailyも兼ねる", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rh-lr-"));
  writeLastRun(root, "daily", new Date("2026-10-19T03:00:00Z"));
  assert.deepEqual(readLastRun(root), { daily: "2026-10-19" });
  writeLastRun(root, "deep", new Date("2026-10-20T03:00:00Z"));
  assert.deepEqual(readLastRun(root), { daily: "2026-10-20", deep: "2026-10-20" });
});

const NOW = new Date("2026-10-20T03:00:00Z"); // 2026-10-20 12:00 JST
const TODAY = "2026-10-20";
const day = (n) => dayAdd(TODAY, -n); // n日前(JST暦日)
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const logDate = (dayKey, hhmm = "10:05:00") => {
  const [y, m, d] = dayKey.split("-").map(Number);
  const dow = DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${dow} ${MONTHS[m - 1]} ${String(d).padStart(2, " ")} ${hhmm} JST ${y}`;
};

function git(root, args, env = {}) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
}
function commitAt(root, dayKey, msg = "c") {
  const iso = `${dayKey}T03:00:00+09:00`;
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", msg], {
    GIT_AUTHOR_DATE: iso,
    GIT_COMMITTER_DATE: iso,
  });
}
const writeJson = (p, v) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(v));
};

/**
 * 正常なフィクスチャを作る。opts で個別に壊す。
 *  ccAddsPerDay(n): n日前のcases追加数 / techAddsPerDay(n) / exAddsPerDay(n) / exFlip: boolean
 *  candidatesPerRun(n, kind) / unverified / rejections / tuneup('ok'|'fail') / sourcesEnabled / misclass
 */
function buildFixture(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rh-root-"));
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "rh-log-"));
  git(root, ["init", "-q"]);
  const ccAdds = opts.ccAddsPerDay ?? (() => 2);
  const techAdds = opts.techAddsPerDay ?? (() => 1);
  const exAdds = opts.exAddsPerDay ?? ((n) => (n % 3 === 0 ? 1 : 0));
  const cases = [];
  const tech = [];
  const exItems = [];
  let seq = 0;
  // 古い→新しい順に36日分コミットを積む
  for (let n = 36; n >= 0; n--) {
    for (let i = 0; i < ccAdds(n); i++) cases.push({ id: `c${seq++}`, title: `事例${seq}`, overview: "ふつうの概要", ...(opts.caseExtra ? opts.caseExtra(n, i) : {}) });
    for (let i = 0; i < techAdds(n); i++) tech.push({ id: `t${seq++}`, title: `技術${seq}` });
    for (let i = 0; i < exAdds(n); i++)
      exItems.push({ id: `e${seq++}`, title: `展示${seq}`, venue: "会場A", startDate: "2026-11-01", endDate: "2026-12-01", addedAt: `${day(n)}T01:30:00.000Z`, ...(opts.exOrigin ? { origin: opts.exOrigin } : {}) });
    if (opts.exIntakeBulk && opts.exIntakeBulk.n === n)
      for (let i = 0; i < opts.exIntakeBulk.count; i++)
        exItems.push({ id: `i${seq++}`, title: `投稿${seq}`, venue: "会場B", startDate: "2026-11-01", endDate: "2026-12-01", addedAt: `${day(n)}T01:30:00.000Z`, origin: "intake" });
    if (opts.misclass && n === 2) cases.push({ id: "mis1", title: "森万里子展 燦燦", overview: "2026年10月1日〜2026年12月20日 会場にて開催" });
    if (opts.exFlip && n <= 10 && n >= 6) {
      // 同一id「flip」の開始日が毎日変わる
      const f = exItems.find((x) => x.id === "flip");
      if (f) f.startDate = `2026-11-${String(10 - n + 1).padStart(2, "0")}`;
      else exItems.push({ id: "flip", title: "ICC", venue: "ICC", startDate: "2026-11-01", endDate: "2026-12-01", addedAt: `${day(n)}T01:30:00.000Z` });
    }
    writeJson(path.join(root, "data/cases.json"), cases);
    commitAt(root, day(n), `${opts.ccSubject ?? "Auto research:"} ${day(n)}`);
    writeJson(path.join(root, "data/tech.json"), tech);
    writeJson(path.join(root, "data/exhibition.json"), { version: 1, items: exItems });
    commitAt(root, day(n), `Tech radar: ${day(n)}`);
  }
  const sources = opts.sourcesEnabled === 0 ? [{ id: "a", enabled: false }, { id: "b", enabled: false }] : [{ id: "a", enabled: true }, { id: "b", enabled: false }];
  writeJson(path.join(root, "data/sources.json"), sources);
  writeJson(path.join(root, "data/research-tuning.json"), { v: 1 });
  commitAt(root, day(0), "tuning");

  // 発見ログ
  const cand = opts.candidatesPerRun ?? (() => 3);
  const mk = (file, startMarker, tail) => {
    let s = "";
    for (let n = 34; n >= 0; n--) {
      if (opts.skipLogDays?.(n)) continue; // ジョブ停止日（実行ログ無し）
      s += `===== ${startMarker} start: ${logDate(day(n))} =====\n候補: ${cand(n)}件\n${tail}\n`;
    }
    fs.writeFileSync(path.join(logDir, file), s);
  };
  mk("researchman-auto.log", "Run", "Completed");
  mk("researchman-tech.log", "Tech run", "Tech completed");
  mk("researchman-exhibition.log", "Exhibition run", "Exhibition completed");
  // チューンアップ
  const tuneDay = opts.tuneup === "fail" ? day(50) : day(2);
  let tl = `===== Tuneup start: ${logDate(tuneDay, "23:40:00")} =====\n✅ 完了（commit/push/通知は run-job.mjs 側で実行）\n`;
  if (opts.tuneup === "fail") for (const n of [14, 7, 1]) tl += `===== Tuneup start: ${logDate(day(n), "23:40:00")} =====\n分析パス1失敗: Claude CLI エラー: spawnSync claude.exe ENAMETOOLONG\nチューンアップエラー終了: x\n`;
  fs.writeFileSync(path.join(logDir, "researchman-tuneup.log"), tl);

  // 却下・unverified
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  if (opts.rejections) fs.writeFileSync(path.join(root, "logs/rejections-2026-10.jsonl"), opts.rejections.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeJson(path.join(root, "data/inbox/exhibition-unverified.json"), { version: 1, items: opts.unverified ?? [] });
  if (opts.gateStats) writeJson(path.join(root, "logs/case-gate-stats.json"), opts.gateStats);
  return { root, logDir };
}

const codes = (r) => r.findings.map((f) => `${f.pipeline}:${f.code}`);

test("正常データでは findings が出ない", async () => {
  const { root, logDir } = buildFixture();
  const r = await runResearchHealthReview({ root, now: NOW, logDir, dryRun: true });
  assert.deepEqual(r.findings, [], JSON.stringify(r.findings, null, 1));
  assert.match(r.markdown, /異常なし/);
});

test("実例1: Exhibition 11日間追加0件 + 同一展示が毎日 official-venue-mismatch で unverified に積まれる", async () => {
  const unverified = [];
  for (let n = 11; n >= 1; n--) unverified.push({ title: "森万里子：燦燦", venue: "森美術館", reason: "official-venue-mismatch: 森美術館", at: `${day(n)}T01:30:00.000Z` });
  const { root, logDir } = buildFixture({ exAddsPerDay: (n) => (n >= 12 && n % 2 === 0 ? 1 : 0), unverified });
  const r = await runResearchHealthReview({ root, now: NOW, logDir, dryRun: true });
  const c = codes(r);
  assert.ok(c.includes("exhibition:adds-stalled"), c.join());
  assert.equal(r.findings.find((f) => f.code === "adds-stalled" && f.pipeline === "exhibition").severity, "high");
  assert.ok(c.includes("exhibition:same-title-streak"), c.join());
  assert.ok(c.includes("exhibition:reason-dominance"), c.join());
  assert.match(r.markdown, /森万里子/);
});

test("実例2: Case Study の追加が週14件→週2件に激減 + 発見の候補が0件連発", async () => {
  const { root, logDir } = buildFixture({
    ccAddsPerDay: (n) => (n >= 7 ? 2 : n === 3 ? 2 : 0),
    candidatesPerRun: (n) => (n >= 7 ? 3 : 0),
    sourcesEnabled: 0,
  });
  const r = await runResearchHealthReview({ root, now: NOW, logDir, dryRun: true });
  const c = codes(r);
  assert.ok(c.includes("cc:pace-drop"), c.join());
  assert.ok(c.includes("cc:discovery-drop"), c.join());
  assert.ok(c.includes("config:sources-all-disabled"), c.join());
  assert.equal(r.findings.find((f) => f.code === "sources-all-disabled").severity, "high");
});

test("実例3: 既存展示の startDate が毎日別の値に書き換わる(フリップフロップ)", async () => {
  const { root, logDir } = buildFixture({ exFlip: true });
  const r = await runResearchHealthReview({ root, now: NOW, logDir, dryRun: true });
  const f = r.findings.find((x) => x.code === "flip-flop");
  assert.ok(f, codes(r).join());
  assert.equal(f.severity, "med");
  assert.match(JSON.stringify(f.evidence), /flip/);
});

test("実例4: 週次チューンアップが連続失敗し最終成功が10日超前", async () => {
  const { root, logDir } = buildFixture({ tuneup: "fail" });
  const r = await runResearchHealthReview({ root, now: NOW, logDir, dryRun: true });
  const f = r.findings.find((x) => x.code === "tuneup-stale");
  assert.ok(f, codes(r).join());
  assert.equal(f.severity, "high");
  assert.match(f.detail, /ENAMETOOLONG|連続/);
});

test("実例5: 展覧会告知がCase Studyに入る(low) / add-case の『どれでもない』エラー率(low)", async () => {
  const { root, logDir } = buildFixture({ misclass: true });
  const jobs = path.join(root, "studio/workdir/jobs");
  fs.mkdirSync(jobs, { recursive: true });
  for (let i = 0; i < 6; i++)
    writeJson(path.join(jobs, `j${i}.json`), { id: `j${i}`, tab: "add-case", status: "error", at: `${day(2)}T01:00:00.000Z`, error: "指定されたURLから事例/技術情報を確認できませんでした" });
  const r = await runResearchHealthReview({ root, now: NOW, logDir, dryRun: true });
  const c = codes(r);
  assert.ok(c.includes("cc:exhibition-like-case"), c.join());
  assert.ok(c.includes("studio:neither-error-rate"), c.join());
  assert.ok(r.findings.filter((f) => ["exhibition-like-case", "neither-error-rate"].includes(f.code)).every((f) => f.severity === "low"));
});

test("dryRun=false で markdown と system-alerts.jsonl(high/medのみ・形式 {at,source,level,title,body})を書く。LLM失敗でも機械出力は残る", async () => {
  const { root, logDir } = buildFixture({ tuneup: "fail", misclass: true });
  const r = await runResearchHealthReview({
    root, now: NOW, logDir, llm: true,
    runLlm: () => { throw new Error("boom"); },
  });
  assert.ok(fs.existsSync(path.join(root, "logs/research-health-latest.md")));
  const lines = fs.readFileSync(path.join(root, "logs/system-alerts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(lines.length >= 1);
  for (const l of lines) {
    assert.equal(l.source, "research-health");
    assert.ok(["error", "warn"].includes(l.level), l.level); // high→error, med→warn（infoにlowは入れない）
    assert.deepEqual(Object.keys(l).sort(), ["at", "body", "level", "source", "title"]);
    assert.ok(!/\d/.test(l.title), `titleに数字: ${l.title}`); // 数字はbodyへ
  }
  assert.ok(lines.some((l) => l.level === "error"));
  assert.match(fs.readFileSync(path.join(root, "logs/system-alerts-latest.md"), "utf8"), /\[ERROR\]/);
  assert.match(r.markdown, /AIレビュー/);
  assert.match(r.markdown, /失敗/);
  // 状態が変わらない限り、翌日・翌々日は再記録しない / 3日後に1回だけ再記録
  const count = () => fs.readFileSync(path.join(root, "logs/system-alerts.jsonl"), "utf8").trim().split("\n").length;
  const n0 = count();
  await runResearchHealthReview({ root, now: NOW, logDir });
  assert.equal(count(), n0);
  await runResearchHealthReview({ root, now: new Date(NOW.getTime() + 2 * 86400000), logDir });
  assert.equal(count(), n0);
  await runResearchHealthReview({ root, now: new Date(NOW.getTime() + 3 * 86400000), logDir });
  assert.ok(count() > n0);
});

test("AIレビューのhighはsystem-alertsにerrorで記録される(med/lowは記録しない)", async () => {
  const { root, logDir } = buildFixture();
  await runResearchHealthReview({
    root, now: NOW, logDir, llm: true,
    runLlm: () => ({ findings: [
      { severity: "high", title: "基準が形骸化", detail: "d", evidence: "e" },
      { severity: "med", title: "偏りの疑い", detail: "d", evidence: "e" },
    ] }),
  });
  const lines = fs.readFileSync(path.join(root, "logs/system-alerts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.level, l.title]), [["error", "基準が形骸化"]]);
});

test("追加ペースは自動リサーチのコミットだけ数える(Studio/手動コミットの追加は除外)", async () => {
  const { root, logDir } = buildFixture({ ccSubject: "Studio(LINE) 事例追加:" });
  const r = await runResearchHealthReview({ root, now: NOW, logDir, dryRun: true });
  assert.ok(codes(r).includes("cc:adds-stalled") || codes(r).includes("cc:pace-floor"), codes(r).join());
});

test("絶対下限: 基準自体が低下済み(週3件で安定)でも検知する", async () => {
  const { root, logDir } = buildFixture({ ccAddsPerDay: (n) => (n % 3 === 0 ? 1 : 0), techAddsPerDay: (n) => (n % 4 === 0 ? 1 : 0), exAddsPerDay: () => 0 });
  const r = await runResearchHealthReview({ root, now: NOW, logDir, dryRun: true });
  const c = codes(r);
  assert.ok(c.includes("cc:pace-floor"), c.join());
  assert.ok(c.includes("tech:pace-floor"), c.join());
  assert.ok(c.includes("exhibition:pace-floor"), c.join());
  assert.ok(!c.includes("cc:pace-drop"), c.join());
});

test("Exhibition pace-drop: intake の一括投入で baseline が膨らんでも誤検知しない(autoだけで集計)", async () => {
  const { root, logDir } = buildFixture({ exAddsPerDay: (n) => (n % 3 === 0 ? 1 : 0), exOrigin: "auto", exIntakeBulk: { n: 20, count: 20 } });
  const r = await runResearchHealthReview({ root, now: NOW, logDir, dryRun: true });
  assert.ok(!codes(r).includes("exhibition:pace-drop"), codes(r).join());
});

test("Exhibition pace-drop: origin 欠落の古い項目は自動発見扱いで数える", async () => {
  const { root, logDir } = buildFixture({ exAddsPerDay: (n) => (n >= 7 && n % 2 === 0 ? 1 : n === 0 ? 1 : 0), exIntakeBulk: { n: 3, count: 20 } });
  const r = await runResearchHealthReview({ root, now: NOW, logDir, dryRun: true });
  assert.ok(codes(r).includes("exhibition:pace-drop"), codes(r).join());
  assert.equal(r.findings.find((f) => f.code === "pace-drop").evidence.recent7d, 1);
});

test("Exhibition pace-drop: autoが本当に減れば intake が直近に入っていても検知する", async () => {
  const { root, logDir } = buildFixture({ exAddsPerDay: (n) => (n >= 7 && n % 2 === 0 ? 1 : n === 0 ? 1 : 0), exOrigin: "auto", exIntakeBulk: { n: 3, count: 20 } });
  const r = await runResearchHealthReview({ root, now: NOW, logDir, dryRun: true });
  assert.ok(codes(r).includes("exhibition:pace-drop"), codes(r).join());
  assert.equal(r.findings.find((f) => f.code === "pace-drop").evidence.recent7d, 1);
});

test("llm=true で runLlm の findings が『AIレビュー』節に載る", async () => {
  const { root, logDir } = buildFixture();
  let seenPrompt = "";
  const r = await runResearchHealthReview({
    root, now: NOW, logDir, llm: true, dryRun: true,
    runLlm: (prompt) => { seenPrompt = prompt; return { findings: [{ severity: "med", title: "基準の形骸化", detail: "d", evidence: "e" }] }; },
  });
  assert.match(r.markdown, /AIレビュー[\s\S]*基準の形骸化/);
  assert.ok(seenPrompt.length <= 20000 + 4000);
});

test("parseRuns: 開始マーカーで区切り、候補行を合算する", () => {
  const text = `===== Run start: ${logDate("2026-10-19")} =====\n候補: 0件\n候補: 2件\n候補3件を機械検証へ\n===== Run start: ${logDate("2026-10-20")} =====\nfoo\n`;
  const runs = parseRuns(text);
  assert.equal(runs.length, 2);
  assert.deepEqual([runs[0].day, runs[0].candidates], ["2026-10-19", 2]);
  assert.equal(runs[1].candidates, null);
});

// ── v3 Phase 3: レンズ別採用数・borderline の fav/trash 率（統合） ──
test("v3統合: 直近7日にレンズ4が0件(タグ付き十分)なら cc:lens-zero。均等なら出ない", async () => {
  const skew = buildFixture({ ccAddsPerDay: () => 2, caseExtra: (n, i) => (n <= 6 ? { gateTier: "accept", discoveryLens: 1 + ((n + i) % 3) } : {}) });
  const r1 = await runResearchHealthReview({ root: skew.root, now: NOW, logDir: skew.logDir, dryRun: true });
  const f = r1.findings.find((x) => x.code === "lens-zero");
  assert.ok(f, codes(r1).join());
  assert.match(f.detail, /4/);
  const even = buildFixture({ ccAddsPerDay: () => 2, caseExtra: (n, i) => (n <= 6 ? { gateTier: "accept", discoveryLens: 1 + ((n + i) % 4) } : {}) });
  const r2 = await runResearchHealthReview({ root: even.root, now: NOW, logDir: even.logDir, dryRun: true });
  assert.ok(!codes(r2).includes("cc:lens-zero"), codes(r2).join());
});

test("v3統合: logs/case-gate-stats.json の borderline が trash 偏重なら cc:borderline-trash-heavy", async () => {
  const gateStats = { at: "2026-10-19T00:00:00Z", byTier: { borderline: { count: 30, fav: 2, trashed: 14 }, accept: { count: 40, fav: 12, trashed: 3 } } };
  const { root, logDir } = buildFixture({ gateStats });
  const r = await runResearchHealthReview({ root, now: NOW, logDir, dryRun: true });
  assert.ok(codes(r).includes("cc:borderline-trash-heavy"), codes(r).join());
});

test("追加ペース: ジョブ停止日(実行ログ無し)の0件は直近・基準から除き稼働日数で正規化する(誤検知しない)", async () => {
  // 2〜4日前はNode.js消失等でジョブ停止(追加0・ログ無し)。稼働日は毎日3件。
  const stopped = (n) => n >= 2 && n <= 4;
  const { root, logDir } = buildFixture({ ccAddsPerDay: (n) => (stopped(n) ? 0 : 3), skipLogDays: stopped });
  const r = await runResearchHealthReview({ root, now: NOW, logDir, dryRun: true });
  assert.ok(!codes(r).includes("cc:pace-drop"), codes(r).join());
  assert.ok(!codes(r).includes("cc:pace-floor"), codes(r).join());
});

test("追加ペース: 停止日が無ければ従来どおり激減を検知し、停止日があれば根拠に出す", async () => {
  const stopped = (n) => n === 3;
  const { root, logDir } = buildFixture({ ccAddsPerDay: (n) => (n >= 7 ? 3 : 0), skipLogDays: stopped });
  const r = await runResearchHealthReview({ root, now: NOW, logDir, dryRun: true });
  const f = r.findings.find((x) => x.code === "pace-drop" && x.pipeline === "cc");
  assert.ok(f, codes(r).join());
  assert.deepEqual(f.evidence.stoppedDaysRecent, [day(3)]);
  assert.match(f.detail, /停止/);
});

test("adds-stalled: ジョブ停止日は連続0件に数えず、連続も途切れさせない", async () => {
  // 昨日(1)〜6日前が0件、うち2〜4日前はジョブ停止。稼働して0件だったのは 1,5,6 の3日だけ(しきい値4日未満) → 出ない
  const stopped = (n) => n >= 2 && n <= 4;
  const a = buildFixture({ ccAddsPerDay: (n) => (n >= 7 ? 3 : 0), skipLogDays: stopped });
  const ra = await runResearchHealthReview({ root: a.root, now: NOW, logDir: a.logDir, dryRun: true });
  assert.ok(!ra.findings.some((f) => f.pipeline === "cc" && f.code === "adds-stalled"), codes(ra).join());
  // 対照: 停止日が無く全日稼働で0件なら従来どおり出る
  const b = buildFixture({ ccAddsPerDay: (n) => (n >= 7 ? 3 : 0) });
  const rb = await runResearchHealthReview({ root: b.root, now: NOW, logDir: b.logDir, dryRun: true });
  assert.ok(rb.findings.some((f) => f.pipeline === "cc" && f.code === "adds-stalled"), codes(rb).join());
  // 停止日をまたいでも、稼働日の0件が4日(1,5,6,7)続けば出る(停止日が連続を途切れさせない)
  const c = buildFixture({ ccAddsPerDay: (n) => (n >= 8 ? 3 : 0), skipLogDays: stopped });
  const rc = await runResearchHealthReview({ root: c.root, now: NOW, logDir: c.logDir, dryRun: true });
  const f = rc.findings.find((x) => x.pipeline === "cc" && x.code === "adds-stalled");
  assert.ok(f, codes(rc).join());
  assert.equal(f.evidence.zeroDaysUntilYesterday, 4);
  assert.deepEqual(f.evidence.stoppedDaysSkipped, [day(4), day(3), day(2)].sort().reverse());
});
