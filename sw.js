const CACHE_NAME = "tuninghaning-v3";
const ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./manifest.json",
  "./icon.svg",
  "./icon-192.png",
  "./icon-512.png",
  "./audio/s6_low.mp3",
  "./audio/s6_high.mp3",
  "./audio/s5_low.mp3",
  "./audio/s5_high.mp3",
  "./audio/s4_low.mp3",
  "./audio/s4_high.mp3",
  "./audio/s3_low.mp3",
  "./audio/s3_high.mp3",
  "./audio/s2_low.mp3",
  "./audio/s2_high.mp3",
  "./audio/s1_low.mp3",
  "./audio/s1_high.mp3",
  "./audio/in_tune.mp3"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  const isMedia = url.pathname.includes("/audio/") || /\.(mp3|png|svg)$/i.test(url.pathname);

  if (isMedia) {
    // Cache-first for static audio clips & icons
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((response) => {
          if (response && response.status === 200 && response.type === "basic") {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return response;
        });
      })
    );
    return;
  }

  // Network-first for HTML/CSS/JS so updates apply immediately while keeping offline fallback
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.status === 200 && response.type === "basic") {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
