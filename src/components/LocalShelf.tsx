import { BookOpen, ChevronLeft, ChevronRight, FileText, Image, ImageOff, ImagePlus, ListTree, Pencil, SlidersHorizontal, Trash2, X } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { WheelEvent } from "react";
import type { ReadingCoverCandidate, ReadingItem, ReadingItemKind, ReadingMangaChapter, ReadingPosition, ReadingTextDocument } from "../types";
import { ResilientImage, useOnlineStatus } from "../network";

const MangaViewer = lazy(() => import("./MangaViewer").then((module) => ({ default: module.MangaViewer })));
const NovelReader = lazy(() => import("./NovelReader").then((module) => ({ default: module.NovelReader })));

type ReaderPage = { chapter: string; paragraphs?: string[]; mangaChapter?: ReadingMangaChapter };
type ActiveReader = { item: ReadingItem; title: string; pages: ReaderPage[]; novel?: ReadingTextDocument };

const chapterPattern = /^(?:第[一二三四五六七八九十百千万两〇零0-9]+[章节卷回部篇].*|chapter\s+\d+.*)$/i;
const pageCharacterLimit = 780;

function paginateNovel(content: string, initialChapter = "正文"): ReaderPage[] {
  const pages: ReaderPage[] = [];
  let chapter = initialChapter;
  let paragraphs: string[] = [];
  let characterCount = 0;
  const flush = () => {
    if (paragraphs.length) pages.push({ chapter, paragraphs });
    paragraphs = [];
    characterCount = 0;
  };
  for (const rawLine of content.replace(/\r/g, "").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (chapterPattern.test(line)) {
      flush();
      chapter = line;
      continue;
    }
    for (let start = 0; start < line.length; start += pageCharacterLimit) {
      const chunk = line.slice(start, start + pageCharacterLimit);
      if (characterCount + chunk.length > pageCharacterLimit && paragraphs.length) flush();
      paragraphs.push(chunk);
      characterCount += chunk.length;
    }
  }
  flush();
  return pages.length ? pages : [{ chapter, paragraphs: ["这本轻小说没有可显示的正文。"] }];
}

function formatReadingTime(seconds = 0) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours ? `${hours} 小时 ${minutes} 分钟` : `${minutes} 分钟`;
}

