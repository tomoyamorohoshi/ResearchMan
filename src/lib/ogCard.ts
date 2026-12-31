// 事例ページの OGP 画像（/og/cases/<id>）で使う純関数。画像は引用元＋RM の一言で単独でも引用と分かる形にする。
const YT = /^https:\/\/i\.ytimg\.com\/vi\/([\w-]{11})\//;

/** OGP に出す題名。社内向けの注記は外に出さない。 */
export function ogTitle(title: string): string {
  return title.replace(/（正式タイトル未確認）/g, "").trim();
}

/** X がカードの左下に重ねる題名。右下のロゴにかからないよう、長ければカッコの前まで、それでも長ければ切る。 */
const TITLE_MAX = 54; // 半角換算。実際の表示（1/1 の投稿）で測ると約59でロゴに届く
const widthOf = (s: string) => [...s].reduce((n, c) => n + (c.charCodeAt(0) > 0xff ? 2 : 1), 0);
export function ogCardTitle(title: string): string {
  const full = ogTitle(title);
  if (widthOf(full) <= TITLE_MAX) return full;
  const head = full.split("（")[0].trim() || full;
  if (widthOf(head) <= TITLE_MAX) return head;
  let out = "";
  for (const c of head) {
    if (widthOf(out + c) > TITLE_MAX - 2) break;
    out += c;
  }
  return `${out.trim()}…`;
}

/** 読みにいく画像の候補（先に大きい版）。サイト内のパスは origin を付ける。 */
export function ogImageSources(thumbnail: string, origin: string): string[] {
  const yt = YT.exec(thumbnail);
  if (yt) return [`https://i.ytimg.com/vi/${yt[1]}/maxresdefault.jpg`, thumbnail];
  if (thumbnail.startsWith("/")) return [new URL(thumbnail, origin).href];
  return /^https:\/\//.test(thumbnail) ? [thumbnail] : [];
}

/** YouTube の hqdefault（480×360）は上下に黒帯が入る。元の 16:9 部分だけの範囲を返す。 */
export function letterboxCrop(url: string, width: number, height: number) {
  if (!YT.test(url) || Math.abs(width / height - 4 / 3) > 0.01) return null;
  const h = Math.round((width * 9) / 16);
  return { left: 0, top: Math.round((height - h) / 2), width, height: h };
}

/** 切り取らずに枠へ収める。 */
export function fitBox(w: number, h: number, maxW: number, maxH: number) {
  const k = Math.min(maxW / w, maxH / h);
  return { width: Math.round(w * k), height: Math.round(h * k) };
}

/** 一言の文字サイズ。スマホの X では約3割の大きさになるので、できるだけ大きく保つ。 */
export function summarySize(text: string): number {
  const n = [...text].length;
  return n <= 66 ? 33 : n <= 90 ? 29 : 25;
}
