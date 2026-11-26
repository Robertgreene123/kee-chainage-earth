const APP_CACHE = "kee-earth-app-v5";
const TILE_CACHE = "kee-earth-tiles-v1";

const PRECACHE_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./vendor/leaflet.css",
  "./vendor/leaflet.js",
  "./alignment-data.js",
  "./landmarks.js",
  "./geo-engine.js",
  "./tile-cacher.js",
  "./earth-app.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(APP_CACHE).then((cache) => cache.addAll(PRECACHE_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== APP_CACHE && key !== TILE_CACHE)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

function isMapTileRequest(url) {
  return (
    url.hostname.includes("arcgisonline.com") ||
    url.hostname.includes("openstreetmap.org")
  );
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const reqUrl = new URL(event.request.url);

  // Cache-first for satellite & street map tiles (auto-caches viewed tiles too!)
  if (isMapTileRequest(reqUrl)) {
    event.respondWith(
      caches.open(TILE_CACHE).then((cache) =>
        cache.match(event.request).then((cached) => {
          if (cached) return cached;
          return fetch(event.request)
            .then((resp) => {
              if (resp && (resp.ok || resp.type === "opaque")) {
                cache.put(event.request, resp.clone());
              }
              return resp;
            })
            .catch(() => new Response("", { status: 504, statusText: "Offline tile not cached" }));
        })
      )
    );
    return;
  }

  // Cache-first for all local app shell assets
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(event.request)
        .then((resp) => {
          if (resp && resp.status === 200 && resp.type === "basic") {
            const copy = resp.clone();
            caches.open(APP_CACHE).then((cache) => cache.put(event.request, copy));
          }
          return resp;
        })
        .catch(() => caches.match("./index.html"));
    })
  );
});
