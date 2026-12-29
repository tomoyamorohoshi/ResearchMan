import { techItems, TECH_TYPES, allDomains, allTechYears } from "@/lib/tech";
import TechGalleryClient from "@/components/TechGalleryClient";
import SiteHeader from "@/components/SiteHeader";
import { ViewModeProvider } from "@/components/ViewModeContext";
import ViewModeToggle from "@/components/ViewModeToggle";

export const metadata = {
  title: "Technology | ResearchMan",
  description:
    "AI・HCI・CG・先端メディアテクノロジーの研究・プロトタイプ・ツールを国内外から収集するアーカイブ",
};

export default function TechnologyPage() {
  return (
    <main className="min-h-screen">
      <ViewModeProvider>
        <SiteHeader active="tech" viewToggle={<ViewModeToggle />} />

        <TechGalleryClient
          items={techItems}
          types={TECH_TYPES}
          domains={allDomains}
          years={allTechYears}
        />
      </ViewModeProvider>
    </main>
  );
}
