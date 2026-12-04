// 本番サイトは合言葉ゲートで閉じている（src/proxy.ts）。外形監視・検証スクリプトは
// Authorization: Bearer <FAVORITES_SYNC_TOKEN> を付けて通す。トークンは本番サイト宛のURLにだけ付ける。
import fs from "fs";
import os from "os";
import path from "path";

const SITE_HOST = "research-man.vercel.app";
let cached;

export function siteToken() {
  if (cached !== undefined) return cached;
  let t = process.env.FAVORITES_SYNC_TOKEN || "";
  if (!t) {
    try {
      t = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".researchman-favsync.json"), "utf8")).token || "";
    } catch {
      t = "";
    }
  }
  cached = t;
  return cached;
}

export function siteAuthHeaders(url) {
  try {
    if (new URL(url).hostname !== SITE_HOST) return {};
  } catch {
    return {};
  }
  const t = siteToken();
  return t ? { Authorization: `Bearer ${t}` } : {};
}
