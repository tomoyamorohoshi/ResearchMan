import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import FlipBridge from "@/components/FlipBridge";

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
  // 合言葉で閉じた非公開サイト。検索エンジンには載せない
  robots: { index: false, follow: false },
  icons: {
    icon: "/icon.svg",
    apple: "/apple-icon.svg",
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
      <body className="min-h-full flex flex-col">{children}<FlipBridge /></body>
    </html>
  );
}
