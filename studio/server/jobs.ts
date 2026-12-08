/**
 * ジョブストア。
 *
 * research タブは Case Study(P1)/Technology(P2)/両方(P2) が、idea タブは P3 が
 * それぞれ実パイプライン化済み。POST /api/jobs は status="running" のジョブを即座に返し、
 * 実処理（収集/生成〜反映。Claude Agent SDK）はバックグラウンドで進行して
 * studio/workdir/jobs/<id>.json を随時更新する（DESIGN.md §10・非同期ジョブ+ポーリングの
 * アーキテクチャ）。
 */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeJsonAtomic } from "../../scripts/lib/ideas-io.mjs";
import { runAddCasePipeline } from "./pipeline/addCase.js";
import { validateAddCaseRequest } from "./pipeline/addCasePure.js";
import { isPriorityRunningJob, validateAwardRequest } from "./pipeline/awardPure.js";
import { runAwardResearchPipeline } from "./pipeline/awardResearch.js";
import { runCaseResearchPipeline } from "./pipeline/caseResearch.js";
import { runCombinedResearchPipeline } from "./pipeline/combinedResearch.js";
import { runIdeaResearchPipeline } from "./pipeline/ideaResearch.js";
import { isJobCancelled, requestCancel, runInJobContext } from "./jobCancel.js";
import { enqueueJob, removeFromQueue } from "./pipeline/jobQueue.js";
import { isLockHeld } from "./pipeline/lock.js";
import { runTechResearchPipeline } from "./pipeline/techResearch.js";
import { validateResearchRequest } from "./pipeline/pure.js";
import { validateIdeaRequest } from "./pipeline/ideaPure.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// テストは STUDIO_WORKDIR（server/testEnv.ts）で一時ディレクトリへ隔離する（本番のworkdirと共有しない）。
export const JOBS_DIR = path.join(process.env.STUDIO_WORKDIR ?? path.join(__dirname, "..", "workdir"), "jobs");

// job id は createJob 内の randomUUID() 由来。getJob に渡された id はこの
// 形式でなければファイルパスに使わずnullを返す（パス・トラバーサル対策）。
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type Tab = "research" | "idea" | "add-case" | "awards";

export interface CaseChip {
  label: string;
  jp: boolean;
}

export interface IdeaRefChip {
  type: "case" | "tech";
  label: string;
}

export interface ResultCard {
  kind: "case" | "tech" | "idea";
  id: string;
  url: string;
  title?: string;
  meta?: string;
  chip?: CaseChip;
  angle?: string;
  seed?: string;
  refs?: IdeaRefChip[];
}

// "paused" はアワードリサーチジョブ専用（低優先実行中の一時停止。pausedReason参照）。
// "queued" はデイリーgitロック（researchman-git.lock）が埋まっている間、research/idea/
// add-caseジョブが順番待ちする状態（pipeline/jobQueue.ts参照）。awardsは対象外（元々
// lockを保持しないため）。
// "cancelled" はLINEの「停止」でユーザーが中断したジョブ（cancelActiveJobs参照。終端状態）。
export type JobStatus = "running" | "done" | "error" | "paused" | "queued" | "cancelled";

/** status="cancelled" のジョブに書く、error相当の理由文。 */
export const CANCELLED_JOB_ERROR = "LINEから停止しました";

/**
 * status="paused" の理由（awardResearch.ts参照）。
 * - "priority-job": research/add-caseジョブの実行中のため低優先で一時停止（自動再開）
 * - "restart": サーバ再起動でプロセスが死に孤児化したrunningジョブを復帰させた（自動再開）
 * - "budget": ジョブ単位のコスト予算上限に達した（LINEで「再開」と送るまで待機）
 */
export type PausedReason = "priority-job" | "restart" | "budget";

