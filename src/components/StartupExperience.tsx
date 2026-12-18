import { createContext, useCallback, useContext, useEffect, useState } from "react";
import type { ComponentType, ReactNode } from "react";
import { readStartupAnimationEnabled, saveStartupAnimationEnabled, shouldPlayStartupAnimation } from "../startup-preferences";

const StartupAnimationContext = createContext({ enabled: false, toggle: () => {} });

export function useStartupAnimation() {
  return useContext(StartupAnimationContext);
}

export function StartupExperience({ children }: { children: ReactNode }) {
  const [enabled, setEnabled] = useState(readStartupAnimationEnabled);
  const [visible, setVisible] = useState(() => shouldPlayStartupAnimation(enabled));
  const [run, setRun] = useState(0);
  const [Film, setFilm] = useState<ComponentType<{ onComplete: () => void }> | null>(null);

  useEffect(() => {
    if (!enabled || !visible || Film) return;
    let cancelled = false;
    // No film JavaScript, CSS, poster or video is requested on an opted-out
    // launch. Keep the library interactive if this optional chunk fails.
    import("./StartupFilm").then(module => {
      if (!cancelled) setFilm(() => module.StartupFilm);
    }).catch(() => { if (!cancelled) setVisible(false); });
    return () => { cancelled = true; };
  }, [enabled, visible, Film]);

  useEffect(() => {
    const replay = () => {
      if (!enabled) return;
      setRun(value => value + 1);
      setVisible(true);
    };
    window.addEventListener("reverie:replay-startup", replay);
    return () => window.removeEventListener("reverie:replay-startup", replay);
  }, [enabled]);

  const toggle = () => {
    const next = !enabled;
    saveStartupAnimationEnabled(next);
    setEnabled(next);
    if (!next) setVisible(false);
  };
  const complete = useCallback(() => setVisible(false), []);
  const playing = enabled && visible && Film !== null;
  return <StartupAnimationContext.Provider value={{ enabled, toggle }}>
    <div className="startup-app-content" inert={playing} aria-hidden={playing || undefined}>{children}</div>
    {playing && Film && <Film key={run} onComplete={complete} />}
  </StartupAnimationContext.Provider>;
}
