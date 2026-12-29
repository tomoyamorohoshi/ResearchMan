"use client";

import { useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import dynamic from "next/dynamic";
import type { Case } from "@/lib/cases";
import { deriveCaseFacets } from "@/lib/caseFacets";
import CaseCard from "./CaseCard";
import CasePanel from "./CasePanel";
import { useFavorites } from "@/hooks/useFavorites";
import { useAdmin } from "@/hooks/useAdmin";
import { useIsPhone } from "@/hooks/useIsPhone";
import { useTrash } from "@/hooks/useTrash";
import { useGraphViewTransition } from "@/hooks/useGraphViewTransition";
import { caseGraphAdapter } from "@/lib/caseGraphAdapter";
import { compareByAward } from "@/lib/awardLevel";
import { compareByAwardForCollection, type OrgKey } from "@/lib/awards";
import { tabSources, getSourceKind } from "@/lib/researchSources";
import { TAG_AXES, tagAxis, tagLabel } from "@/lib/tags";
import type { Graph3DViewProps } from "./Graph3DView";
import { fetchDataJson } from "@/lib/publicDataBlob";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import {
  INITIAL_VISIBLE,
  hasMoreToShow,
  nextVisibleCount,
  resolveVisibleCount,
  type VisibleState,
} from "@/lib/progressiveList";

const SEARCH_DEBOUNCE_MS = 150;

// 巨大データJSONのBlob配信の有無（next.config.tsがビルド時に埋め込む。無効なら /data/ のみ）。
// リテラルで参照しないとNext.jsのインライン化対象にならない
const DATA_FROM_BLOB = process.env.NEXT_PUBLIC_DATA_FROM_BLOB === "1";

// 3d-force-graph/threeはwindow依存のためssr:false必須。トグルON時にのみチャンク取得される。
// Graph3DViewはジェネリック関数コンポーネントのため、dynamic()の型引数はこれを直接推論
// できない（next/dynamicの型シグネチャの制約）。このモジュールではCase固定で使うため、
// 呼び出し側の型としてキャストする（実行時の型消去には影響しない。挙動に影響しないキャスト）
const Graph3DView = dynamic(() => import("./Graph3DView"), {
  ssr: false,
  loading: () => (
    <div className="text-center py-32 text-[10px] tracking-[0.3em] uppercase text-gray-400">
      Loading 3D view…
    </div>
  ),
}) as ComponentType<Graph3DViewProps<Case>>;

type Props = {
  // awardsページ（/awards/[org]/[slug]）はサーバー計算済みpropsを明示的に渡す（従来通り）。
  // propsが渡されない場合（TOPページ=/）のみ、mount後にpublic/data/cases.jsonを自己fetchする
  // （ISR Reads削減対応 2026-07-19。data/cases.json(2MB)をページHTML/RSCペイロードへ
  // 埋め込まないための変更で、見た目・機能は変えない）
  cases?: Case[];
  categories?: string[];
  years?: string[];
  regions?: string[];
  sources?: string[];
  tags?: string[];
  defaultSort?: SortOrder;
  // 指定時、award系ソート・バッジは「その部門でのレベル」を使う（部門ページ用）
  awardContext?: { org: OrgKey; year: string; category: string };
};

type SortOrder = "added" | "year" | "award";

// effectiveCasesのフォールバック値。毎回`[]`リテラルを使うと参照が render のたびに変わり、
// それに依存するuseMemo(derivedFacets)が意図せず再計算され続ける（react-hooks/exhaustive-deps
// 警告の原因でもあった）。モジュールスコープの単一参照にして安定させる
const EMPTY_CASES: Case[] = [];

export default function GalleryClient({ cases, categories, years, regions, sources = [], tags = [], defaultSort = "added", awardContext }: Props) {
  const [filters, setFilters] = useState({ category: "", year: "", region: "", source: "", tag: "" });
  const [tab, setTab] = useState("");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortOrder>(defaultSort);
  const [showFavoritesOnly, setShowFavoritesOnly] = useState(false);
  const [showTrashOnly, setShowTrashOnly] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const { isAdmin } = useAdmin();
  const { favorites, toggle, mounted } = useFavorites();
  const { trashed, toggle: toggleTrash, mounted: trashMounted } = useTrash();
  const gridRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);

  // 自己fetchモード（casesがpropsで渡されなかった場合のみ）。awardsページはcasesを常に渡すため
  // このfetchは一切発火しない
  const isSelfFetchMode = cases === undefined;
  const [fetchedCases, setFetchedCases] = useState<Case[] | null>(null);
  // fetch失敗（404・ネットワーク断・JSON破損等）時に「読み込み中」のまま固まらないよう、
  // エラー状態を別途持ち、簡易エラー表示へ遷移させる（レビュー指摘対応）
  const [fetchFailed, setFetchFailed] = useState(false);
  useEffect(() => {
    if (!isSelfFetchMode) return;
    let cancelled = false;
    // 一覧用の軽量インデックス（長文を除いた項目のみ。summaryは検索対象のため全文）。
    // 長文はCasePanelを開いた時に事例ごとのJSONから取得する。一覧が使わない項目は
    // 実行時に存在しないが、使う側（CaseCard/awards/caseGraphAdapter/絞り込み）は参照しない
    fetchDataJson<Case[]>("cases-index.json", DATA_FROM_BLOB)
      .then((data) => {
        if (!cancelled) setFetchedCases(data);
      })
      .catch((err) => {
        console.error("Failed to load cases-index.json", err);
        if (!cancelled) setFetchFailed(true);
      });
    return () => {
      cancelled = true;
    };
    // isSelfFetchModeはprops由来で初回レンダー以降変化しない前提（casesの有無は呼び出し元
    // ページによって固定される）ため、depsに含めない
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const effectiveCases = cases ?? fetchedCases ?? EMPTY_CASES;
  const stillLoading = isSelfFetchMode && fetchedCases === null && !fetchFailed;
  const hasFetchError = isSelfFetchMode && fetchFailed;

  // facet（categories/years/regions/sources/tags）: propsで渡されていれば従来通りそれを使う
  // （awardsページの挙動保持）。渡されていない＝自己fetchモードでは、caseFacets.tsの関数で
  // effectiveCasesから導出する。フィルタ操作のたびに605件相当の再計算が走らないようuseMemoで
  // メモ化する（レビュー指摘対応。フックの呼び出し順序・回数は条件分岐させないため、
  // isSelfFetchModeの分岐はuseMemoの中に閉じる）
  const derivedFacets = useMemo(
    () => (isSelfFetchMode ? deriveCaseFacets(effectiveCases) : null),
    [isSelfFetchMode, effectiveCases],
  );
  const effectiveCategories = derivedFacets ? derivedFacets.categories : (categories ?? []);
  const effectiveYears = derivedFacets ? derivedFacets.years : (years ?? []);
  const effectiveRegions = derivedFacets ? derivedFacets.regions : (regions ?? []);
  const effectiveSources = derivedFacets ? derivedFacets.sources : sources;
  const effectiveTags = derivedFacets ? derivedFacets.tags : tags;

  // filtered/sorted: 3D遷移フック(useGraphViewTransition)がrect採取・優先ロード対象の
  // 算出に使うため、フック呼び出しより前に計算しておく
  // 検索入力は150msデバウンスして全件走査の回数を減らす（入力欄自体はqueryで即時反映）
  const debouncedQuery = useDebouncedValue(query, SEARCH_DEBOUNCE_MS);

  const filtered = useMemo(
    () =>
      effectiveCases.filter((c) => {
        // ごみ箱ビュー時はtrashedのみ表示、通常時はtrashedを除外（TOP一覧・3Dグラフから隠す。
        // data/cases.json本体は変更しない＝復元可能なアーカイブとして残る）
        if (showTrashOnly) {
          if (!trashed.has(c.id)) return false;
        } else if (trashed.has(c.id)) {
          return false;
        }
        if (tab && !(c.sources ?? []).includes(tab)) return false;
        if (showFavoritesOnly && !favorites.has(c.id)) return false;
        if (filters.category && !c.categories.includes(filters.category)) return false;
        if (filters.year && c.year !== filters.year) return false;
        if (filters.region && !c.regions.includes(filters.region)) return false;
        if (filters.source && !(c.sources ?? []).includes(filters.source)) return false;
        if (filters.tag && !(c.tags ?? []).includes(filters.tag)) return false;
        if (debouncedQuery) {
          const q = debouncedQuery.toLowerCase();
          return (
            c.title.toLowerCase().includes(q) ||
            c.summary.toLowerCase().includes(q) ||
            c.client.toLowerCase().includes(q) ||
            c.agency.toLowerCase().includes(q) ||
            (c.tags ?? []).some((t) => t.toLowerCase().includes(q))
          );
        }
        return true;
      }),
    [effectiveCases, showTrashOnly, trashed, tab, showFavoritesOnly, favorites, filters, debouncedQuery],
  );

  const sorted = useMemo(
    () =>
      sort === "year"
        ? [...filtered].sort((a, b) => parseInt(b.year) - parseInt(a.year))
        : sort === "award"
          ? [...filtered].sort(
              awardContext
                ? (a, b) => compareByAwardForCollection(a, b, awardContext.org, awardContext.year, awardContext.category)
                : compareByAward,
            )
          : filtered,
    [filtered, sort, awardContext],
  );

  // 段階描画（無限スクロール）: DOMに作るカードは先頭から visibleCount 件だけ。
  // 絞り込み・並び替え・検索が変わるとkeyが変わり、先頭（INITIAL_VISIBLE）から描き直す。
  // 3Dグラフ(items=sorted)と件数表示(sorted.length)は全件のまま。
  const listKey = JSON.stringify([tab, filters, debouncedQuery, sort, showFavoritesOnly, showTrashOnly]);
  const [visibleState, setVisibleState] = useState<VisibleState>({ key: "", count: INITIAL_VISIBLE });
  const visibleCount = resolveVisibleCount(visibleState, listKey, sorted.length);
  const hasMore = hasMoreToShow(visibleCount, sorted.length);
  const sentinelRef = useRef<HTMLDivElement>(null);

  const { showGrid, showGraph, graphWrapRef, handleGraphReady } = useGraphViewTransition({
    items: effectiveCases,
    sorted,
    adapter: caseGraphAdapter,
    gridRef,
    headerRef,
  });

  // 番兵が画面の少し手前に入ったら追加描画。描画件数が増えるたびに再observeする
  // （番兵がまだ画面近くなら続けて追加される）。グリッド非表示（3D表示中）は番兵が無い
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        setVisibleState((prev) => ({
          key: listKey,
          count: nextVisibleCount(resolveVisibleCount(prev, listKey, sorted.length), sorted.length),
        }));
      },
      { rootMargin: "800px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, visibleCount, listKey, sorted.length, showGrid]);

  // タブ（リサーチオーダー／Radar）— データに1件以上あるものだけ件数付きで表示（trashedは除外）
  const tabs = tabSources
    .map((s) => ({
      ...s,
      count: effectiveCases.filter((c) => !trashed.has(c.id) && (c.sources ?? []).includes(s.tag)).length,
    }))
    .filter((s) => s.count > 0);

  // 「#」ハッシュタグフィルターはアワード系ソースのみ（タブと役割を分ける）
  const awardSources = effectiveSources.filter((s) => getSourceKind(s) === "award");

  // favorites は tech と localStorage を共有しているため、cases に絞らず
  // 集合全体から trashed 分だけ差し引く（従来の「case+tech合算」表示を維持）
  const favoriteCount = mounted
    ? [...favorites].filter((id) => !trashed.has(id)).length
    : 0;
  const trashCount = trashMounted ? trashed.size : 0;
  const activeFilterCount = [filters.category, filters.year, filters.region, filters.source, filters.tag].filter(Boolean).length;

  // スマホは右の件数表示を隠し、件数を検索欄の案内文に入れる
  const isPhone = useIsPhone();
  const searchPlaceholder = !stillLoading && !hasFetchError && isPhone ? `Search ${sorted.length.toLocaleString("en-US")} cases` : "Search...";
  // 検索・絞り込み中は、スマホでも件数を絞り込み欄の下の余白に出す（欄の高さは変えない）
  const isNarrowed = !stillLoading && !hasFetchError && !!(debouncedQuery || tab || activeFilterCount || showFavoritesOnly || showTrashOnly);

  return (
    <>
      {/* ── コントロールバー ── */}
      <div ref={headerRef} className="border-b border-gray-300 bg-[#eeece7] sticky top-0 z-10">
        {/* リサーチオーダー別タブ */}
        {tabs.length > 0 && (
          <div>
            <div
              className="max-w-[1600px] mx-auto px-4 flex items-stretch gap-[18px] md:gap-[22px] overflow-x-auto overflow-y-hidden"
              role="tablist"
              aria-label="リサーチオーダー"
            >
              <TabButton label="All" active={tab === ""} onClick={() => setTab("")} />
              {tabs.map((t) => (
                <TabButton
                  key={t.tag}
                  label={t.label}
                  count={t.count}
                  radar={t.kind === "radar"}
                  active={tab === t.tag}
                  onClick={() => setTab(tab === t.tag ? "" : t.tag)}
                />
              ))}
            </div>
          </div>
        )}
        <div className={`relative max-w-[1600px] mx-auto px-4 py-3 flex items-center gap-3 md:gap-x-[22px] flex-wrap ${isAdmin ? "" : "max-md:flex-nowrap"}`}>
          {/* 検索 */}
          <input
            type="text"
            placeholder={searchPlaceholder}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className={`ctl-search flex-1 ${isAdmin ? "min-w-36" : "min-w-0"} bg-transparent border-b border-gray-400 pb-0.5 text-xs text-gray-900 placeholder-gray-400 focus:outline-none focus:border-gray-900 tracking-wide`}
          />

          {/* フィルタートグル */}
          <button
            onClick={() => setShowFilters((v) => !v)}
            className={`text-[10px] tracking-[0.2em] uppercase font-bold transition-colors ${
              showFilters || activeFilterCount > 0 ? "text-gray-900" : "text-gray-400 hover:text-gray-900"
            }`}
          >
            Filter{activeFilterCount > 0 ? ` (${activeFilterCount})` : ""}
          </button>

          {/* ソート */}
          {(["added", "year", "award"] as SortOrder[]).map((s) => (
            <button
              key={s}
              onClick={() => setSort(s)}
              className={`text-[10px] tracking-[0.2em] uppercase font-bold transition-colors ${
                sort === s ? "text-gray-900" : "text-gray-400 hover:text-gray-900"
              }`}
            >
              {s === "added" ? "New" : s === "year" ? "Year" : "Award"}
            </button>
          ))}

          {/* お気に入り・ごみ箱（管理者のみ） */}
          {isAdmin && (
            <>
            <button
              onClick={() =>
                setShowFavoritesOnly((v) => {
                  const next = !v;
                  if (next) setShowTrashOnly(false); // Trashビューとは排他
                  return next;
                })
              }
              className={`flex items-center gap-1 text-[10px] tracking-[0.2em] uppercase font-bold transition-colors ${
                showFavoritesOnly ? "text-yellow-500" : "text-gray-400 hover:text-gray-900"
              }`}
            >
              <svg viewBox="0 0 24 24" fill={showFavoritesOnly ? "currentColor" : "none"} stroke="currentColor" strokeWidth={2.5} className="w-3 h-3">
                <path strokeLinecap="round" strokeLinejoin="round" d="M11.48 3.499a.562.562 0 011.04 0l2.125 5.111a.563.563 0 00.475.345l5.518.442c.499.04.701.663.321.988l-4.204 3.602a.563.563 0 00-.182.557l1.285 5.385a.562.562 0 01-.84.61l-4.725-2.885a.563.563 0 00-.586 0L6.982 20.54a.562.562 0 01-.84-.61l1.285-5.386a.562.562 0 00-.182-.557l-4.204-3.602a.562.562 0 01.321-.988l5.518-.442a.563.563 0 00.475-.345L11.48 3.5z" />
              </svg>
              Saved{favoriteCount > 0 ? ` ${favoriteCount}` : ""}
            </button>
  
            {/* ごみ箱 */}
            <button
              onClick={() =>
                setShowTrashOnly((v) => {
                  const next = !v;
                  if (next) setShowFavoritesOnly(false); // Savedビューとは排他
                  return next;
                })
              }
              className={`flex items-center gap-1 text-[10px] tracking-[0.2em] uppercase font-bold transition-colors ${
                showTrashOnly ? "text-red-500" : "text-gray-400 hover:text-gray-900"
              }`}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} className="w-3 h-3">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M6 7h12M9 7V5a1 1 0 011-1h4a1 1 0 011 1v2m2 0l-.867 12.142A2 2 0 0115.138 21H8.862a2 2 0 01-1.995-1.858L6 7z"
                />
              </svg>
              Trash{trashCount > 0 ? ` ${trashCount}` : ""}
            </button>
            </>
          )}

          <span className="max-md:hidden ml-auto text-[10px] text-gray-400 tabular-nums tracking-wider">
            {sorted.length} items
          </span>
          {isNarrowed && (
            <span aria-live="polite" className="md:hidden absolute left-4 bottom-0 text-[10px] leading-3 text-gray-500 tabular-nums tracking-wider">
              {sorted.length.toLocaleString("en-US")} cases
            </span>
          )}
        </div>

        {/* 展開フィルターパネル */}
        {showFilters && (
          <div className="border-t border-gray-200 max-w-[1600px] mx-auto px-4 py-3 flex flex-wrap gap-x-8 gap-y-2">
            <FilterGroup label="Category" options={effectiveCategories} value={filters.category}
              onSelect={(v) => setFilters((p) => ({ ...p, category: p.category === v ? "" : v }))} />
            <FilterGroup label="Year" options={effectiveYears} value={filters.year}
              onSelect={(v) => setFilters((p) => ({ ...p, year: p.year === v ? "" : v }))} />
            <FilterGroup label="Region" options={effectiveRegions} value={filters.region}
              onSelect={(v) => setFilters((p) => ({ ...p, region: p.region === v ? "" : v }))} />
            {awardSources.length > 0 && (
              <FilterGroup label="Source" options={awardSources} value={filters.source} prefix="#"
                onSelect={(v) => setFilters((p) => ({ ...p, source: p.source === v ? "" : v }))} />
            )}
            {/* ハッシュタグ（Tech/Form/Theme の3軸。表示は #キーワードのみ、値はフルパス） */}
            {TAG_AXES.map((axis) => {
              const axisTags = effectiveTags.filter((t) => tagAxis(t) === axis);
              if (axisTags.length === 0) return null;
              return (
                <FilterGroup key={axis} label={axis} options={axisTags} value={filters.tag}
                  prefix="#" format={tagLabel} limit={16}
                  onSelect={(v) => setFilters((p) => ({ ...p, tag: p.tag === v ? "" : v }))} />
              );
            })}
            {activeFilterCount > 0 && (
              <button
                onClick={() => setFilters({ category: "", year: "", region: "", source: "", tag: "" })}
                className="text-[10px] tracking-widest uppercase text-gray-400 hover:text-gray-900 self-center"
              >
                Clear all
              </button>
            )}
          </div>
        )}
      </div>

      {showGrid && (
        <>
          {/* ── グリッド ── */}
          <div className="max-w-[1600px] mx-auto">
            <div ref={gridRef} className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-px bg-gray-300">
              {sorted.slice(0, visibleCount).map((c) => (
                <CaseCard
                  key={c.id}
                  c={c}
                  isFavorite={mounted && favorites.has(c.id)}
                  onToggleFavorite={isAdmin ? toggle : undefined}
                  awardContext={awardContext}
                  isTrashed={trashMounted && trashed.has(c.id)}
                  onToggleTrash={isAdmin ? toggleTrash : undefined}
                  trashMode={showTrashOnly}
                />
              ))}
            </div>
            {hasMore && <div ref={sentinelRef} aria-hidden="true" className="h-px" />}
          </div>

          {sorted.length === 0 && (
            <div className="text-center py-32 text-[10px] tracking-[0.3em] uppercase text-gray-400">
              {hasFetchError
                ? "Failed to load"
                : stillLoading
                ? "Loading…"
                : showTrashOnly
                  ? "Trash is empty"
                  : showFavoritesOnly
                    ? "No saved items yet"
                    : "No results found"}
            </div>
          )}
        </>
      )}
      {showGraph && (
        <div ref={graphWrapRef}>
          <Graph3DView
            items={sorted}
            adapter={caseGraphAdapter}
            renderPanel={(c, onClose) => <CasePanel c={c} onClose={onClose} />}
            onReady={handleGraphReady}
          />
        </div>
      )}
    </>
  );
}

function TabButton({
  label, count, active, radar = false, onClick,
}: {
  label: string; count?: number; active: boolean; radar?: boolean; onClick: () => void;
}) {
  return (
    <button
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={`relative shrink-0 py-2.5 text-[10px] tracking-[0.15em] uppercase font-bold transition-colors border-b-2 flex items-center gap-1.5 ${
        active
          ? "text-gray-900 border-gray-900"
          : "text-gray-400 border-transparent hover:text-gray-700"
      }`}
    >
      {radar && <span className="w-1 h-1 rounded-full bg-[#b08d2d]" aria-hidden="true" />}
      {label}
      {typeof count === "number" && (
        <span className="text-[9px] text-gray-400 tabular-nums font-normal">{count}</span>
      )}
    </button>
  );
}

function FilterGroup({
  label, options, value, onSelect, prefix = "", format, limit = 12,
}: {
  label: string; options: string[]; value: string; onSelect: (v: string) => void;
  prefix?: string; format?: (v: string) => string; limit?: number;
}) {
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <span className="text-[9px] tracking-[0.25em] uppercase text-gray-400 font-bold w-14 shrink-0">{label}</span>
      {options.slice(0, limit).map((opt) => (
        <button
          key={opt}
          onClick={() => onSelect(opt)}
          className={`text-[9px] tracking-wider uppercase px-2 py-0.5 border transition-colors ${
            value === opt
              ? "border-gray-900 text-gray-900 font-bold"
              : "border-gray-300 text-gray-400 hover:border-gray-600 hover:text-gray-700"
          }`}
        >
          {prefix}{format ? format(opt) : opt}
        </button>
      ))}
    </div>
  );
}
