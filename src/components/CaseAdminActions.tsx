"use client";

// 事例詳細ページのヒーロー画像に重ねる、管理者専用の★・ゴミ箱ボタン。
// 状態と保存先は一覧カード(CaseCard)と同じ useFavorites / useTrash を使う。
import { useAdmin } from "@/hooks/useAdmin";
import { useFavorites } from "@/hooks/useFavorites";
import { useTrash } from "@/hooks/useTrash";
import { selectCaseAdminView } from "@/lib/caseAdminView";

export default function CaseAdminActions({ id }: { id: string }) {
  const { isAdmin, ready } = useAdmin();
  const { favorites, toggle: toggleFavorite, mounted: favoritesMounted } = useFavorites();
  const { trashed, toggle: toggleTrash, mounted: trashMounted } = useTrash();
  const view = selectCaseAdminView({ id, isAdmin, ready, favorites, favoritesMounted, trashed, trashMounted });
  if (!view) return null;
  return (
    <CaseAdminButtons
      {...view}
      onToggleFavorite={() => toggleFavorite(id)}
      onToggleTrash={() => toggleTrash(id)}
    />
  );
}

type ButtonsProps = {
  isFavorite: boolean;
  isTrashed: boolean;
  onToggleFavorite: () => void;
  onToggleTrash: () => void;
};

// 明るい画像の上でも見えるよう、ボタンに薄い下地を敷く（アイコンと色は一覧カードと同じ）
const BUTTON_CLASS =
  "w-7 h-7 flex items-center justify-center rounded-full bg-black/40 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600";

export function CaseAdminButtons({ isFavorite, isTrashed, onToggleFavorite, onToggleTrash }: ButtonsProps) {
  return (
    <div className="absolute top-2 right-2 z-10 flex items-center gap-1">
      {isTrashed && (
        <span className="text-[10px] font-black leading-none px-1.5 py-1 bg-red-600 text-white">ゴミ箱</span>
      )}
      <button
        type="button"
        onClick={onToggleTrash}
        aria-label={isTrashed ? "復元" : "ごみ箱に入れる"}
        aria-pressed={isTrashed}
        className={`${BUTTON_CLASS} ${isTrashed ? "text-white/80 hover:text-emerald-300" : "text-white/80 hover:text-red-300"}`}
      >
        {isTrashed ? (
          // 復元アイコン（undo矢印）
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-4 h-4 drop-shadow" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 15L4 10m0 0l5-5m-5 5h11a4 4 0 014 4v1" />
          </svg>
        ) : (
          // ごみ箱アイコン
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-4 h-4 drop-shadow" aria-hidden="true">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M6 7h12M9 7V5a1 1 0 011-1h4a1 1 0 011 1v2m2 0l-.867 12.142A2 2 0 0115.138 21H8.862a2 2 0 01-1.995-1.858L6 7z"
            />
          </svg>
        )}
      </button>
      <button
        type="button"
        onClick={onToggleFavorite}
        aria-label={isFavorite ? "お気に入りを解除" : "お気に入りに追加"}
        aria-pressed={isFavorite}
        className={`${BUTTON_CLASS} ${isFavorite ? "text-yellow-400" : "text-white/80 hover:text-yellow-300"}`}
      >
        <svg
          viewBox="0 0 24 24"
          fill={isFavorite ? "currentColor" : "none"}
          stroke="currentColor"
          strokeWidth={2}
          className="w-4 h-4 drop-shadow"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M11.48 3.499a.562.562 0 011.04 0l2.125 5.111a.563.563 0 00.475.345l5.518.442c.499.04.701.663.321.988l-4.204 3.602a.563.563 0 00-.182.557l1.285 5.385a.562.562 0 01-.84.61l-4.725-2.885a.563.563 0 00-.586 0L6.982 20.54a.562.562 0 01-.84-.61l1.285-5.386a.562.562 0 00-.182-.557l-4.204-3.602a.562.562 0 01.321-.988l5.518-.442a.563.563 0 00.475-.345L11.48 3.5z"
          />
        </svg>
      </button>
    </div>
  );
}
