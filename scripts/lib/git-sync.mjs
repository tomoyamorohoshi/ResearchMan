// push 前の同期（fetch → 遅れていれば rebase origin/main → push）。
// 手動push等で origin/main が進むと素の `git push` は non-fast-forward で拒否され、コミットが滞留するため。
// rebase が衝突したら `rebase --abort` で元の状態に戻し、push せず失敗を返す（呼び出し側は既存の pushfail 通知経路へ）。
// git の実行は注入（run(args) -> {status, stdout}）。呼び出し側がgitロック取得済みであることが前提。

/**
 * @param {(args: string[]) => {status: number|null, stdout?: string}} run
 * @param {(msg: string) => void} [log]
 * @returns {{status: number, step: "push"|"rebase", message?: string}}
 */
export function syncAndPush(run, log = () => {}) {
  const fetch = run(["fetch", "origin", "main"]);
  if (fetch.status !== 0) {
    // fetchできないなら同期は諦め、通常のpush（失敗すれば既存の失敗経路）
    log("[git-sync] fetch失敗 → 同期せずpushを試みます");
  } else {
    const behind = run(["rev-list", "--count", "HEAD..origin/main"]);
    const n = Number.parseInt((behind.stdout ?? "").trim(), 10);
    if (behind.status === 0 && Number.isFinite(n) && n > 0) {
      log(`[git-sync] origin/mainが${n}コミット先行 → git rebase origin/main`);
      const rb = run(["rebase", "origin/main"]);
      if (rb.status !== 0) {
        run(["rebase", "--abort"]);
        const message = `rebase origin/main に失敗（衝突/未commit変更）。rebase --abortで元に戻しました。コミットはローカル残存・未push。手動で解消してください`;
        log(`[git-sync] ${message}`);
        return { status: 1, step: "rebase", message };
      }
    }
  }
  const push = run(["push"]);
  return { status: push.status ?? 1, step: "push" };
}
