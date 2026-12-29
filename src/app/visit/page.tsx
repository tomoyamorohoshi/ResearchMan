import { exhibitionItems, todayJst } from "@/lib/exhibition";
import venueGeoJson from "../../../data/venue-geo.json";
import type { VenueGeo } from "@/lib/visit";
import VisitClient from "@/components/VisitClient";
import SiteHeader from "@/components/SiteHeader";

export const metadata = {
  title: "Visit | ResearchMan",
  description: "「行きたい」を押した展覧会を、地図と会期で見る",
};

// 「今日」をリクエストごとに決めるため静的化しない
export const dynamic = "force-dynamic";

export default function VisitPage() {
  return (
    <main className="min-h-screen">
      <SiteHeader active="visit" />

      <VisitClient
        items={exhibitionItems}
        geo={venueGeoJson as unknown as VenueGeo}
        initialToday={todayJst()}
      />
    </main>
  );
}
