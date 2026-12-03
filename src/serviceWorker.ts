// The service worker (dist/sw.js): on exactly while offline mode is on
// (settings/useOffline.tsx), so the app itself opens without a connection.
// The browser checks for a new version at registration, and the app asks
// again whenever it comes back to the screen.
let registered = false;
let onVisible: (() => void) | null = null;

export function registerServiceWorker(): void {
  if (registered || !import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  registered = true;
  navigator.serviceWorker
    .register("/sw.js", { updateViaCache: "none" })
    .then((reg) => {
      // Offline mode went off meanwhile.
      if (!registered) {
        void reg.unregister();
        return;
      }
      onVisible = () => {
        if (document.visibilityState === "visible") reg.update().catch(() => {});
      };
      document.addEventListener("visibilitychange", onVisible);
    })
    .catch(() => {
      registered = false;
    });
}

/** Offline mode is off: remove the service worker and the app's copy (the
 *  `app-*` caches it keeps), so the app loads from the network again. */
export async function unregisterServiceWorker(): Promise<void> {
  registered = false;
  if (onVisible) document.removeEventListener("visibilitychange", onVisible);
  onVisible = null;
  try {
    if ("serviceWorker" in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
    if ("caches" in window) {
      for (const key of await caches.keys()) if (key.startsWith("app-")) await caches.delete(key);
    }
  } catch {
    // not available here (a private window): nothing was kept
  }
}
