import { techItems } from "@/lib/tech";
import IdeasPoster from "@/components/IdeasPoster";
import SiteHeader from "@/components/SiteHeader";

// アイデア→カテゴリ導出用のtech.json id→domains[0]対応表。
// IdeasPosterはいいね/ゴミ箱機能(hooks)を持つためClient Componentになった。
// Server ComponentからClient Componentへは、MapではなくシリアライズOKなタプル配列で渡す
// （IdeasPoster.tsx側でMapへ復元する）
const techDomainEntries: [string, string][] = techItems.map((t) => [t.id, t.domains[0]]);

export const metadata = {
  title: "Ideas | ResearchMan",
  description:
    "毎朝配信している「アイデアの種」（Case Study × Technology の掛け合わせ）のアーカイブ",
};

export default function IdeasPage() {
  return (
    // overflow-x-hidden: ポスターのカードはhover/rotateでわずかに軸交差矩形が視覚上の境界から
    // はみ出すことがある（回転した矩形は見た目上の外接矩形が広がるため）。デザインはそのままに
    // 水平スクロールバーの発生だけを防ぐ安全策
    <main className="min-h-screen overflow-x-hidden">
      <SiteHeader active="ideas" />

      <IdeasPoster techDomainEntries={techDomainEntries} />
    </main>
  );
}
