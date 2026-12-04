// push 前の同期（fetch → 遅れていれば rebase origin/main → push）。
// 手動push等で origin/main が進むと素の `git push` は non-fast-forward で拒否され、コミットが滞留するため。
// rebase が衝突したら `rebase --abort` で元の状態に戻し、push せず失敗を返す（呼び出し側は既存の pushfail 通知経路へ）。
// 未commitの追跡ファイル変更があっても rebase できるよう --autostash を使う。
// push前に現在ブランチが main でない（detached HEAD含む）場合は HEAD を書き換えず失敗させる。
// git の実行は注入（run(args) -> {status, stdout}）。呼び出し側がgitロック取得済みであることが前提。

import { isMainBranch, parseCurrentBranch } from "./branch-guard.mjs";

/**
 * @param {(args: string[]) => {status: number|null, stdout?: string}} run
 * @param {(msg: string) => void} [log]
 * @returns {{status: number, step: "push"|"rebase"|"branch", message?: string}}
 */
export function syncAndPush(run, log = () => {}) {
  const br = run(["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = parseCurrentBranch(br.stdout);
  if (br.status !== 0 || !isMainBranch(branch)) {
    const message = `現在のブランチがmainではありません（${branch || "不明"}。detached HEADは"HEAD"）。HEADを変更せず中止しました`;
    log(`[git-sync] ${message}`);
    return { status: 1, step: "branch", message };
  }
  const fetch = run(["fetch", "origin", "main"]);
  if (fetch.status !== 0) {
    // fetchできないなら同期は諦め、通常のpush（失敗すれば既存の失敗経路）
    log("[git-sync] fetch失敗 → 同期せずpushを試みます");
  } else {
    const behind = run(["rev-list", "--count", "HEAD..origin/main"]);
    const n = Number.parseInt((behind.stdout ?? "").trim(), 10);
    if (behind.status === 0 && Number.isFinite(n) && n > 0) {
      log(`[git-sync] origin/mainが${n}コミット先行 → git rebase --autostash origin/main`);
      const pre = (run(["rev-parse", "HEAD"]).stdout ?? "").trim();
      const rb = run(["rebase", "--autostash", "origin/main"]);
      if (rb.status !== 0) {
        const ab = run(["rebase", "--abort"]);
        const post = (run(["rev-parse", "HEAD"]).stdout ?? "").trim();
        let message;
        if (ab.status !== 0) {
          message = `rebase origin/main に失敗し、rebase --abort も失敗（exit ${ab.status}）。リポジトリがrebase途中の可能性あり。手動で確認してください（rebase前HEAD=${pre}, 現在HEAD=${post}）`;
        } else if (!pre || post !== pre) {
          message = `rebase origin/main に失敗。rebase --abort は成功したがHEADがrebase前と一致しません（前=${pre || "不明"}, 現在=${post || "不明"}）。手動で確認してください`;
        } else {
          message = `rebase origin/main に失敗（衝突等）。rebase --abortで元に戻しました（HEAD=${pre}）。コミットはローカル残存・未push。手動で解消してください`;
        }
        log(`[git-sync] ${message}`);
        return { status: 1, step: "rebase", message };
      }
    }
  }
  const push = run(["push"]);
  return { status: push.status ?? 1, step: "push" };
}
