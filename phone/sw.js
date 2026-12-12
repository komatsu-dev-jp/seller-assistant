const base = "/seller-assistant/";
const key = "seller-assistant-prod-shell-v1";
const paths = [
  base,
  base + "index.html",
  base + "mobile/app/",
  base + "mobile/app/index.html",
  ...[
    "style.css",
    "app.mjs",
    "model.mjs",
    "store.mjs",
    "parser.mjs",
    "archive.mjs",
    "photos.mjs",
    "manifest.webmanifest",
    "icon.svg",
    "icon.png",
  ].map((n) => base + "production-assets/v1/" + n),
];
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(key)
      .then((cache) => cache.addAll(paths.map((p) => new Request(p, { cache: "reload" })))),
  );
});
// Never force a takeover of an editor. Wait for the previous clients to close.
self.addEventListener("message", (e) => {
  if (e.data === "version") e.ports[0]?.postMessage("prod-v1");
});
self.addEventListener("fetch", (event) => {
  const u = new URL(event.request.url);
  if (
    event.request.method !== "GET" ||
    u.origin !== self.location.origin ||
    !paths.includes(u.pathname)
  )
    return;
  event.respondWith(
    caches.open(key).then(async (cache) => (await cache.match(u.pathname)) ?? fetch(u.pathname)),
  );
});
