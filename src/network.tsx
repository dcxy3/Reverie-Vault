import React from "react";

export function isRemoteResource(source?: string | null) {
  return Boolean(source && /^https?:\/\//i.test(source));
}

const onlineSubscribers = new Set<() => void>();
const readOnlineStatus = () => typeof navigator === "undefined" ? true : navigator.onLine;
let lastOnlineStatus = readOnlineStatus();
function updateOnlineStatus() {
  const value = readOnlineStatus();
  if (value === lastOnlineStatus) return;
  lastOnlineStatus = value;
  for (const notify of onlineSubscribers) notify();
}
function subscribeOnlineStatus(notify: () => void) {
  if (typeof window === "undefined") return () => {};
  onlineSubscribers.add(notify);
  if (onlineSubscribers.size === 1) {
    lastOnlineStatus = readOnlineStatus();
    window.addEventListener("online", updateOnlineStatus);
    window.addEventListener("offline", updateOnlineStatus);
  }
  return () => {
    onlineSubscribers.delete(notify);
    if (onlineSubscribers.size === 0) {
      window.removeEventListener("online", updateOnlineStatus);
      window.removeEventListener("offline", updateOnlineStatus);
    }
  };
}
export function useOnlineStatus() {
  // All covers share one browser event pair, regardless of library size.
  return React.useSyncExternalStore(subscribeOnlineStatus, readOnlineStatus, () => true);
}

export function ResilientImage({ src, fallback, onError, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & { fallback: React.ReactNode }) {
  const isOnline = useOnlineStatus();
  const [failed, setFailed] = React.useState(false);

  React.useEffect(() => setFailed(false), [src, isOnline]);

  if (!src || failed || (!isOnline && isRemoteResource(src))) return <>{fallback}</>;
  return <img decoding="async" loading="lazy" {...props} src={src} onError={(event) => { setFailed(true); onError?.(event); }} />;
}
