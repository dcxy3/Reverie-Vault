import React from "react";
import {
  gameListGeometry,
  gameListItemBox,
  gameListKeyboardIndex,
  gameListRange,
  gameListScrollTarget,
  type GameListViewport,
  type VirtualGameMode
} from "./virtual-game-layout";

export type VirtualGameItemProps = {
  style: React.CSSProperties;
  "data-virtual-index": number;
  onKeyDown: React.KeyboardEventHandler<HTMLButtonElement>;
};

type VirtualGameListProps<T extends { id: string; coverPath: string; backgroundPath: string }> = {
  mode: VirtualGameMode;
  items: T[];
  selectedId?: string;
  scrollRef?: React.RefObject<HTMLDivElement | null>;
  onVisibleImagePaths: (paths: string[]) => void;
  renderItem: (item: T, index: number, props: VirtualGameItemProps) => React.ReactNode;
  empty?: React.ReactNode;
};

function sameViewport(left: GameListViewport | null, right: GameListViewport) {
  if (!left) return false;
  return (Object.keys(right) as (keyof GameListViewport)[]).every((key) => key === "columnWidths"
    ? left.columnWidths.length === right.columnWidths.length && left.columnWidths.every((width, index) => width === right.columnWidths[index])
    : left[key] === right[key]);
}

/** Keep the existing CSS grid as the measuring/scrolling viewport. Only its
 * full-span content box is virtual: padding, tracks, scrollbars and tilt room
 * still come from the same responsive stylesheet as the non-virtual list. */
export function VirtualGameList<T extends { id: string; coverPath: string; backgroundPath: string }>({
  mode, items, selectedId, scrollRef, onVisibleImagePaths, renderItem, empty
}: VirtualGameListProps<T>) {
  const elementRef = React.useRef<HTMLDivElement | null>(null);
  const measureRef = React.useRef<() => void>(() => undefined);
  const pendingFocusRef = React.useRef<string | null>(null);
  const [viewport, setViewport] = React.useState<GameListViewport | null>(null);
  const attachRef = React.useCallback((element: HTMLDivElement | null) => {
    elementRef.current = element;
    if (scrollRef) scrollRef.current = element;
  }, [scrollRef]);

  React.useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    let frame: number | null = null;
    let disposed = false;
    const measure = () => {
      if (disposed) return;
      const css = getComputedStyle(element);
      const pixels = (value: string) => Number.parseFloat(value) || 0;
      const columnWidths = mode === "shelf" ? [pixels(css.gridAutoColumns)]
        : css.gridTemplateColumns.split(/\s+/).map(pixels).filter(width => width > 0);
      // A hidden/detached viewport will be remeasured by ResizeObserver.
      if (!columnWidths.length || columnWidths[0] <= 0) return;
      const next: GameListViewport = {
        width: element.clientWidth, height: element.clientHeight,
        left: element.scrollLeft, top: element.scrollTop,
        paddingLeft: pixels(css.paddingLeft), paddingRight: pixels(css.paddingRight),
        paddingTop: pixels(css.paddingTop), paddingBottom: pixels(css.paddingBottom),
        columnGap: pixels(css.columnGap), rowGap: pixels(css.rowGap), columnWidths
      };
      setViewport(current => sameViewport(current, next) ? current : next);
    };
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => { frame = null; measure(); });
    };
    measureRef.current = measure;
    element.addEventListener("scroll", schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    // Media queries can change tracks/padding even if the viewport's box keeps
    // the same size, so window resizes share this single rAF measurement.
    window.addEventListener("resize", schedule, { passive: true });
    measure();
    return () => {
      disposed = true;
      element.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      measureRef.current = () => undefined;
    };
  }, [mode]);

  const geometry = viewport ? gameListGeometry(mode, items.length, viewport) : null;
  const range = viewport ? gameListRange(mode, items.length, viewport) : { start: 0, end: 0 };
  const selectedIndex = React.useMemo(() => selectedId ? items.findIndex(item => item.id === selectedId) : -1, [items, selectedId]);
  function revealIndex(index: number) {
    const element = elementRef.current;
    if (!element || !viewport) return;
    const current = { ...viewport, left: element.scrollLeft, top: element.scrollTop };
    const offset = gameListScrollTarget(mode, index, items.length, current);
    element.scrollTo(mode === "shelf" ? { left: offset, behavior: "instant" } : { top: offset, behavior: "instant" });
    measureRef.current();
  }
  const columnSignature = viewport?.columnWidths.join(",");
  React.useLayoutEffect(() => {
    // Selection from search, recent chips or the collection may be offscreen.
    // Do not depend on scroll offsets: manual scrolling must remain independent
    // of the current selection (including Home/End keyboard navigation).
    if (selectedIndex >= 0) revealIndex(selectedIndex);
  }, [selectedIndex, mode, viewport?.width, viewport?.height, columnSignature, viewport?.columnGap, viewport?.rowGap]);
  React.useLayoutEffect(() => {
    const id = pendingFocusRef.current;
    if (!id) return;
    const index = items.findIndex(item => item.id === id);
    const button = elementRef.current?.querySelector<HTMLButtonElement>(`[data-virtual-index="${index}"]`);
    if (button) {
      button.focus({ preventScroll: true });
      pendingFocusRef.current = null;
    }
  });

  // The content-based key avoids effect churn when the image cache or a parent
  // rerenders with an equivalent array. Only this mounted view reports demand.
  const imagePathsKey = JSON.stringify(Array.from(new Set(items.slice(range.start, range.end)
    .map(item => mode === "collection" ? item.coverPath || item.backgroundPath : item.coverPath).filter(Boolean))));
  const imagePaths = React.useMemo<string[]>(() => JSON.parse(imagePathsKey), [imagePathsKey]);
  React.useEffect(() => { onVisibleImagePaths(imagePaths); }, [imagePaths, onVisibleImagePaths]);
  React.useEffect(() => () => { onVisibleImagePaths([]); }, [onVisibleImagePaths]);

  return <div className={mode === "shelf" ? "cover-row virtual-game-list" : "collection-wall virtual-game-list"}
    ref={attachRef}
    onWheel={mode === "shelf" ? (event) => { event.currentTarget.scrollLeft += event.deltaY || event.deltaX; } : undefined}>
    {!items.length ? empty : <div className={`virtual-game-spacer virtual-game-spacer-${mode}`} style={{
      width: geometry?.width ?? 0, height: geometry?.height ?? 0
    }}>
      {viewport && items.slice(range.start, range.end).map((item, localIndex) => {
        const index = range.start + localIndex;
        const box = gameListItemBox(mode, index, items.length, viewport);
        return <React.Fragment key={item.id}>{renderItem(item, index, {
          style: { position: "absolute", ...box },
          "data-virtual-index": index,
          onKeyDown: (event) => {
            if (event.altKey || event.ctrlKey || event.metaKey) return;
            const target = gameListKeyboardIndex(event.key, index, items.length, geometry?.columns ?? 1, mode);
            if (target === null) return;
            event.preventDefault();
            pendingFocusRef.current = items[target].id;
            revealIndex(target);
            // A same-window move need not cause a React update.
            const button = elementRef.current?.querySelector<HTMLButtonElement>(`[data-virtual-index="${target}"]`);
            if (button) { button.focus({ preventScroll: true }); pendingFocusRef.current = null; }
          }
        })}</React.Fragment>;
      })}
    </div>}
  </div>;
}
