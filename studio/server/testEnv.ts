/**
 * テスト用の隔離設定（`npm test` が --import で先読みする。各テストファイルの先頭でも import する）。
 *
 * 背景: テストが本番 Studio / 日次ジョブと同じ状態を共有していた。
 *  - studio/workdir/jobs … 本番のジョブJSONと同居。テストファイルは別プロセスで並列実行されるため、
 *    jobQueue.test.ts の recoverQueueOnStartup が status=running の他ジョブ（index.test.ts の
 *    SSE用fixtureや本番の実ジョブ）を error に落とし、SSEテストが 305 秒ハング、recover 系テストも
 *    他プロセスのfixtureで誤判定していた。
 *  - os.tmpdir() のデイリー共有ロック … テストが mkdir/rmSync で実ロックを占有・削除していた。
 * 各テストプロセスに専用の一時ディレクトリを割り当てて両者を分離する。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

if (!process.env.STUDIO_WORKDIR) {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-test-"));
  process.env.STUDIO_WORKDIR = path.join(dir, "workdir");
  process.env.STUDIO_LOCK_PATH = path.join(dir, "daily.lock");
  process.on("exit", () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 後始末失敗は無視（OSのtmp掃除に任せる） */
    }
  });
}