export function LocalShelf({ items, selectedItemId, selectionRequest, onImport, onSaveProgress, onRename, onAddReadingTime, onRemoveItem, onSetCover, onSetLocalCover }: {
  items: ReadingItem[];
  selectedItemId?: string;
  selectionRequest?: number;
  onImport: (kind: ReadingItemKind) => void;
  onSaveProgress: (itemId: string, page: number, chapter: string, mangaPage?: number, position?: ReadingPosition) => void;
  onRename: (itemId: string, title: string) => void;
  onAddReadingTime: (itemId: string, seconds: number) => void;
  onRemoveItem: (item: ReadingItem) => Promise<boolean>;
  onSetCover: (itemId: string, coverUrl: string, coverSource: string) => void;
  onSetLocalCover: (itemId: string, coverPath: string) => void;
}) {
  const isOnline = useOnlineStatus();
  const [reader, setReader] = useState<ActiveReader | null>(null);
  const [pageIndex, setPageIndex] = useState(0);
  const [mangaPageIndex, setMangaPageIndex] = useState(0);
  const [mangaOffset, setMangaOffset] = useState(0);
  const [selectedItem, setSelectedItem] = useState<ReadingItem | null>(null);
  const [isInfoOpen, setIsInfoOpen] = useState(false);
  const [isRenaming, setIsRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [readingStartedAt, setReadingStartedAt] = useState<number | null>(null);
  const [coverCandidates, setCoverCandidates] = useState<ReadingCoverCandidate[]>([]);
  const [isFindingCovers, setIsFindingCovers] = useState(false);
  const [localCoverUrls, setLocalCoverUrls] = useState<Record<string, string>>({});
  const [localCoverRevision, setLocalCoverRevision] = useState(0);

  const localCoverCache = useRef(new Map<string, Promise<string>>());
  // Progress/time/title changes do not change the resources displayed by cards.
  const localCoverKey = JSON.stringify(items.filter((item) => item.coverPath && !item.coverUrl).map((item) => [item.id, item.coverPath]));
  useEffect(() => {
    let cancelled = false;
    const entries = JSON.parse(localCoverKey) as Array<[string, string]>;
    const wanted = new Set(entries.map(([, coverPath]) => coverPath));
    const cache = localCoverCache.current;
    for (const coverPath of cache.keys()) if (!wanted.has(coverPath)) cache.delete(coverPath);
    const paths = [...wanted];
    const loaded = new Map<string, string>();
    let cursor = 0;
    const loadNext = async () => {
      while (!cancelled && cursor < paths.length) {
        const coverPath = paths[cursor++];
        let pending = cache.get(coverPath);
        if (!pending) {
          pending = window.galLauncher.readImageDataUrl(coverPath).catch(() => "");
          cache.set(coverPath, pending);
        }
        loaded.set(coverPath, await pending);
      }
    };
    void Promise.all(Array.from({ length: Math.min(4, paths.length) }, loadNext)).then(() => {
      if (!cancelled) setLocalCoverUrls(Object.fromEntries(entries.map(([id, coverPath]) => [id, loaded.get(coverPath) || ""])));
    });
    return () => { cancelled = true; };
  }, [localCoverKey, localCoverRevision]);

  useEffect(() => {
    if (!selectedItem) return;
    setSelectedItem(items.find((item) => item.id === selectedItem.id) ?? null);
  }, [items, selectedItem?.id]);

  useEffect(() => {
    if (!selectedItemId) return;
    const target = items.find((item) => item.id === selectedItemId);
    if (!target) return;
    setSelectedItem(target);
    setIsInfoOpen(false);
    window.requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-reading-item-id="${CSS.escape(selectedItemId)}"]`)?.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" }));
  }, [selectedItemId, selectionRequest]);
  const readerScrollRef = useRef<HTMLDivElement | null>(null);
  const wheelPageLockRef = useRef(0);

  const readerEpoch = useRef(0);
  const refreshEpoch = useRef(0);
  const readerSnapshot = useRef({ reader, pageIndex });
  readerSnapshot.current = { reader, pageIndex };
  useEffect(() => {
    const unsubscribe = window.galLauncher.onReadingContentChanged(({ itemId }) => {
      const current = readerSnapshot.current;
      if (!current.reader || current.reader.item.id !== itemId) return;
      const item = current.reader.item;
      const session = readerEpoch.current;
      const refresh = ++refreshEpoch.current;
      void loadReaderPages(item).then(({ title, pages, novel }) => {
        if (session !== readerEpoch.current || refresh !== refreshEpoch.current) return;
        const latest = readerSnapshot.current;
        const currentChapter = latest.reader?.pages[latest.pageIndex]?.chapter;
        const matchingPage = pages.findIndex((page) => page.chapter === currentChapter);
        setReader({ item, title, pages, novel });
        setPageIndex(matchingPage >= 0 ? matchingPage : Math.max(0, Math.min(latest.pageIndex, pages.length - 1)));
      }).catch(() => undefined);
    });
    return () => {
      readerEpoch.current++;
      refreshEpoch.current++;
      unsubscribe();
      void window.galLauncher.releaseReaderResources().catch(() => undefined);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeReader();
      if (!reader || reader.item.kind === "manga" || reader.novel) return;
      if (event.key === "ArrowLeft" || event.key === "PageUp") {
        event.preventDefault();
        setPageIndex((current) => Math.max(0, current - 1));
      }
      if (event.key === "ArrowRight" || event.key === "PageDown" || event.key === " ") {
        event.preventDefault();
        setPageIndex((current) => Math.min(reader.pages.length - 1, current + 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [reader, readingStartedAt]);

  useEffect(() => {
    if (!reader || reader.novel) return;
    const page = reader.pages[pageIndex];
    if (reader.item.kind !== "manga") onSaveProgress(reader.item.id, pageIndex, page.chapter);
    readerScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, [pageIndex, mangaPageIndex, reader]);

  async function loadReaderPages(item: ReadingItem): Promise<{ title: string; pages: ReaderPage[]; novel?: ReadingTextDocument }> {
    if (item.kind === "manga") {
      const document = await window.galLauncher.readManga(item);
      return { title: document.title, pages: document.chapters.map((chapter) => ({ chapter: chapter.title, mangaChapter: chapter })) };
    }
    const document = await window.galLauncher.readNovel(item);
    return { title: document.title, pages: [], novel: document };
  }

  async function openReader(item: ReadingItem) {
    const session = ++readerEpoch.current;
    refreshEpoch.current++;
    if (reader && readingStartedAt) onAddReadingTime(reader.item.id, Math.max(1, Math.round((Date.now() - readingStartedAt) / 1000)));
    readerSnapshot.current = { reader: null, pageIndex: 0 };
    setReader(null);
    setReadingStartedAt(null);
    try {
      await window.galLauncher.releaseReaderResources();
      if (session !== readerEpoch.current) return;
      const { title, pages, novel } = await loadReaderPages(item);
      if (session !== readerEpoch.current) return;
      setPageIndex(Math.max(0, Math.min(item.lastReadPage ?? 0, pages.length - 1)));
      setMangaPageIndex(Math.max(0, item.lastReadMangaPage ?? 0));
      setMangaOffset(item.lastReadMangaOffset ?? 0);
      setReader({ item, title, pages, novel });
      setReadingStartedAt(Date.now());
    } catch (error) {
      if (session !== readerEpoch.current) return;
      const content = error instanceof Error ? error.message : "无法打开这本作品。";
      setPageIndex(0);
      setReader({ item, title: item.title, pages: paginateNovel(content) });
      setReadingStartedAt(Date.now());
    }
  }

  function handleReaderWheel(event: WheelEvent<HTMLDivElement>) {
    if (!reader || activePage?.mangaChapter || event.deltaY <= 0 || pageIndex >= reader.pages.length - 1) return;
    const scroller = event.currentTarget;
    const reachedBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 3;
    if (!reachedBottom || Date.now() < wheelPageLockRef.current) return;
    event.preventDefault();
    wheelPageLockRef.current = Date.now() + 450;
    setPageIndex((current) => Math.min(reader.pages.length - 1, current + 1));
  }

  function closeReader() {
    readerEpoch.current++;
    refreshEpoch.current++;
    if (reader && readingStartedAt) onAddReadingTime(reader.item.id, Math.max(1, Math.round((Date.now() - readingStartedAt) / 1000)));
    readerSnapshot.current = { reader: null, pageIndex: 0 };
    setReader(null);
    setReadingStartedAt(null);
    void window.galLauncher.releaseReaderResources().catch(() => undefined);
  }

  const activePage = reader?.pages[pageIndex];
  const chapterEntries = reader?.pages.reduce<Array<{ title: string; pageIndex: number }>>((entries, page, index) => {
    if (!entries.some((entry) => entry.title === page.chapter)) entries.push({ title: page.chapter, pageIndex: index });
    return entries;
  }, []) ?? [];
  const changeChapter = (nextIndex: number) => {
    if (!reader || nextIndex < 0 || nextIndex >= reader.pages.length) return;
    setPageIndex(nextIndex);
    setMangaPageIndex(0);
    setMangaOffset(0);
  };

  return (
    <section className="local-shelf" aria-labelledby="local-shelf-title">
      <header className="local-shelf-toolbar">
        <div><p className="local-shelf-kicker">LOCAL READING LIBRARY</p><h1 id="local-shelf-title">本地书架</h1></div>
        <div className="local-shelf-actions">
          <button className="local-shelf-import" type="button" onClick={() => onImport("novel")}><FileText size={16} />导入轻小说</button>
          <button className="local-shelf-import" type="button" onClick={() => onImport("manga")}><Image size={16} />导入漫画</button>
        </div>
      </header>

      {items.length === 0 ? (
        <section className="local-shelf-empty"><BookOpen size={26} /><strong>书架等待第一本作品</strong><p>导入本地轻小说或漫画后，作品会以封面卡片展示在这里。</p></section>
      ) : (
        <div className="local-shelf-wall">
          {items.map((item) => {
            const Icon = item.kind === "manga" ? Image : FileText;
            return <button className={`local-shelf-card ${selectedItem?.id === item.id ? "selected" : ""}`} data-reading-item-id={item.id} key={item.id} type="button" onClick={() => {
              if (selectedItem?.id === item.id) void openReader(item);
              else { setSelectedItem(item); setIsRenaming(false); }
            }} title={item.title}
              onMouseMove={(event) => {
                const card = event.currentTarget;
                const bounds = card.getBoundingClientRect();
                card.style.setProperty("--tilt-x", `${-((event.clientY - bounds.top) / bounds.height - 0.5) * 60}deg`);
                card.style.setProperty("--tilt-y", `${((event.clientX - bounds.left) / bounds.width - 0.5) * 60}deg`);
              }}
              onMouseLeave={(event) => { event.currentTarget.style.removeProperty("--tilt-x"); event.currentTarget.style.removeProperty("--tilt-y"); }}>
              <div className={`local-shelf-cover ${item.kind === "manga" ? "manga-a" : "novel-a"}`}><ResilientImage src={item.coverUrl || localCoverUrls[item.id]} alt="" fallback={item.coverUrl ? <span className="cover-missing-state"><ImageOff size={27} /><b>封面丢失了喵</b></span> : <><Icon size={34} /><span>{item.kind === "manga" ? "漫画" : "轻小说"}</span></>} /><b className="local-shelf-type-badge">{item.kind === "manga" ? "漫画" : "轻小说"}</b></div>
              <div className="local-shelf-meta"><strong>{item.title}</strong><span>{item.lastReadChapter ? `读至 ${item.lastReadChapter}${item.kind === "manga" && Number.isInteger(item.lastReadMangaPage) ? ` · 第 ${(item.lastReadMangaPage ?? 0) + 1} 页` : ""}` : `${item.format} · 已导入`}</span></div>
            </button>;
          })}
        </div>
      )}

      {selectedItem && (
        <div className="reading-launch-actions">
          <button className="reading-settings-button" type="button" onClick={() => { setIsRenaming(false); setIsInfoOpen(true); }} aria-label="阅读设置"><SlidersHorizontal size={20} /></button>
        </div>
      )}

      {isInfoOpen && selectedItem && (
        <aside className="reading-info-sheet">
          <button className="reading-info-close" type="button" onClick={() => setIsInfoOpen(false)}><X size={18} /></button>
          <p className="local-reader-kicker">READING DETAILS</p>
          <h2>{selectedItem.title}</h2>
          <p className="reading-info-description">本地导入作品。阅读进度和时长会自动保存到书架。</p>
          <div className="reading-cover-actions"><button className="reading-cover-search" type="button" disabled={isFindingCovers || !isOnline} title={isOnline ? "在线查找封面" : "离线模式下不可用"} onClick={async () => {
            if (!isOnline) return;
            setIsFindingCovers(true);
            setCoverCandidates(await window.galLauncher.findReadingCoverCandidates(selectedItem));
            setIsFindingCovers(false);
          }}>{!isOnline ? "离线模式：无法查找" : isFindingCovers ? "正在查找封面…" : "查找在线封面"}</button>
          <button className="reading-cover-search" type="button" onClick={async () => {
            const path = await window.galLauncher.pickImage();
            if (!path) return;
            localCoverCache.current.delete(path);
            setLocalCoverRevision((revision) => revision + 1);
            onSetLocalCover(selectedItem.id, path);
          }}><ImagePlus size={15} />上传本地封面</button>
          <button className="reading-cover-search" type="button" onClick={() => { setDraftTitle(selectedItem.title); setIsRenaming(true); }}><Pencil size={15} />更改名称</button></div>
          {isRenaming && <form className="reading-rename-form" onSubmit={(event) => {
            event.preventDefault();
            const title = draftTitle.trim();
            if (!title) return;
            onRename(selectedItem.id, title);
            setSelectedItem({ ...selectedItem, title });
            setCoverCandidates([]);
            setIsRenaming(false);
          }}>
            <label htmlFor="reading-rename-title">作品名称</label>
            <input id="reading-rename-title" autoFocus maxLength={200} value={draftTitle} onChange={(event) => setDraftTitle(event.target.value)} onKeyDown={(event) => event.stopPropagation()} />
            <div><button type="submit" disabled={!draftTitle.trim()}>保存名称</button><button type="button" onClick={() => setIsRenaming(false)}>取消</button></div>
          </form>}
          {coverCandidates.length > 0 && <div className="reading-cover-candidates">{coverCandidates.map((candidate) => <button type="button" key={candidate.id} onClick={() => { onSetCover(selectedItem.id, candidate.imageUrl, candidate.source); setCoverCandidates([]); }}><ResilientImage src={candidate.imageUrl} alt="" fallback={<span className="cover-missing-state"><ImageOff size={20} /><b>封面丢失了喵</b></span>} /><span>{candidate.source}</span></button>)}</div>}
          <dl>
            <div><dt>格式</dt><dd>{selectedItem.format}</dd></div>
            <div><dt>总时长</dt><dd>{formatReadingTime(selectedItem.totalReadingSeconds)}</dd></div>
            <div><dt>阅读进度</dt><dd>{selectedItem.lastReadChapter ? `${selectedItem.lastReadChapter}${selectedItem.kind === "manga" && Number.isInteger(selectedItem.lastReadMangaPage) ? ` · 第 ${(selectedItem.lastReadMangaPage ?? 0) + 1} 页` : ""}` : "尚未开始"}</dd></div>
            <div><dt>导入时间</dt><dd>{new Date(selectedItem.importedAt).toLocaleDateString()}</dd></div>
          </dl>
          <button className="reading-info-delete" type="button" onClick={async () => {
            if (await onRemoveItem(selectedItem)) {
              setIsInfoOpen(false);
              setSelectedItem(null);
            }
          }}><Trash2 size={16} />从书架移除</button>
        </aside>
      )}

      {reader?.novel && <Suspense fallback={<div className="local-reader-pdf-state">正在加载小说阅读器…</div>}><NovelReader
        key={reader.item.id} item={reader.item} document={reader.novel} onClose={closeReader}
        onProgress={(location, chapter) => onSaveProgress(reader.item.id, 0, chapter, undefined, { location })}
      /></Suspense>}
      {reader && !reader.novel && activePage && (
        <section className={`local-reader ${activePage.mangaChapter ? "manga-reader" : ""}`} role="dialog" aria-modal="true" aria-label={reader.title}>
          <aside className="local-reader-chapter-rail" aria-label="章节目录">
            <div className="local-reader-chapter-panel">
              <p>章节目录</p>
              <div className="local-reader-chapter-list">
                {chapterEntries.map((entry) => <button className={activePage.chapter === entry.title ? "active" : ""} type="button" key={`${entry.title}-${entry.pageIndex}`} onClick={() => changeChapter(entry.pageIndex)}>{entry.title}</button>)}
              </div>
            </div>
            <div className="local-reader-chapter-handle"><ListTree size={20} /><span>目录</span></div>
          </aside>
          <button className="local-reader-exit" type="button" onClick={closeReader}><X size={18} />退出阅读</button>
          <div className="local-reader-scroll" ref={readerScrollRef} onWheel={handleReaderWheel}>
            <article className="local-reader-page">
              <p className="local-reader-kicker">{activePage.chapter}</p>
              <h2>{reader.title}</h2>
              {activePage.mangaChapter
                ? <Suspense fallback={<div className="local-reader-pdf-state">正在加载漫画阅读器…</div>}><MangaViewer
                    key={`${reader.item.id}-${pageIndex}`}
                    chapter={activePage.mangaChapter}
                    pageIndex={mangaPageIndex}
                    initialOffset={mangaOffset}
                    onPageChange={(page, offset) => {
                      setMangaPageIndex(page);
                      onSaveProgress(reader.item.id, pageIndex, activePage.chapter, page, { mangaOffset: offset });
                    }}
                    onPreviousChapter={() => changeChapter(pageIndex - 1)}
                    onNextChapter={() => changeChapter(pageIndex + 1)}
                  /></Suspense>
                : <div className="local-reader-text">{activePage.paragraphs?.map((paragraph, index) => <p key={index}>{paragraph}</p>)}</div>}
              {!activePage.mangaChapter && <nav className="local-reader-pagination" aria-label="阅读翻页">
                <button type="button" aria-label="上一页" disabled={pageIndex === 0} onClick={() => setPageIndex((current) => current - 1)}><ChevronLeft size={18} /></button>
                <span>{pageIndex + 1} / {reader.pages.length}</span>
                <button type="button" aria-label="下一页" disabled={pageIndex === reader.pages.length - 1} onClick={() => setPageIndex((current) => current + 1)}><ChevronRight size={18} /></button>
              </nav>}
            </article>
          </div>
        </section>
      )}
    </section>
  );
}
