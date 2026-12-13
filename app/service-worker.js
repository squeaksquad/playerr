// Playerr's service worker. It keeps a copy of the app itself (the page, its
// scripts and styles, the decoder worker and audio worklet, icons) so that an
// album kept on this device opens without a connection. It does not touch
// share data, audio, comments or the admin pages: those go to the network as
// usual, and kept audio comes from the player's own saved copy (see
// engine-prototype/src/engine/audio-cache.ts).
//
// The build replaces SHELL with this deploy's file list and a version derived
// from their contents (vite.config.ts), so every deploy is a new worker that
// caches the new files and deletes the previous copy.

const SHELL = self.__PLAYERR_SHELL__;
const CACHE = `playerr-shell-${SHELL.version}`;
const FILES = new Set(SHELL.files);
// Pages that can open offline: the start page and share links. Admin pages always need the network.
const OFFLINE_PAGE = /^\/(s\/[A-Za-z0-9_-]{20,24}\/?)?$/;
// How long a page load waits on a connection that isn't getting through before the saved copy is used.
const NETWORK_WAIT_MS = 6000;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(SHELL.files.map((f) => new Request(f, { cache: "reload" })));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name.startsWith("playerr-shell-") && name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    if (OFFLINE_PAGE.test(url.pathname)) event.respondWith(page(request));
    return;
  }
  if (FILES.has(url.pathname)) event.respondWith(file(request, url.pathname));
});

/** A page from the network, so a new deploy shows up at once; the saved app when there's no connection. */
async function page(request) {
  const network = fetch(request);
  const saved = await caches.match("/", { cacheName: CACHE });
  if (!saved) return network;
  const waited = new Promise((resolve) => setTimeout(resolve, NETWORK_WAIT_MS, null));
  const res = await Promise.race([network.catch(() => null), waited]);
  return res ?? saved;
}

/** App files carry a content hash in their names (or are small and rarely change), so the saved copy is used first. */
async function file(request, path) {
  return (await caches.match(path, { cacheName: CACHE })) ?? fetch(request);
}
