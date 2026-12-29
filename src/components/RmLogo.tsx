import Image from "next/image";

// ヘッダー左上のロゴ（線画＋Research / Man の2段）。素材は viewBox 858x484、表示の高さは40px。
export default function RmLogo() {
  return <Image src="/rm-logo.svg" alt="ResearchMan" width={71} height={40} loading="eager" className="block h-10 w-[71px] shrink-0" />;
}
