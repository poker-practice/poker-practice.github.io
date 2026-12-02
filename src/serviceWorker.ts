// The service worker (dist/sw.js), registered only once offline play is on.
// The browser checks for a new version at registration, and the app asks
// again whenever it comes back to the screen.
let done = false;

export function registerServiceWorker(): void {
  if (done || !import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  done = true;
  navigator.serviceWorker
    .register("/sw.js", { updateViaCache: "none" })
    .then((reg) => {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") reg.update().catch(() => {});
      });
    })
    .catch(() => {
      done = false;
    });
}
