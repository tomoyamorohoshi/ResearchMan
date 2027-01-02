// client component ("use client") から値 import をたどって data/cases.json（約11MB）に届かないことを確かめる。
// 届くと全事例データがブラウザに配る JS に入る。事例データを使う関数は server 側のファイルに置くこと。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const root = path.join(__dirname, "..", "..");
const srcDir = path.join(root, "src");
const casesJson = path.join(root, "data", "cases.json");

// 型だけの import はトランスパイルで消えるので、出力に残る import がバンドルに入る依存
function valueImports(file: string): string[] {
  const js = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve },
  }).outputText;
  return ts.preProcessFile(js, true, true).importedFiles.map((f) => f.fileName);
}

// ソース内の相対パスと "@/" だけを解決する（パッケージは対象外）
function resolveImport(from: string, spec: string): string | undefined {
  let base: string;
  if (spec.startsWith("@/")) base = path.join(srcDir, spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(from), spec);
  else return undefined;
  const candidates = ["", ".ts", ".tsx", ".mjs", ".js", "/index.ts", "/index.tsx"].map((ext) => path.normalize(base + ext));
  return candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
}

test("client component から値 import で data/cases.json に届かない", () => {
  const sources = (fs.readdirSync(srcDir, { recursive: true }) as string[])
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
    .map((f) => path.join(srcDir, f));
  const entries = sources.filter((f) => /^(?:\s|\/\/.*\n|\/\*[\s\S]*?\*\/)*["']use client["']/.test(fs.readFileSync(f, "utf8")));
  assert.ok(entries.length > 0, "client component が見つからない");

  // cameFrom: 到達したファイル → どのファイルから来たか（経路の表示用）
  const cameFrom = new Map<string, string | undefined>(entries.map((f) => [f, undefined]));
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (file.endsWith(".json")) continue;
    for (const spec of valueImports(file)) {
      const next = resolveImport(file, spec);
      if (!next || cameFrom.has(next)) continue;
      cameFrom.set(next, file);
      queue.push(next);
    }
  }

  const chain: string[] = [];
  for (let f = cameFrom.has(casesJson) ? casesJson : undefined; f; f = cameFrom.get(f)) {
    chain.unshift(path.relative(root, f));
  }
  assert.deepEqual(chain, [], `cases.json がブラウザ向け JS に入る経路: ${chain.join(" -> ")}`);
});
