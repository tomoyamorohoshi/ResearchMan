// 一般公開の画面がゴミ箱の事例・アイデアを隠すための、読み取り専用の「ゴミ箱 id だけ」API。
// お気に入り・いいね・行きたいの中身は返さない。キャッシュは短め（CDN 60秒）。
// Blob 未設定（ローカル・未セットアップのプレビュー）は空配列の 200。読み出し失敗は 503（クライアントは空扱い）。
import { isBlobConfigured, readTrashBlob, readIdeaTrashBlob } from "@/lib/favoritesStore";
import { trashedIdsOf } from "@/lib/adminAuth";

export const dynamic = "force-dynamic";

const CACHE = "public, max-age=30, s-maxage=60, stale-while-revalidate=60";

export async function GET() {
  if (!isBlobConfigured()) {
    return Response.json({ cases: [], ideas: [] }, { headers: { "Cache-Control": CACHE } });
  }
  try {
    const [cases, ideas] = await Promise.all([readTrashBlob(), readIdeaTrashBlob()]);
    return Response.json(
      { cases: trashedIdsOf(cases), ideas: trashedIdsOf(ideas) },
      { headers: { "Cache-Control": CACHE } },
    );
  } catch (err) {
    console.error("[api/trash-ids] GET failed", err);
    return Response.json({ error: "internal error" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
