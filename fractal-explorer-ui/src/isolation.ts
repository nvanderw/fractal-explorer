export const COI_SERVICE_WORKER_URL = "./coi-service-worker.js";

/** Static builds need a cross-origin-isolated page; on the first visit a service worker supplies the headers, then reloads. */
export async function ensureCrossOriginIsolation(): Promise<void> {
  if (import.meta.env.MODE !== "static" || globalThis.crossOriginIsolated) return;
  await globalThis.navigator.serviceWorker.register(COI_SERVICE_WORKER_URL);
  await globalThis.navigator.serviceWorker.ready;
  globalThis.location.reload();
  await new Promise<never>(() => undefined);
}
