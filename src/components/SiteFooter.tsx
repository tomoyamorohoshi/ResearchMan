// 全ページの下に出す、引用の説明と取り下げの連絡先。
export default function SiteFooter() {
  return (
    <footer className="border-t border-gray-300 bg-[#eeece7] px-4 py-6 text-[11px] leading-relaxed text-gray-500">
      <p>
        掲載している画像・動画の権利は、それぞれの権利者にあります。事例を紹介・解説するために引用しています。
      </p>
      <p>
        掲載の取り下げや修正のご連絡は、X の{" "}
        <a
          href="https://x.com/researchman_jp"
          target="_blank"
          rel="noopener noreferrer"
          className="underline underline-offset-2 hover:text-gray-900"
        >
          @researchman_jp
        </a>{" "}
        までお願いします。確認のうえ、すぐに対応します。
      </p>
    </footer>
  );
}
