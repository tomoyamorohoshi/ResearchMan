// 新しく採用する画像が「その事例のもの」かを headless `claude -p`（sonnet）で確認する。
// 画像は Read ツールで読ませる（ローカルファイルのみ）。出力 JSON {match:boolean, reason:string}。
// 判定不能（CLI失敗・JSON不正）は match:false 扱い（誤採用より再探索を優先）。error フィールドで区別できる。
import { resolveClaudeBin, runClaudeJson } from "./claude-cli.mjs";

const clip = (s, n) => String(s || "").replace(/\s+/g, " ").slice(0, n);

export function buildMatchPrompt(c, imagePath) {
  return `広告/クリエイティブ事例のサムネイル候補が、本当にその事例のものかを判定してください。
まず Read ツールで次の画像ファイルを開いて内容を見る: ${imagePath}

事例情報:
- タイトル: ${clip(c.title, 200)}
- クライアント/ブランド: ${clip(c.client, 120)}
- 代理店: ${clip(c.agency, 160)}
- 年: ${c.year || "不明"}
- 概要: ${clip(c.overview || c.summary, 500)}

判定基準:
- match=true: 画像がこの事例のキービジュアル・映像の場面・実施物・ブランド名/ロゴ入りの事例画像など、この事例と整合する。
- match=false: 別のキャンペーン・別のブランド/商品、代理店の一般的なヘッダー/ロゴ一覧、無関係な写真・ストック画像、年や内容が明らかに違う、ほぼ単色・エラー画面。
迷う場合は、ブランド/商品/内容が事例説明と矛盾しなければ true、矛盾または全く関連が見えなければ false。
最後にJSONだけを出力: {"match":true|false,"reason":"20〜60字の根拠"}`;
}

export async function verifyImageMatch(c, imagePath, { run = runClaudeJson, timeout = 3 * 60 * 1000 } = {}) {
  try {
    const out = run(resolveClaudeBin(), buildMatchPrompt(c, imagePath), { timeout, marker: '"match"', model: "sonnet", allowedTools: "Read" });
    if (typeof out?.match !== "boolean") return { match: false, reason: "判定JSON不正", error: true };
    return { match: out.match, reason: String(out.reason || "") };
  } catch (e) {
    return { match: false, reason: `判定失敗: ${String(e?.message || e).slice(0, 100)}`, error: true };
  }
}
