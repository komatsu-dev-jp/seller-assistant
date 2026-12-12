// Local build only. No deploy step. Each run has an empty, isolated output directory.
import { mkdir, copyFile, readFile, writeFile, mkdtemp } from "node:fs/promises";
import ts from "typescript";
const src = "phone/";
await mkdir("output", { recursive: true });
export const dir = await mkdtemp("output/phone-");
const dest = dir + "/production-assets/v1/";
await mkdir(dest, { recursive: true });
await mkdir(dir + "/mobile/app", { recursive: true });
for (const file of [
  "app.mjs",
  "store.mjs",
  "model.mjs",
  "archive.mjs",
  "photos.mjs",
  "icon.svg",
  "icon.png",
  "manifest.webmanifest",
  "style.css",
]) {
  await copyFile(src + file, dest + file);
}
const code = await readFile("packages/domain/src/mercari-listing-import.ts", "utf8");
await writeFile(
  dest + "parser.mjs",
  ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText,
);
for (const name of ["index.html", "sw.js"]) await copyFile(src + name, dir + "/" + name);
await copyFile(src + "index.html", dir + "/mobile/app/index.html");
const guide =
  '<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/seller-assistant/production-assets/v1/icon.svg"><title>Seller Assistant</title><h1>確認版は終了しました</h1><p>入力中の画面を保存して閉じ、通信できる状態で商品管理を開き直してください。サイトデータは削除しないでください。</p><a href="/seller-assistant/mobile/app/">商品管理を開く</a></html>';
for (const name of ["404.html", "refresh.html"]) await writeFile(dir + "/" + name, guide);
console.log(dir);