export interface Job {
  id: string;
  tab: Tab;
  request: Record<string, unknown>;
  status: JobStatus;
  /** 現在のフェーズ（日本語・短文）。running中のみ意味を持つ。 */
  progress?: string;
  /** status="error" の理由（日本語・平易な文）。 */
  error?: string;
  /** status="done" だが反映確認が時間切れ等、注意喚起したい場合の補足。 */
  warning?: string;
  /** status="error" の理由がコスト予算超過（BudgetExceededError）だった場合にtrue。
   * combinedResearch.ts が「Caseフェーズが予算超過で停止したらTechへ進まない」の判定に使う
   * （独立レビュー指摘#2）。 */
  budgetExceeded?: boolean;
  /** tab="add-case" のみ使用: サーバ再起動で中断されたジョブを起動時復元(jobQueue.ts::recoverQueueOnStartup)が
   * queuedへ戻して自動再実行した回数。1以上なら2回目の中断は従来どおりerrorにする。 */
  restartResumes?: number;
  /** tab="add-case" のみ使用: 実行中のロールバック対象（addCase.tsのtrackedTouched/newUntrackedの写し。
   * ファイル書き込み前に保存し、commit成功時・通常ロールバック後にクリア）。プロセス死で残っていたら
   * recoverQueueOnStartupがrollbackTouchedFilesで戻す。 */
  pendingRollback?: { tracked: string[]; untracked: string[] };
  /** status="paused" の理由（tab="awards"のみ使用）。 */
  pausedReason?: PausedReason;
  /** 「両方」でCase等、既にcommit/push済みのフェーズ名（停止時の案内用）。 */
  publishedPhases?: string[];
  /** ジョブ全体の進捗%（0〜100。tab="awards"のみ使用。awardPure.ts::computePhaseProgress参照）。 */
  progressPercent?: number;
  /** tab="awards"の再開可能性の唯一の情報源（awardPure.ts::AwardCheckpoint。自己完結）。 */
  checkpoint?: unknown;
  resultCards: ResultCard[];
  commit: string | null;
  deployedUrl: string | null;
  cost: number | null;
  /** フェーズ名→所要ミリ秒（P4 #6: 将来のeta.ts実測calibration用。UI表示には未使用）。 */
  phaseDurationsMs?: Record<string, number>;
  /** tab="add-case" かつ dryRun:true の場合のみ設定。cases.json書き込み・commit前の
   * 生成エントリと検証結果（addCase.ts参照。テスト・E2E検証用）。 */
  addCasePreview?: {
    entry: Record<string, unknown>;
    verification: Record<string, unknown>;
  };
  /** tab="awards" かつ dryRun:true の場合のみ設定。P1+P2(最大1部門)までの実行結果
   * （公式ソースURL・収集winners。書き込み・git・LINEは行わない。awardResearch.ts参照）。 */
  awardPreview?: {
    officialSourceUrl: string;
    winners: Array<Record<string, unknown>>;
  };
  /** tab="idea" かつ dryRun:true の場合のみ設定。機械検証・咀嚼・採点/改稿まで完了した
   * 生成結果一式（ideas.json書き込み・commit前。ideaResearch.ts参照。E2E検証用）。
   * entries には scores/rationale/refs を含む最終確定エントリ、chewedAngles には咀嚼の
   * 部分アイデア、critique には採点・改稿の記録（初回採点・改稿/破棄id）を入れる。 */
  ideaPreview?: {
    entries: Array<Record<string, unknown>>;
    chewedAngles: Array<Record<string, unknown>>;
    critique: Record<string, unknown>;
  };
  at: string;
}

/** POST /api/jobs のリクエストが不正なときに投げる（index.ts側で400に変換する）。 */
export class ValidationError extends Error {}

async function ensureJobsDir(): Promise<void> {
  await mkdir(JOBS_DIR, { recursive: true });
}

/**
 * 件数入力（フォーム値。文字列/数値どちらの可能性もある）を [min, max] に
 * クランプする。数値化できなければ fallback を返す。
 */
