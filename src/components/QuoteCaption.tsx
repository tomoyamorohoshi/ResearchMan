import { quoteSource } from "@/lib/quoteSource";

type Props = {
  thumbnail: string;
  link: string | undefined | null;
  owner: string | undefined | null;
  className?: string;
};

/** 引用した画像の直下に置く「引用｜出典：…」の1行。 */
export default function QuoteCaption({ thumbnail, link, owner, className = "" }: Props) {
  const s = quoteSource({ thumbnail, link, owner });
  return (
    <figcaption className={`flex items-baseline gap-2 text-[11px] leading-snug text-gray-500 ${className}`}>
      <span className="shrink-0 border border-gray-400 px-1.5 py-0.5 text-[10px] font-bold leading-none text-gray-600">引用</span>
      {s && (
        <span className="min-w-0 break-words">
          出典：
          {s.href ? (
            <a href={s.href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-gray-900">
              {s.label}
            </a>
          ) : (
            s.label
          )}
        </span>
      )}
    </figcaption>
  );
}
