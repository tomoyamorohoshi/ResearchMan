// 管理者API・書き込みAPIの認可（401/200）。Blob・ネットワークには触れない。
import { test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import * as favoritesRoute from "../favorites/route";
import * as trashRoute from "../trash/route";
import * as ideaTrashRoute from "../idea-trash/route";
import * as ideaLikesRoute from "../idea-likes/route";
import * as wantRoute from "../want-to-go/route";
import * as statusRoute from "./status/route";
import * as loginRoute from "./login/route";
import * as logoutRoute from "./logout/route";
import * as trashIdsRoute from "../trash-ids/route";
import { ADMIN_COOKIE, adminCookieValue } from "@/lib/adminAuth";

const PASS = "route-test-passphrase";
const TOKEN = "route-test-token";

async function withEnv<T>(fn: () => Promise<T>): Promise<T> {
  const keys = ["SITE_PASSPHRASE", "FAVORITES_SYNC_TOKEN", "BLOB_READ_WRITE_TOKEN", "BLOB_STORE_ID"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.SITE_PASSPHRASE = PASS;
  process.env.FAVORITES_SYNC_TOKEN = TOKEN;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  delete process.env.BLOB_STORE_ID;
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const body = JSON.stringify({ items: { x: { fav: true, ts: 1 } } });
const mk = (method: string, headers: Record<string, string> = {}, b?: BodyInit) =>
  new NextRequest("http://localhost/api/x", { method, headers, body: b });

const writeRoutes = { favoritesRoute, trashRoute, ideaTrashRoute, ideaLikesRoute, wantRoute };

test("書き込みAPIの POST は認証なしだと 401（本文が正しくても不正でも）", async () => {
  await withEnv(async () => {
    for (const [name, r] of Object.entries(writeRoutes)) {
      const res = await r.POST(mk("POST", { "content-type": "application/json" }, body));
      assert.equal(res.status, 401, name);
      const bad = await r.POST(mk("POST", { "content-type": "application/json" }, "{bad"));
      assert.equal(bad.status, 401, name + " (invalid body also 401)");
    }
  });
});

test("POST: 管理者Cookie または Bearer なら認可を通る（Blob未設定なので 503）", async () => {
  await withEnv(async () => {
    const cookie = `${ADMIN_COOKIE}=${await adminCookieValue(PASS)}`;
    for (const [name, r] of Object.entries(writeRoutes)) {
      const a = await r.POST(mk("POST", { "content-type": "application/json", cookie }, body));
      assert.equal(a.status, 503, name + " cookie");
      const b = await r.POST(mk("POST", { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body));
      assert.equal(b.status, 503, name + " bearer");
      const c = await r.POST(mk("POST", { "content-type": "application/json", cookie }, "{bad"));
      assert.equal(c.status, 400, name + " invalid body after auth");
    }
  });
});

test("GET: 管理者Cookieでも読める。認証なしは 401、Bearerの挙動は従来どおり", async () => {
  await withEnv(async () => {
    const cookie = `${ADMIN_COOKIE}=${await adminCookieValue(PASS)}`;
    for (const [name, r] of Object.entries(writeRoutes)) {
      assert.equal((await r.GET(mk("GET"))).status, 401, name);
      assert.equal((await r.GET(mk("GET", { authorization: "Bearer wrong" }))).status, 401, name);
      assert.equal((await r.GET(mk("GET", { authorization: `Bearer ${TOKEN}` }))).status, 503, name); // 認証通過・Blob未設定
      assert.equal((await r.GET(mk("GET", { cookie }))).status, 503, name); // 認証通過・Blob未設定
    }
  });
});

test("/api/admin/status: 管理者かどうかだけ返す（no-store）", async () => {
  await withEnv(async () => {
    const no = await statusRoute.GET(mk("GET"));
    assert.equal(no.status, 200);
    assert.deepEqual(await no.json(), { admin: false });
    assert.match(no.headers.get("cache-control") ?? "", /no-store/);
    const cookie = `${ADMIN_COOKIE}=${await adminCookieValue(PASS)}`;
    const yes = await statusRoute.GET(mk("GET", { cookie }));
    assert.deepEqual(await yes.json(), { admin: true });
    // Bearer は UI の管理者モードにはしない（サーバ間通信用）
    const bearer = await statusRoute.GET(mk("GET", { authorization: `Bearer ${TOKEN}` }));
    assert.deepEqual(await bearer.json(), { admin: false });
  });
});

test("/api/admin/login: 正しい合言葉でCookieを発行、違うと遅延つきで /admin?error", async () => {
  await withEnv(async () => {
    const fd = new FormData();
    fd.set("passphrase", PASS);
    const ok = await loginRoute.POST(new NextRequest("http://localhost/api/admin/login", { method: "POST", body: fd }));
    assert.equal(ok.status, 303);
    const sc = ok.headers.get("set-cookie") ?? "";
    assert.ok(sc.includes(`${ADMIN_COOKIE}=${await adminCookieValue(PASS)}`));
    assert.match(sc, /HttpOnly/i);
    assert.match(sc, /Secure/i);
    assert.match(sc, /SameSite=lax/i);
    assert.ok(!sc.includes(PASS));

    const bad = new FormData();
    bad.set("passphrase", "wrong");
    const t0 = Date.now();
    const ng = await loginRoute.POST(new NextRequest("http://localhost/api/admin/login", { method: "POST", body: bad }));
    assert.ok(Date.now() - t0 >= 900, "失敗時は遅延する");
    assert.equal(ng.status, 303);
    assert.match(ng.headers.get("location") ?? "", /\/admin\?error=1/);
    assert.equal(ng.headers.get("set-cookie"), null);
  });
});

test("/api/admin/login: 合言葉が未設定なら誰も入れない", async () => {
  await withEnv(async () => {
    delete process.env.SITE_PASSPHRASE;
    const fd = new FormData();
    fd.set("passphrase", "");
    const res = await loginRoute.POST(new NextRequest("http://localhost/api/admin/login", { method: "POST", body: fd }));
    assert.match(res.headers.get("location") ?? "", /error=unconfigured/);
    assert.equal(res.headers.get("set-cookie"), null);
  });
});

test("/api/admin/logout: Cookieを失効させて /admin へ", async () => {
  const res = await logoutRoute.POST(new NextRequest("http://localhost/api/admin/logout", { method: "POST" }));
  assert.equal(res.status, 303);
  const sc = res.headers.get("set-cookie") ?? "";
  assert.ok(sc.includes(`${ADMIN_COOKIE}=;`));
  assert.match(sc, /Max-Age=0/i);
});

test("/api/trash-ids: 認証なしで 200、idの配列だけ（Blob未設定は空）。キャッシュは短め", async () => {
  await withEnv(async () => {
    const res = await trashIdsRoute.GET();
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { cases: [], ideas: [] });
    const cc = res.headers.get("cache-control") ?? "";
    assert.match(cc, /s-maxage=\d+/);
    assert.ok(Number(/s-maxage=(\d+)/.exec(cc)?.[1]) <= 120);
  });
});

test("/api/admin/logout と login: 他サイトOriginからのPOSTは403", async () => {
  const h = { origin: "https://evil.example", "sec-fetch-site": "cross-site" };
  const lo = await logoutRoute.POST(new NextRequest("http://localhost/api/admin/logout", { method: "POST", headers: h }));
  assert.equal(lo.status, 403);
  assert.ok(!(lo.headers.get("set-cookie") ?? "").includes(ADMIN_COOKIE));
  const li = await loginRoute.POST(
    new NextRequest("http://localhost/api/admin/login", { method: "POST", headers: h, body: new URLSearchParams({ passphrase: "x" }) }),
  );
  assert.equal(li.status, 403);
});

test("/api/admin/logout: 同一Originなら通る", async () => {
  const res = await logoutRoute.POST(
    new NextRequest("http://localhost/api/admin/logout", { method: "POST", headers: { origin: "http://localhost", host: "localhost" } }),
  );
  assert.equal(res.status, 303);
});
