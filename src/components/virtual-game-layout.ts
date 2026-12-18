export type VirtualGameMode = "shelf" | "collection";

export type GameListViewport = {
  width: number;
  height: number;
  left: number;
  top: number;
  paddingLeft: number;
  paddingRight: number;
  paddingTop: number;
  paddingBottom: number;
  columnGap: number;
  rowGap: number;
  columnWidths: number[];
};

/** All coordinates are relative to the content box, inside the original padding. */
export function gameListGeometry(mode: VirtualGameMode, count: number, viewport: GameListViewport) {
  const widths = viewport.columnWidths;
  const columns = mode === "shelf" ? 1 : Math.max(1, widths.length);
  const cardWidth = Math.max(1, ...widths);
  const cardHeight = mode === "shelf" ? cardWidth * 4 / 3 : cardWidth * 3 / 2 + 34 + 8;
  const rows = mode === "shelf" ? 1 : Math.ceil(count / columns);
  const width = mode === "shelf"
    ? Math.max(0, count * (cardWidth + viewport.columnGap) - viewport.columnGap)
    : widths.reduce((total, width) => total + width, 0) + Math.max(0, columns - 1) * viewport.columnGap;
  const height = count === 0 ? 0 : mode === "shelf" ? cardHeight : rows * (cardHeight + viewport.rowGap) - viewport.rowGap;
  return { columns, cardWidth, cardHeight, width, height };
}

export function gameListRange(mode: VirtualGameMode, count: number, viewport: GameListViewport, overscan = mode === "shelf" ? 3 : 1) {
  if (!count) return { start: 0, end: 0 };
  const geometry = gameListGeometry(mode, count, viewport);
  const columns = mode === "shelf" ? 1 : geometry.columns;
  const stride = mode === "shelf" ? geometry.cardWidth + viewport.columnGap : geometry.cardHeight + viewport.rowGap;
  const offset = mode === "shelf" ? viewport.left : viewport.top;
  const padding = mode === "shelf" ? viewport.paddingLeft : viewport.paddingTop;
  const size = mode === "shelf" ? viewport.width : viewport.height;
  const units = Math.ceil(count / columns);
  const first = Math.min(units - 1, Math.max(0, Math.floor((offset - padding) / stride)));
  const last = Math.max(first + 1, Math.ceil((offset + size - padding) / stride));
  return {
    start: Math.max(0, first - overscan) * columns,
    end: Math.min(count, Math.min(units, last + overscan) * columns)
  };
}

export function gameListItemBox(mode: VirtualGameMode, index: number, count: number, viewport: GameListViewport) {
  const geometry = gameListGeometry(mode, count, viewport);
  const column = mode === "shelf" ? index : index % geometry.columns;
  const row = mode === "shelf" ? 0 : Math.floor(index / geometry.columns);
  const left = mode === "shelf" ? column * (geometry.cardWidth + viewport.columnGap)
    : viewport.columnWidths.slice(0, column).reduce((total, width) => total + width, 0) + column * viewport.columnGap;
  return {
    left,
    top: row * (geometry.cardHeight + viewport.rowGap),
    width: mode === "shelf" ? geometry.cardWidth : viewport.columnWidths[column] || geometry.cardWidth,
    height: geometry.cardHeight
  };
}

/** Move just enough to reveal an item; do not disturb the user's other scroll axis. */
export function gameListScrollTarget(mode: VirtualGameMode, index: number, count: number, viewport: GameListViewport) {
  const box = gameListItemBox(mode, index, count, viewport);
  const start = mode === "shelf" ? box.left + viewport.paddingLeft : box.top + viewport.paddingTop;
  const end = start + (mode === "shelf" ? box.width : box.height);
  const offset = mode === "shelf" ? viewport.left : viewport.top;
  const size = mode === "shelf" ? viewport.width : viewport.height;
  const leading = mode === "shelf" ? viewport.paddingLeft : viewport.paddingTop;
  const trailing = mode === "shelf" ? viewport.paddingRight : viewport.paddingBottom;
  if (start < offset + leading) return Math.max(0, start - leading);
  if (end > offset + size - trailing) return Math.max(0, end - size + trailing);
  return offset;
}

export function gameListKeyboardIndex(key: string, index: number, count: number, columns: number, mode: VirtualGameMode) {
  if (!count) return null;
  let target: number;
  switch (key) {
    case "Home": target = 0; break;
    case "End": target = count - 1; break;
    case "ArrowLeft": target = index - 1; break;
    case "ArrowRight": target = index + 1; break;
    case "ArrowUp": target = index - (mode === "collection" ? columns : 1); break;
    case "ArrowDown": target = index + (mode === "collection" ? columns : 1); break;
    default: return null;
  }
  return Math.max(0, Math.min(count - 1, target));
}
