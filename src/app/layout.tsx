import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import FlipBridge from "@/components/FlipBridge";
import AdminBadge from "@/components/AdminBadge";
import SiteFooter from "@/components/SiteFooter";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  // 各ページの相対og:image（/thumbnails/...）を絶対URLへ解決するための基点
  metadataBase: new URL("https://research-man.vercel.app"),
  title: "ResearchMan — Creative Case Archive",
  description: "Cannes Lions / D&AD / Clio / ACC — 世界と国内のクリエイティブ事例アーカイブ",
  // 公開サイト（閲覧のみ）。検索エンジンには載せない（noindex維持）
  robots: { index: false, follow: false },
  icons: {
    icon: "/icon.svg",
    apple: "/apple-icon.png",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">{children}<SiteFooter /><FlipBridge /><AdminBadge /></body>
    </html>
  );
}
