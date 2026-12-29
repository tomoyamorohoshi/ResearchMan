import type { ReactNode } from "react";
import RmLogo from "./RmLogo";
import TopTabs, { type TabKey } from "./TopTabs";

// 大分類5ページ共通のヘッダー。左にロゴ、右にタブ。配置は globals.css の .sh-*
// awards（賞の一覧）と viewToggle（3D MAP）は必要なページだけが渡す。DOM順はタブ→3D MAP→賞の一覧
export default function SiteHeader({
  active, awards, viewToggle,
}: {
  active: TabKey; awards?: ReactNode; viewToggle?: ReactNode;
}) {
  return (
    <header className="site-header border-b border-gray-300">
      <h1 className="sh-logo">
        <RmLogo className="h-full w-full" />
      </h1>
      <TopTabs active={active} />
      {viewToggle && <div className="sh-map">{viewToggle}</div>}
      {awards && <div className="sh-awards">{awards}</div>}
    </header>
  );
}
