import { exhibitionItems, visibleExhibitions, todayJst, EXHIBITION_TAGS } from "@/lib/exhibition";
import ExhibitionGalleryClient from "@/components/ExhibitionGalleryClient";
import ExhibitionIntakeBox from "@/components/ExhibitionIntakeBox";
import AdminOnly from "@/components/AdminOnly";
import SiteHeader from "@/components/SiteHeader";

export const metadata = {
  title: "Exhibition | ResearchMan",
  description: "メディアアート・インスタレーション・デザインなど、日本全国の開催中／開催前の展覧会アーカイブ",
};

export default function ExhibitionPage() {
  // 初期描画はサーバ計算の今日(JST)で ended を除外（クライアントが mount 後に再計算する）
  const initialToday = todayJst();
  const items = visibleExhibitions(exhibitionItems, initialToday);
  return (
    <main className="min-h-screen">
      <SiteHeader active="exhibition" />

      <AdminOnly>
        <ExhibitionIntakeBox />
      </AdminOnly>

      <ExhibitionGalleryClient items={items} initialToday={initialToday} tagVocabulary={EXHIBITION_TAGS} />
    </main>
  );
}
