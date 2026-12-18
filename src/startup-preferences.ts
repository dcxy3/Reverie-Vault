export const STARTUP_ENABLED_KEY = "reverie.startup.enabled.v1";
export const STARTUP_SESSION_KEY = "reverie.startup.seen.v1";

export function readStartupAnimationEnabled() {
  try { return window.localStorage.getItem(STARTUP_ENABLED_KEY) === "1"; }
  catch { return false; }
}

export function saveStartupAnimationEnabled(enabled: boolean) {
  try { window.localStorage.setItem(STARTUP_ENABLED_KEY, enabled ? "1" : "0"); }
  catch { /* Keep the current window's choice when storage is unavailable. */ }
}

export function shouldPlayStartupAnimation(enabled: boolean) {
  // Opt-out must not even inspect playback preferences or session storage.
  if (!enabled || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
  try { return window.sessionStorage.getItem(STARTUP_SESSION_KEY) !== "1"; }
  catch { return true; }
}
