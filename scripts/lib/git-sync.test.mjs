import { test } from "node:test";
import assert from "node:assert/strict";
import { syncAndPush } from "./git-sync.mjs";

function fake(script) {
  const calls = [];
  const run = (args) => {
    calls.push(args.join(" "));
    const key = args.join(" ");
    return script[key] ?? { status: 0, stdout: "" };
  };
  return { run, calls };
}

test("遅れていなければ rebase せず push", () => {
  const f = fake({ "rev-list --count HEAD..origin/main": { status: 0, stdout: "0\n" } });
  assert.deepEqual(syncAndPush(f.run), { status: 0, step: "push" });
  assert.deepEqual(f.calls, ["fetch origin main", "rev-list --count HEAD..origin/main", "push"]);
});

test("遅れていれば rebase してから push", () => {
  const f = fake({ "rev-list --count HEAD..origin/main": { status: 0, stdout: "2\n" } });
  assert.equal(syncAndPush(f.run).status, 0);
  assert.deepEqual(f.calls, ["fetch origin main", "rev-list --count HEAD..origin/main", "rebase origin/main", "push"]);
});

test("rebase 衝突 → rebase --abort して push せず失敗", () => {
  const f = fake({
    "rev-list --count HEAD..origin/main": { status: 0, stdout: "1\n" },
    "rebase origin/main": { status: 1 },
  });
  const r = syncAndPush(f.run);
  assert.equal(r.status, 1);
  assert.equal(r.step, "rebase");
  assert.ok(r.message.includes("rebase --abort"));
  assert.deepEqual(f.calls, ["fetch origin main", "rev-list --count HEAD..origin/main", "rebase origin/main", "rebase --abort"]);
});

test("fetch 失敗でも push は試みる / push の失敗コードを返す", () => {
  const f = fake({ "fetch origin main": { status: 128 }, push: { status: 1 } });
  assert.deepEqual(syncAndPush(f.run), { status: 1, step: "push" });
  assert.deepEqual(f.calls, ["fetch origin main", "push"]);
});
