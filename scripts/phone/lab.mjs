// Only for local, disposable synthetic tests. Do not add these routes to the static build.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dir } from "./build.mjs";

const prefix = "/seller-assistant/";
const page =
  '<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="./production-assets/v1/icon.svg"><title>試験専用</title><h1>架空データ専用</h1><p>このPCの空の試験環境にのみ作成します。</p><button>100商品・500枚を生成</button><p id="status"></p><a href="mobile/app/">商品管理へ</a><script type="module" src="seed.mjs"></script></html>';
const modules = {
  "seed.mjs": await readFile("scripts/phone/seed.mjs", "utf8"),
  "fixture.mjs": (await readFile("scripts/phone/fixture.mjs", "utf8")).replace(
    "../../phone/photos.mjs",
    "./production-assets/v1/photos.mjs",
  ),
};
const mime = {
  html: "text/html; charset=utf-8",
  js: "text/javascript",
  mjs: "text/javascript",
  css: "text/css",
  png: "image/png",
  svg: "image/svg+xml",
  webmanifest: "application/manifest+json",
};
const server = createServer(async (req, res) => {
  const local = "127.0.0.1:" + server.address().port;
  const url = new URL(req.url, "http://" + local);
  const path = url.pathname.slice(prefix.length);
  if (
    req.method !== "GET" ||
    req.headers.host !== local ||
    !url.pathname.startsWith(prefix) ||
    !/^[a-z0-9./-]*$/.test(path) ||
    path.includes("..")
  ) {
    res.writeHead(404).end();
    return;
  }
  const name = !path || path.endsWith("/") ? path + "index.html" : path;
  try {
    const content =
      name === "lab.html"
        ? page
        : Object.hasOwn(modules, name)
          ? modules[name]
          : await readFile(dir + "/" + name);
    res
      .writeHead(200, {
        "Content-Type": mime[name.split(".").at(-1)],
        "Cache-Control": "no-store",
        "Cross-Origin-Resource-Policy": "same-origin",
      })
      .end(content);
  } catch {
    res.writeHead(404).end();
  }
});
server.listen(0, "127.0.0.1", () =>
  console.log("http://127.0.0.1:" + server.address().port + prefix + "lab.html"),
);
