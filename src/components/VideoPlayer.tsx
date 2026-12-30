"use client";

import { useState } from "react";
import Image from "next/image";
import QuoteCaption from "@/components/QuoteCaption";
import { isMissingYoutubeThumb } from "@/lib/quoteSource";

type Props = {
  videoId: string;
  title: string;
  // 本画像の読込前に見せる下敷き画像（一覧で読込済みの縮小サムネ）
  placeholder?: string;
  // 動画が YouTube から消えていたときに、代わりに引用として出す静止画と出典
  still: string;
  link?: string;
  owner?: string;
};

export default function VideoPlayer({ videoId, title, placeholder, still, link, owner }: Props) {
  const [playing, setPlaying] = useState(false);
  const thumb = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  // 削除・非公開の動画は、サムネイルが 404（中身は灰色の代用画像）になる
  const [gone, setGone] = useState(false);

  const hasStill = !still.startsWith("https://i.ytimg.com/");

  if (gone) {
    return (
      <figure className="mb-8">
        <div className="relative aspect-video rounded-xl overflow-hidden mb-2 bg-gray-100">
          {hasStill && <Image src={still} alt={title} fill className="object-contain" priority />}
        </div>
        {hasStill && <QuoteCaption thumbnail={still} link={link} owner={owner} />}
        <p className="mt-1 text-[11px] text-gray-500">動画は YouTube で公開が終わっています。</p>
      </figure>
    );
  }

  return (
    <figure className="mb-8">
    <div
      className="relative aspect-video rounded-xl overflow-hidden mb-2 bg-black bg-cover bg-center"
      style={placeholder ? { backgroundImage: `url("${placeholder}")` } : undefined}
    >
      {playing ? (
        <iframe
          src={`https://www.youtube.com/embed/${videoId}?autoplay=1&rel=0&modestbranding=1`}
          title={title}
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
          allowFullScreen
          className="absolute inset-0 w-full h-full"
        />
      ) : (
        <>
          <Image
            src={thumb}
            onError={() => setGone(true)}
            onLoad={(e) => {
              if (isMissingYoutubeThumb(e.currentTarget.naturalWidth)) setGone(true);
            }}
            alt={title}
            fill
            className="object-cover"
            priority
          />
          {/* 再生ボタン */}
          <button
            onClick={() => setPlaying(true)}
            aria-label="動画を再生"
            className="absolute inset-0 flex items-center justify-center group"
          >
            <div className="bg-black/60 group-hover:bg-red-600 transition-colors duration-200 rounded-full w-16 h-16 flex items-center justify-center shadow-lg">
              <svg
                className="w-7 h-7 text-white translate-x-0.5"
                viewBox="0 0 24 24"
                fill="currentColor"
              >
                <path d="M8 5v14l11-7z" />
              </svg>
            </div>
          </button>
        </>
      )}
    </div>
    <QuoteCaption thumbnail={thumb} link={link} owner={owner} />
    </figure>
  );
}