export function clampCount(
  raw: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export async function writeJobFile(job: Job): Promise<void> {
  await ensureJobsDir();
  // ジョブJSONはawardsのcheckpoint保管先で高頻度に全量書き換えられる。writeJsonAtomic
  // （temp書き込み→rename。scripts/lib/ideas-io.mjs参照。ideaResearch.ts:580と同じヘルパー）
  // で書き込み中クラッシュによる途中切断（以後JSON.parse全滅）を防ぐ（件1・データ整合）。
  await writeJsonAtomic(path.join(JOBS_DIR, `${job.id}.json`), job);
}

// ── SSE進捗のpub/sub（P4 #2） ────────────────────────────────────────
// GET /api/jobs/:id/stream（index.ts）は updateJob() による書き込みをイベントとして
// 購読する。ファイル監視(fs.watch)ではなく、書き込みを行う唯一の入口であるupdateJob()
// 自身がemitする方式にすることで、取りこぼし・重複発火の心配が無いシンプルな実装にする
// （同一プロセス内のジョブ実行とHTTPサーバが同じNodeプロセスで動くため成立する設計。
// jobs.ts::createJob参照）。リスナー数はジョブ同時参照数に依存し得るため上限を外す。
const jobEvents = new EventEmitter();
jobEvents.setMaxListeners(0);

function jobEventName(id: string): string {
  return `job:${id}`;
}

/**
 * 指定ジョブが updateJob() で更新されるたびに listener を呼ぶ。戻り値の関数を呼ぶと購読解除する。
 */
export function subscribeJob(id: string, listener: (job: Job) => void): () => void {
  const eventName = jobEventName(id);
  jobEvents.on(eventName, listener);
  return () => jobEvents.off(eventName, listener);
}

/**
 * 実行中ジョブの一部フィールドを更新する（パイプラインがフェーズ毎に呼ぶ）。
 * ジョブが見つからない場合は何もしない（既に削除された等の異常系を静かに無視）。
 */
export async function updateJob(
  id: string,
  patch: Partial<Job>,
): Promise<Job | null> {
  // 同一ジョブへの更新を直列化する（read-modify-writeの競合で、cancelledが
  // パイプライン側の古い読み取りに基づく書き込みで巻き戻されるのを防ぐ）。
  const prev = updateChains.get(id) ?? Promise.resolve();
  const run = prev.then(() => applyUpdate(id, patch));
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  updateChains.set(id, settled);
  void settled.then(() => {
    if (updateChains.get(id) === settled) updateChains.delete(id);
  });
  return run;
}

const updateChains = new Map<string, Promise<void>>();

async function applyUpdate(id: string, patch: Partial<Job>): Promise<Job | null> {
  const current = await getJob(id);
  if (!current) return null;
  let effective = patch;
  // 既に done/error で終端したジョブを cancelled に巻き戻さない（古いスナップショットに基づく停止との競合）。
  const isFinished = current.status === "done" || current.status === "error";
  if (isFinished && patch.status === "cancelled") {
    const { status: _s, error: _e, progress: _p, pausedReason: _r, ...rest } = patch;
    void _s; void _e; void _p; void _r;
    effective = rest;
  } else
  // 停止(cancelled)済みジョブは終端状態。パイプライン側の後続更新（errorでの上書き・
  // runningへの復帰・進捗表示）でcancelledを巻き戻さない。コスト等の記録系は通す。
  if ((current.status === "cancelled" || (isJobCancelled(id) && !isFinished)) && patch.status !== "cancelled") {
    effective = {
      ...patch,
      status: "cancelled",
      progress: undefined,
      pausedReason: undefined,
      error: current.error ?? CANCELLED_JOB_ERROR,
    };
  }
  const updated: Job = { ...current, ...effective };
  await writeJobFile(updated);
  jobEvents.emit(jobEventName(id), updated);
  return updated;
}

export interface PreparedPipelineRun {
  initialProgress: string;
  execute: (jobId: string) => Promise<void>;
}

/**
 * research/add-case/idea の3タブぶんの「バリデーション→実行すべきパイプライン関数の解決」を
 * 一箇所にまとめたもの。createJob()の直接実行パス（gitロックが空いている場合）と、
 * pipeline/jobQueue.ts のキュー投入後のディスパッチパス（ワーカーがlock空きを検知した後）の
 * 両方から呼ぶ（重複回避）。バリデーション失敗はValidationErrorをthrowする（既存のエラー
 * メッセージ・挙動を完全に維持する）。
 */
export function preparePipelineRun(
  tab: "research" | "idea" | "add-case",
  request: Record<string, unknown>,
): PreparedPipelineRun {
  if (tab === "research") {
    const validated = validateResearchRequest(request);
    if (!validated.ok) {
      throw new ValidationError(validated.error);
    }
    // ETAが誤らないよう種別ごとに文言を変える（eta.ts参照。「収集」始まりはCase Study、
    // 「技術収集」始まりはTechnologyのフェーズ目安に対応づく）。
    const initialProgress = validated.value.kind === "Technology" ? "技術収集を開始しています…" : "収集を開始しています…";
    // 種別ごとにパイプラインを分岐する（DESIGN.md §10 P2: Technology/両方を追加。
    // 両方はcombinedResearch.tsがCase→Techを直列実行する）。
    const pipeline =
      validated.value.kind === "Case Study"
        ? runCaseResearchPipeline
        : validated.value.kind === "Technology"
          ? runTechResearchPipeline
          : runCombinedResearchPipeline;
    return {
      initialProgress,
      execute: (jobId: string) => runInJobContext(jobId, () => pipeline(jobId, validated.value)).then(() => undefined),
    };
  }

  if (tab === "add-case") {
    const validatedAddCase = validateAddCaseRequest(request);
    if (!validatedAddCase.ok) {
      throw new ValidationError(validatedAddCase.error);
    }
    return {
      initialProgress: "URL取得・事例情報抽出中",
      execute: (jobId: string) => runInJobContext(jobId, () => runAddCasePipeline(jobId, validatedAddCase.value)).then(() => undefined),
    };
  }

  // idea: テーマ駆動アイディエーション実パイプライン（DESIGN.md §10 P3）
  const validatedIdea = validateIdeaRequest(request);
  if (!validatedIdea.ok) {
    throw new ValidationError(validatedIdea.error);
  }
  return {
    initialProgress: "切り口を選定しています…",
    execute: (jobId: string) => runInJobContext(jobId, () => runIdeaResearchPipeline(jobId, validatedIdea.value)).then(() => undefined),
  };
}

export async function createJob(
  tab: Tab,
  request: Record<string, unknown>,
): Promise<Job> {
  await ensureJobsDir();

  if (tab === "research" || tab === "add-case" || tab === "idea") {
    const prepared = preparePipelineRun(tab, request); // throws ValidationError（従来通り）
    const id = randomUUID();
    const baseJob: Job = {
      id,
      tab,
      request,
      status: "running",
      progress: prepared.initialProgress,
      resultCards: [],
      commit: null,
      deployedUrl: null,
      cost: null,
      at: new Date().toISOString(),
    };

    // デイリーgitロックが埋まっている間は実行せずキューに積む（pipeline/jobQueue.tsの
    // 常駐ワーカーが15秒間隔でlockの空きを見て順にディスパッチする）。isLockHeldは
    // 読み取り専用peekのため、ここから実際のtryAcquireLockまでの間に極小のレース窓は
    // 残るが、その場合はパイプライン側が通常どおり「デイリージョブ実行中です」で
    // error終了するだけで安全（DESIGN.md参照。ワーカーがlockを事前取得して渡すことは
    // 絶対にしない設計方針）。
    if (isLockHeld()) {
      const queuedJob: Job = { ...baseJob, status: "queued", progress: "順番待ちです（先行ジョブの完了待ち）" };
      await writeJobFile(queuedJob);
      enqueueJob(queuedJob.id);
      return queuedJob;
    }

    await writeJobFile(baseJob);
    // バックグラウンド実行（POSTのレスポンスは待たない）。パイプライン内部で
    // 例外を捕捉してstatus="error"を書くのが基本だが、想定外の同期例外にも
    // 備えて二重に捕捉する。
    void prepared.execute(id).catch(async (err) => {
      console.error(`[studio] ${tab} pipeline failed unexpectedly`, err);
      await updateJob(id, {
        status: "error",
        progress: undefined,
        error: err instanceof Error ? err.message : String(err),
      }).catch(() => {});
    });
    return baseJob;
  }

  // awards: アワードリサーチジョブ（LINE入口・低優先・一時停止/再開。docs/AWARD_RESEARCH_SOP.md）。
  // research/add-caseに対して常に低優先（P1〜P4の間はgitロックを一切保持せず、部門/事例単位の
  // 境界でresearch/add-caseのrunningジョブを検知したら一時停止する。listRunningPriorityJobs参照）。
  if (tab === "awards") {
    const validatedAward = validateAwardRequest(request);
    if (!validatedAward.ok) {
      throw new ValidationError(validatedAward.error);
    }
    const job: Job = {
      id: randomUUID(),
      tab,
      request,
      status: "running",
      progress: "公式ソース確定中",
      progressPercent: 0,
      resultCards: [],
      commit: null,
      deployedUrl: null,
      cost: null,
      at: new Date().toISOString(),
    };
    await writeJobFile(job);
    void runAwardResearchPipeline(job.id, validatedAward.value).catch(async (err) => {
      console.error("[studio] award research pipeline failed unexpectedly", err);
      await updateJob(job.id, {
        status: "error",
        progress: undefined,
        error: err instanceof Error ? err.message : String(err),
      }).catch(() => {});
    });
    return job;
  }

  // tab は Tab型で網羅済み（research/idea/add-case/awards）のため、ここには到達しない。
  throw new ValidationError(`unsupported tab: ${tab}`);
}

export async function listJobs(): Promise<Job[]> {
  await ensureJobsDir();
  const files = (await readdir(JOBS_DIR)).filter((f) => f.endsWith(".json"));
  const jobs = await Promise.all(
    files.map(async (f) => {
      try {
        return JSON.parse(
          await readFile(path.join(JOBS_DIR, f), "utf-8"),
        ) as Job;
      } catch (err) {
        // 壊れたJSONが1件あっても一覧取得全体を失敗させない。該当ファイル
        // はスキップして残りを返す。
        console.warn(`[studio] skipping unreadable job file: ${f}`, err);
        return null;
      }
    }),
  );
  return jobs
    .filter((j): j is Job => j !== null)
    .sort((a, b) => (a.at < b.at ? 1 : -1));
}

export async function getJob(id: string): Promise<Job | null> {
  if (!UUID_RE.test(id)) return null;
  try {
    const raw = await readFile(path.join(JOBS_DIR, `${id}.json`), "utf-8");
    return JSON.parse(raw) as Job;
  } catch {
    return null;
  }
}

/**
 * 「低優先実行」の判定に使う: workdir/jobs を走査し、excludeId以外で status="running" かつ
 * tab が "research"|"add-case" のジョブを返す（awardResearch.ts::waitWhilePriorityJobsRunning
 * がP2の部門単位・P4の事例単位の境界ごとに呼ぶ）。判定自体の純粋ロジックは
 * pipeline/awardPure.ts::isPriorityRunningJob に切り出してあり、ここではlistJobs()の
 * I/O結果をそのフィルタに通すだけの薄いラッパー。
 */
export async function listRunningPriorityJobs(excludeId: string): Promise<Job[]> {
  const jobs = await listJobs();
  return jobs.filter((j) => isPriorityRunningJob(j, excludeId));
}

/**
 * 進捗照会（LINE「進捗」「状況」。line/webhook.ts参照）向け: status="running"/"paused"/"queued"の
 * 全ジョブを返す（tab不問。listJobs()は既にat降順ソート済みのため、そのまま新しい順で返る）。
 */
export async function listActiveJobs(): Promise<Job[]> {
  const jobs = await listJobs();
  return jobs.filter((j) => j.status === "running" || j.status === "paused" || j.status === "queued");
}

/**
 * 進捗照会向け: 実行中/一時停止中のジョブが無いときに案内する「直近の完了ジョブ」1件
 * （status="done"/"error"/"cancelled"のうち最新）。無ければnull。
 */
export async function findLatestFinishedJob(): Promise<Job | null> {
  const jobs = await listJobs();
  const found = jobs.find((j) => j.status === "done" || j.status === "error" || j.status === "cancelled");
  return found ?? null;
}

export interface ResumableAwardsJob {
  id: string;
}

/**
 * LINEの「再開」キーワード（要件A.3・D.3）向け: 予算超過(pausedReason="budget")で
 * 一時停止中のAWARDSジョブのうち最新の1件を返す（無ければnull）。listJobs()は既に
 * at（作成時刻）降順でソート済みのため、最初に見つかったものが最新。
 */
export async function findResumableAwardsJob(): Promise<ResumableAwardsJob | null> {
  const jobs = await listJobs();
  const found = jobs.find((j) => j.tab === "awards" && j.status === "paused" && j.pausedReason === "budget");
  return found ? { id: found.id } : null;
}

export interface CancelledJobReport {
  job: Job;
  /** "cancelled": 中断した / "too-late": commit/push着手済みのため止められなかった（そのまま完了させる）。 */
  outcome: "cancelled" | "too-late";
}

/**
 * LINE「停止」: status が running / queued / paused の全ジョブを中断する（Studioのジョブは
 * ユーザー起動のみ。デイリージョブは別プロセス=run-job.mjsなので対象外）。
 * - 稼働中ジョブ: jobCancel.requestCancel でSDK呼び出しをabortし、以後のクエリをfail-fastにする
 *   （commit/push着手済みなら"too-late"でそのまま完了させる）
 * - queued: jobQueueから外し、dispatchされないようにする
 * - 生きたコントローラが無いジョブ（再起動前の孤児・予算超過で停止中のawards等）: ファイルを
 *   cancelledにするだけ（「再開」「起動時復帰」の対象から外れる）
 */
export async function cancelActiveJobs(opts: { onlyJobIds?: ReadonlySet<string> } = {}): Promise<CancelledJobReport[]> {
  // onlyJobIds はテスト用（共有のworkdir/jobsにある他テストのジョブを巻き込まないため）。
  const targets = (await listJobs()).filter(
    (j) =>
      (j.status === "running" || j.status === "queued" || j.status === "paused") &&
      (!opts.onlyJobIds || opts.onlyJobIds.has(j.id)),
  );
  const reports: CancelledJobReport[] = [];
  for (const snapshot of targets) {
    // 一覧取得後に done/error へ終端している可能性があるため、直前に読み直す。
    const job = await getJob(snapshot.id);
    if (!job || !(job.status === "running" || job.status === "queued" || job.status === "paused")) continue;
    const outcome = requestCancel(job.id);
    if (outcome === "too-late") {
      reports.push({ job, outcome });
      continue;
    }
    removeFromQueue(job.id);
    await updateJob(job.id, {
      status: "cancelled",
      progress: undefined,
      pausedReason: undefined,
      error: CANCELLED_JOB_ERROR,
    });
    reports.push({ job, outcome });
  }
  return reports;
}
