// rehost-thumbnails の state(done[id]) を最新の data/cases.json に id キーで適用する（再実行可・冪等）。
// 使い方: node scripts/apply-thumbnail-patch.mjs <state.json...> [--cases data/cases.json] [--dry]
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

/** cases を直接更新。thumbnail と（非空なら）videoId のみ。戻り値 {applied, missing}。 */
export function applyPatch(cases, done) {
  const byId = new Map(cases.map((c) => [c.id, c]));
  let applied = 0;
  const missing = [];
  for (const [id, d] of Object.entries(done)) {
    const c = byId.get(id);
    if (!c) { missing.push(id); continue; }
    let changed = false;
    if (d.thumbnail && c.thumbnail !== d.thumbnail) { c.thumbnail = d.thumbnail; changed = true; }
    if (d.videoId && c.videoId !== d.videoId) { c.videoId = d.videoId; changed = true; }
    if (changed) applied++;
  }
  return { applied, missing };
}

/** state の done を target へ統合。後勝ちだが、kind "titlecard" は非 titlecard の既存レコードを上書きしない(順序非依存)。 */
export function mergeDone(target, incoming) {
  for (const [id, d] of Object.entries(incoming)) {
    const cur = target[id];
    if (cur && cur.kind !== "titlecard" && d.kind === "titlecard") continue;
    target[id] = d;
  }
  return target;
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  let casesPath = path.join(root, "data/cases.json");
  let dry = false;
  const states = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--cases") casesPath = path.resolve(args[++i]);
    else if (args[i] === "--dry") dry = true;
    else states.push(args[i]);
  }
  if (!states.length) { console.error("usage: apply-thumbnail-patch.mjs <state.json...> [--cases file] [--dry]"); process.exit(2); }
  const done = {};
  for (const s of states) mergeDone(done, JSON.parse(await fs.readFile(s, "utf-8")).done || {});
  const cases = JSON.parse(await fs.readFile(casesPath, "utf-8")); // 実行時点の最新を読む
  const r = applyPatch(cases, done);
  if (!dry && r.applied) await fs.writeFile(casesPath, JSON.stringify(cases, null, 2));
  console.log(`applied=${r.applied} missing=${r.missing.length}${dry ? " (dry)" : ""}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e); process.exit(1); });
