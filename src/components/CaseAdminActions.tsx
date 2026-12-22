"use client";

// 事例詳細ページの管理者専用★・ゴミ箱ボタン。画像事例はヒーロー画像に重ね、
// 動画事例は再生後の iframe の操作を塞がないようメディア直下に置く（placement="below"）。
// 状態と保存先は一覧カード(CaseCard)と同じ useFavorites / useTrash を使う。
import { useAdmin } from "@/hooks/useAdmin";
import { useFavorites } from "@/hooks/useFavorites";
import { useTrash } from "@/hooks/useTrash";
import { selectCaseAdminView } from "@/lib/caseAdminView";

type Placement = "overlay" | "below";

export default function CaseAdminActions({ id, placement }: { id: string; placement?: Placement }) {
  const { isAdmin, ready } = useAdmin();
  const { favorites, toggle: toggleFavorite, mounted: favoritesMounted } = useFavorites();
  const { trashed, toggle: toggleTrash, mounted: trashMounted } = useTrash();
  const view = selectCaseAdminView({ id, isAdmin, ready, favorites, favoritesMounted, trashed, trashMounted });
  if (!view) return null;
  return (
    <CaseAdminButtons
      {...view}
      placement={placement}
      onToggleFavorite={() => toggleFavorite(id)}
      onToggleTrash={() => toggleTrash(id)}
    />
  );
}

type ButtonsProps = {
  isFavorite: boolean;
  isTrashed: boolean;
  placement?: Placement;
  onToggleFavorite: () => void;
  onToggleTrash: () => void;
};

// 白い画像の上でもアイコンが3:1以上になる濃さの下地を敷く。
// focusリングは白の内側＋暗色の外側の二重で、どの画像の上でも見える
const BUTTON_CLASS =
  "w-7 h-7 flex items-center justify-center rounded-full bg-black/65 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-white focus-visible:shadow-[0_0_0_4px_rgba(0,0,0,0.85)]";

// below: VideoPlayer の下余白(mb-8)を詰めてメディア直下の右寄せにする
const WRAPPER_CLASS: Record<Placement, string> = {
  overlay: "absolute top-2 right-2 z-10 flex items-center gap-1",
  below: "flex items-center justify-end gap-1 -mt-6 mb-3",
};

export function CaseAdminButtons({
  isFavorite,
  isTrashed,
  placement = "overlay",
  onToggleFavorite,
  onToggleTrash,
}: ButtonsProps) {
  return (
    <div className={WRAPPER_CLASS[placement]}>
      {isTrashed && (
        <span className="text-[10px] font-black leading-none px-1.5 py-1 bg-red-600 text-white">ゴミ箱</span>
      )}
      <button
        type="button"
        onClick={onToggleTrash}
        aria-label="ゴミ箱"
        aria-pressed={isTrashed}
        title={isTrashed ? "クリックで復元" : "クリックでゴミ箱に入れる"}
        className={`${BUTTON_CLASS} ${isTrashed ? "text-white hover:text-emerald-300" : "text-white hover:text-red-300"}`}
      >
        {isTrashed ? (
          // 復元アイコン（undo矢印）
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-4 h-4 drop-shadow" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 15L4 10m0 0l5-5m-5 5h11a4 4 0 014 4v1" />
          </svg>
        ) : (
          // ゴミ箱アイコン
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
        aria-label="お気に入り"
        aria-pressed={isFavorite}
        title={isFavorite ? "クリックでお気に入りを解除" : "クリックでお気に入りに追加"}
        className={`${BUTTON_CLASS} ${isFavorite ? "text-yellow-400" : "text-white hover:text-yellow-300"}`}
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
