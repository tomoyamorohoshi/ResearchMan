import Link from "next/link";
import { TAB_OUTLINES, UNITS_PER_EM } from "./tabOutlines";

// アーカイブ切替タブ（Case / Technology / Exhibition / Visit / Ideas）。位置と大きさは globals.css の .sh-tabs
// 文字は題字と同じ書体を輪郭にしたもの（Webフォント配信不可のため。scripts/gen-header-assets.py で生成）
const tabs = [
  { key: "cases", href: "/", label: "Case Study" },
  { key: "tech", href: "/technology", label: "Technology" },
  { key: "exhibition", href: "/exhibition", label: "Exhibition" },
  { key: "visit", href: "/visit", label: "Visit" },
  { key: "ideas", href: "/ideas", label: "Ideas" },
] as const;

export type TabKey = (typeof tabs)[number]["key"];

export default function TopTabs({ active }: { active: TabKey }) {
  return (
    <nav className="sh-tabs" aria-label="アーカイブ切替">
      {tabs.map((t) => {
        const on = t.key === active;
        // 太さは CSS で出し分ける（非選択はスマホ350・PC400、選択中は600）
        const weights = on
          ? ([["600", ""]] as const)
          : ([["350", "md:hidden"], ["400", "hidden md:block"]] as const);
        return (
          <Link key={t.key} href={t.href} aria-current={on ? "page" : undefined} aria-label={t.label}>
            {weights.map(([w, visibility]) => {
              const { width, d } = TAB_OUTLINES[t.key][w];
              return (
                <svg
                  key={w}
                  aria-hidden="true"
                  focusable="false"
                  viewBox={`0 ${-UNITS_PER_EM} ${width} ${UNITS_PER_EM}`}
                  className={visibility}
                  style={{ width: `${width / UNITS_PER_EM}em` }}
                >
                  <path fill="currentColor" d={d} />
                </svg>
              );
            })}
          </Link>
        );
      })}
    </nav>
  );
}
