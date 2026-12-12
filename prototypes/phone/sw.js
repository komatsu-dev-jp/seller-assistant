const key = "phone-trial-1210-v1";
const assets = [
  "./",
  "./index.html",
  "./style.css",
  "./app.mjs",
  "./photos.mjs",
  "./store.mjs",
  "./archive.mjs",
  "./icon.svg",
  "./icon.png",
  "./manifest.webmanifest",
];
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(key)
      .then((cache) => cache.addAll(assets.map((path) => new Request(path, { cache: "reload" })))),
  );
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      await self.clients.claim();
      for (const name of await caches.keys()) {
        if (name.startsWith("phone-trial-1210-") && name !== key) await caches.delete(name);
      }
    })(),
  );
});
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (!assets.some((path) => new URL(path, self.location.href).pathname === url.pathname)) return;
  event.respondWith(
    caches
      .open(key)
      .then(
        async (cache) =>
          (await cache.match(event.request, { ignoreSearch: true })) ?? fetch(event.request),
      ),
  );
});
