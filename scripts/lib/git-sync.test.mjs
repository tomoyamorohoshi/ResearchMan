import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncAndPush } from "./git-sync.mjs";

function fake(script) {
  const calls = [];
  const run = (args) => {
    calls.push(args.join(" "));
    const key = args.join(" ");
    if (key === "rev-parse --abbrev-ref HEAD" && !script[key]) return { status: 0, stdout: "main\n" };
    return script[key] ?? { status: 0, stdout: "" };
  };
  return { run, calls };
}

test("遅れていなければ rebase せず push", () => {
  const f = fake({ "rev-list --count HEAD..origin/main": { status: 0, stdout: "0\n" } });
  assert.deepEqual(syncAndPush(f.run), { status: 0, step: "push" });
  assert.deepEqual(f.calls, ["rev-parse --abbrev-ref HEAD", "fetch origin main", "rev-list --count HEAD..origin/main", "push"]);
});

test("遅れていれば rebase --autostash してから push", () => {
  const f = fake({ "rev-list --count HEAD..origin/main": { status: 0, stdout: "2\n" } });
  assert.equal(syncAndPush(f.run).status, 0);
  assert.deepEqual(f.calls, ["rev-parse --abbrev-ref HEAD", "fetch origin main", "rev-list --count HEAD..origin/main", "rev-parse HEAD", "rebase --autostash origin/main", "push"]);
});

test("rebase 衝突 → rebase --abort して push せず失敗", () => {
  const f = fake({
    "rev-list --count HEAD..origin/main": { status: 0, stdout: "1\n" },
    "rebase --autostash origin/main": { status: 1 },
    "rev-parse HEAD": { status: 0, stdout: "abc\n" },
  });
  const r = syncAndPush(f.run);
  assert.equal(r.status, 1);
  assert.equal(r.step, "rebase");
  assert.ok(r.message.includes("rebase --abort"));
  assert.deepEqual(f.calls, ["rev-parse --abbrev-ref HEAD", "fetch origin main", "rev-list --count HEAD..origin/main", "rev-parse HEAD", "rebase --autostash origin/main", "rebase --abort", "rev-parse HEAD"]);
});

test("rebase --abort 自体が失敗 → その旨を明示", () => {
  const f = fake({
    "rev-list --count HEAD..origin/main": { status: 0, stdout: "1\n" },
    "rebase --autostash origin/main": { status: 1 },
    "rebase --abort": { status: 128 },
    "rev-parse HEAD": { status: 0, stdout: "abc\n" },
  });
  const r = syncAndPush(f.run);
  assert.equal(r.status, 1);
  assert.ok(r.message.includes("rebase --abort も失敗"));
});

test("fetch 失敗でも push は試みる / push の失敗コードを返す", () => {
  const f = fake({ "fetch origin main": { status: 128 }, push: { status: 1 } });
  assert.deepEqual(syncAndPush(f.run), { status: 1, step: "push" });
  assert.deepEqual(f.calls, ["rev-parse --abbrev-ref HEAD", "fetch origin main", "push"]);
});

// ── 実gitのscratchリポジトリ ──────────────────────────
function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
}
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gitsync-"));
  const bare = path.join(root, "origin.git");
  const a = path.join(root, "a");
  const b = path.join(root, "b");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  for (const d of [a, b]) {
    fs.mkdirSync(d);
    git(d, "init", "-q", "-b", "main");
    git(d, "config", "user.email", "t@example.com");
    git(d, "config", "user.name", "t");
    git(d, "config", "commit.gpgsign", "false");
    git(d, "remote", "add", "origin", bare);
  }
  fs.writeFileSync(path.join(a, "x.txt"), "base\n");
  fs.writeFileSync(path.join(a, "y.txt"), "y\n");
  git(a, "add", "."); git(a, "commit", "-qm", "base"); git(a, "push", "-q", "-u", "origin", "main");
  git(b, "pull", "-q", "origin", "main");
  const runIn = (cwd) => (args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
    return { status: r.status, stdout: r.stdout };
  };
  return { root, bare, a, b, runIn };
}

test("実git: 追跡ファイルが未commit変更でも origin 先行なら rebase して push 成功・変更は保持", () => {
  const t = setup();
  try {
    fs.writeFileSync(path.join(t.b, "z.txt"), "z\n");
    git(t.b, "add", "."); git(t.b, "commit", "-qm", "remote"); git(t.b, "push", "-q", "origin", "main");
    fs.writeFileSync(path.join(t.a, "x.txt"), "local commit\n");
    git(t.a, "commit", "-qam", "local");
    fs.writeFileSync(path.join(t.a, "y.txt"), "dirty\n");
    const r = syncAndPush(t.runIn(t.a));
    assert.equal(r.status, 0, JSON.stringify(r));
    assert.equal(fs.readFileSync(path.join(t.a, "y.txt"), "utf-8"), "dirty\n");
    assert.equal(git(t.a, "rev-parse", "HEAD").trim(), git(t.bare, "rev-parse", "main").trim());
  } finally { fs.rmSync(t.root, { recursive: true, force: true }); }
});

test("実git: 衝突 → abort され HEAD 不変・push されない", () => {
  const t = setup();
  try {
    fs.writeFileSync(path.join(t.b, "x.txt"), "remote\n");
    git(t.b, "commit", "-qam", "remote"); git(t.b, "push", "-q", "origin", "main");
    fs.writeFileSync(path.join(t.a, "x.txt"), "local\n");
    git(t.a, "commit", "-qam", "local");
    const before = git(t.a, "rev-parse", "HEAD").trim();
    const remoteBefore = git(t.bare, "rev-parse", "main").trim();
    const r = syncAndPush(t.runIn(t.a));
    assert.equal(r.status, 1);
    assert.equal(r.step, "rebase");
    assert.equal(git(t.a, "rev-parse", "HEAD").trim(), before);
    assert.equal(git(t.bare, "rev-parse", "main").trim(), remoteBefore);
    assert.equal(git(t.a, "status", "--porcelain").trim(), "");
  } finally { fs.rmSync(t.root, { recursive: true, force: true }); }
});

test("実git: detached HEAD / 非main は fetch・rebase せず拒否し HEAD 不変", () => {
  const t = setup();
  try {
    const head = git(t.a, "rev-parse", "HEAD").trim();
    git(t.a, "checkout", "-q", "--detach");
    const calls = [];
    const run = (args) => { calls.push(args[0]); return t.runIn(t.a)(args); };
    const r = syncAndPush(run);
    assert.equal(r.status, 1);
    assert.equal(r.step, "branch");
    assert.deepEqual(calls, ["rev-parse"]);
    assert.equal(git(t.a, "rev-parse", "HEAD").trim(), head);
    git(t.a, "checkout", "-q", "-b", "feature");
    assert.equal(syncAndPush(t.runIn(t.a)).step, "branch");
  } finally { fs.rmSync(t.root, { recursive: true, force: true }); }
});
