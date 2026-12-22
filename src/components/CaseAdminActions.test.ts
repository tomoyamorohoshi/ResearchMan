import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import CaseAdminActions, { CaseAdminButtons } from "./CaseAdminActions";
import { selectCaseAdminView } from "@/lib/caseAdminView";

const base = {
  id: "a",
  isAdmin: true,
  ready: true,
  favorites: new Set<string>(),
  favoritesMounted: true,
  trashed: new Set<string>(),
  trashMounted: true,
};

test("非管理者には何も出さない", () => {
  assert.equal(selectCaseAdminView({ ...base, isAdmin: false }), null);
});

test("管理者判定の完了前は何も出さない", () => {
  assert.equal(selectCaseAdminView({ ...base, ready: false }), null);
});

test("お気に入り・ゴミ箱の読み込み前は何も出さない", () => {
  assert.equal(selectCaseAdminView({ ...base, favoritesMounted: false }), null);
  assert.equal(selectCaseAdminView({ ...base, trashMounted: false }), null);
});

test("管理者には事例idに対応する状態を返す", () => {
  assert.deepEqual(selectCaseAdminView(base), { isFavorite: false, isTrashed: false });
  assert.deepEqual(selectCaseAdminView({ ...base, favorites: new Set(["a"]), trashed: new Set(["a"]) }), {
    isFavorite: true,
    isTrashed: true,
  });
  assert.deepEqual(selectCaseAdminView({ ...base, favorites: new Set(["b"]), trashed: new Set(["b"]) }), {
    isFavorite: false,
    isTrashed: false,
  });
});

test("静的生成(サーバ描画)のHTMLには管理UIが出ない", () => {
  assert.equal(renderToStaticMarkup(createElement(CaseAdminActions, { id: "a" })), "");
});

const html = (isFavorite: boolean, isTrashed: boolean) =>
  renderToStaticMarkup(
    createElement(CaseAdminButtons, {
      isFavorite,
      isTrashed,
      onToggleFavorite: () => {},
      onToggleTrash: () => {},
    }),
  );

test("未登録の事例: 追加/ごみ箱に入れる、aria-pressed=false、バッジなし", () => {
  const h = html(false, false);
  assert.match(h, /aria-label="お気に入りに追加" aria-pressed="false"/);
  assert.match(h, /aria-label="ごみ箱に入れる" aria-pressed="false"/);
  assert.doesNotMatch(h, />ゴミ箱</);
});

test("お気に入り済み・ゴミ箱入り: 解除/復元、aria-pressed=true、バッジあり", () => {
  const h = html(true, true);
  assert.match(h, /aria-label="お気に入りを解除" aria-pressed="true"/);
  assert.match(h, /aria-label="復元" aria-pressed="true"/);
  assert.match(h, />ゴミ箱</);
});

type ButtonProps = { "aria-label"?: string; onClick?: () => void; children?: ReactNode; type?: string };

function findButtons(node: ReactNode, out: ReactElement<ButtonProps>[] = []) {
  if (Array.isArray(node)) node.forEach((n) => findButtons(n, out));
  else if (isValidElement<ButtonProps>(node)) {
    if (node.type === "button") out.push(node);
    findButtons(node.props.children, out);
  }
  return out;
}

test("各ボタンは対応するトグルだけを呼ぶ", () => {
  const calls: string[] = [];
  const buttons = findButtons(
    CaseAdminButtons({
      isFavorite: false,
      isTrashed: false,
      onToggleFavorite: () => calls.push("fav"),
      onToggleTrash: () => calls.push("trash"),
    }),
  );
  const click = (label: string) => buttons.find((b) => b.props["aria-label"] === label)!.props.onClick!();
  click("お気に入りに追加");
  assert.deepEqual(calls, ["fav"]);
  click("ごみ箱に入れる");
  assert.deepEqual(calls, ["fav", "trash"]);
  assert.ok(buttons.every((b) => b.props.type === "button"));
});
