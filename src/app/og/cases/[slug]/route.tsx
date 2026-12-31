// 事例ページの OGP 画像。元画像をそのまま出さず、引用枠・出典・RM の一言を付けて1枚にする。
import { ImageResponse } from "next/og";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { getCaseById } from "@/lib/cases";
import { quoteSource } from "@/lib/quoteSource";
import { fitBox, letterboxCrop, ogImageSources, summarySize } from "@/lib/ogCard";

const asset = (name: string) => readFile(join(process.cwd(), "src/assets/og", name));
const assets = Promise.all([asset("NotoSansJP-Regular.subset.ttf"), asset("NotoSansJP-Bold.subset.ttf"), asset("rm-logo.svg")]);

async function loadImage(thumbnail: string, origin: string) {
  for (const url of ogImageSources(thumbnail, origin)) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (!res.ok) continue;
      const input = Buffer.from(await res.arrayBuffer());
      const meta = await sharp(input).metadata();
      if (!meta.width || !meta.height || meta.width <= 120) continue;
      const crop = letterboxCrop(url, meta.width, meta.height);
      const box = fitBox(crop?.width ?? meta.width, crop?.height ?? meta.height, 684, 470);
      const img = crop ? sharp(input).extract(crop) : sharp(input);
      const jpg = await img.resize(box.width, box.height).flatten({ background: "#ffffff" }).jpeg({ quality: 88 }).toBuffer();
      return { src: `data:image/jpeg;base64,${jpg.toString("base64")}`, ...box };
    } catch {
      // 次の候補へ
    }
  }
  return null;
}

export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const c = getCaseById(slug);
  if (!c) return new Response("Not Found", { status: 404 });
  const [[regular, bold, logo], image] = await Promise.all([assets, loadImage(c.thumbnail, new URL(request.url).origin)]);
  const source = quoteSource({ thumbnail: c.thumbnail, link: c.link, owner: c.client });

  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", background: "#ebebe3", color: "#111111", padding: 36, fontFamily: "NotoSansJP" }}>
        {image && (
          <div style={{ width: 724, height: 558, display: "flex", flexDirection: "column", background: "#ffffff", border: "4px solid #111111", padding: "14px 16px 16px" }}>
            <div style={{ display: "flex", alignItems: "center", height: 40 }}>
              <div style={{ display: "flex", fontWeight: 700, fontSize: 26, marginRight: 18, flexShrink: 0 }}>引用</div>
              {source && <div style={{ display: "block", fontSize: 21, lineClamp: 1, width: 600 }}>{`出典：${source.label}`}</div>}
            </div>
            <div style={{ display: "flex", flex: 1, alignItems: "center", justifyContent: "center" }}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={image.src} width={image.width} height={image.height} alt="" />
            </div>
          </div>
        )}
        <div style={{ display: "flex", flex: 1, flexDirection: "column", justifyContent: "space-between", paddingLeft: image ? 32 : 24 }}>
          <div style={{ display: "block", fontWeight: 700, fontSize: image ? summarySize(c.summary) : 52, lineHeight: 1.42, lineClamp: image ? 9 : 5 }}>{c.summary}</div>
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={`data:image/svg+xml;base64,${logo.toString("base64")}`} width={213} height={120} alt="" />
          </div>
        </div>
      </div>
    ),
    {
      width: 1200,
      height: 630,
      fonts: [
        { name: "NotoSansJP", data: regular, weight: 400 },
        { name: "NotoSansJP", data: bold, weight: 700 },
      ],
      headers: { "Cache-Control": "public, max-age=3600, s-maxage=31536000" },
    },
  );
}
