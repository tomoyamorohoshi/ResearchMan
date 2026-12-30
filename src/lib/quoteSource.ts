// 引用枠に出す出典（権利者名＋掲載元）。詳細ページと3Dの右パネルで共通に使う。
export type QuoteSource = { label: string; href: string | null };

const YT_THUMB = /^https:\/\/i\.ytimg\.com\/vi\/([\w-]{11})\//;

function httpUrl(link: string | undefined | null): URL | null {
  if (!link) return null;
  try {
    const u = new URL(link);
    return u.protocol === "https:" || u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

/** 消えた動画の hqdefault.jpg は、404 でも幅120pxの代用画像が表示される（本物は幅480px）。 */
export function isMissingYoutubeThumb(naturalWidth: number): boolean {
  return naturalWidth > 0 && naturalWidth <= 120;
}

/** 出典が何も分からないときだけ null。YouTube の画像は動画ページを出典にする。 */
export function quoteSource({
  thumbnail,
  link,
  owner,
}: {
  thumbnail: string;
  link: string | undefined | null;
  owner: string | undefined | null;
}): QuoteSource | null {
  const name = (owner ?? "").trim().replace(/^([^（][^]*?)（[^（）]*）$/, "$1").trim();
  const yt = YT_THUMB.exec(thumbnail);
  const url = httpUrl(link);
  const place = yt ? "YouTube" : url ? url.hostname.replace(/^www\./, "") : "";
  const href = yt ? `https://www.youtube.com/watch?v=${yt[1]}` : url ? (link as string) : null;
  if (!name && !place) return null;
  return { label: name && place ? `${name}（${place}）` : name || place, href };
}
