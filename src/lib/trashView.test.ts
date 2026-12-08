import { test } from "node:test";
import assert from "node:assert/strict";
import { selectTrashView } from "./trashView";

const local = new Set(["L1"]);
const server = new Set(["S1", "S2"]);

test("管理者は端末のゴミ箱を使う", () => {
  const r = selectTrashView({ isAdmin: true, local, localMounted: true, server, serverLoaded: false });
  assert.equal(r.trashed, local);
  assert.equal(r.mounted, true);
});

test("一般はサーバのゴミ箱idを使い、端末の値は無視する", () => {
  const r = selectTrashView({ isAdmin: false, local, localMounted: true, server, serverLoaded: true });
  assert.equal(r.trashed, server);
  assert.equal(r.mounted, true);
});

test("一般でサーバ取得前は mounted=false", () => {
  const r = selectTrashView({ isAdmin: false, local, localMounted: true, server: new Set(), serverLoaded: false });
  assert.equal(r.mounted, false);
  assert.equal(r.trashed.size, 0);
});
