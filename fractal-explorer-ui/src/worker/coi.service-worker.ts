// Static hosts cannot send COOP/COEP headers, which `SharedArrayBuffer` (wasm threads) requires; this worker adds them.
// It must stay import-free so the build emits a classic-script-compatible file.
import { type ServiceWorkerFetchEvent, type ServiceWorkerScope } from "../api.ts";

const scope = globalThis as unknown as ServiceWorkerScope;

scope.addEventListener("install", () => {
  void scope.skipWaiting();
});

scope.addEventListener("activate", () => {
  void scope.clients.claim();
});

scope.addEventListener("fetch", (event: ServiceWorkerFetchEvent) => {
  const { request } = event;
  if (request.cache === "only-if-cached" && request.mode !== "same-origin") return;

  event.respondWith(
    fetch(request).then(response => {
      if (response.status === 0) return response;
      const headers = new Headers(response.headers);
      headers.set("Cross-Origin-Embedder-Policy", "require-corp");
      headers.set("Cross-Origin-Opener-Policy", "same-origin");
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }),
  );
});
