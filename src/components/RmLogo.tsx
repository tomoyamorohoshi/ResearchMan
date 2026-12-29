import Image from "next/image";

// ヘッダー左上のロゴ（線画＋Research / Man の左揃え2段）。素材は viewBox 921.8x466 で、下端が人の足元と Man の下端。
// 既定の大きさは「← Archive」が付くヘッダー用（スマホ46px・PC64px）。大分類ページは SiteHeader が大きさを指定する。
export default function RmLogo({ className = "h-[46px] w-[91px] md:h-16 md:w-[127px]" }: { className?: string }) {
  return (
    <Image
      src="/rm-logo-header.svg"
      alt="ResearchMan"
      width={265}
      height={134}
      loading="eager"
      className={`block shrink-0 ${className}`}
    />
  );
}
