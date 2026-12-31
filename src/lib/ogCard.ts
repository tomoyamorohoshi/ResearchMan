// 事例ページの OGP 画像（/og/cases/<id>）で使う純関数。画像は「引用」枠＋出典＋RM の一言で単独でも引用と分かる形にする。
const YT = /^https:\/\/i\.ytimg\.com\/vi\/([\w-]{11})\//;

/** OGP に出す題名。社内向けの注記は外に出さない。 */
export function ogTitle(title: string): string {
  return title.replace(/（正式タイトル未確認）/g, "").trim();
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
  return n <= 48 ? 40 : n <= 66 ? 35 : n <= 90 ? 30 : 26;
}
