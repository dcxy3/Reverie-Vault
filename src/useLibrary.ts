import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  CoverCandidate,
  Game,
  GameStatus,
  LibraryState,
  TrashEntry,
  MetadataCandidate,
  PickedLaunchFile,
  PlaySessionEndedEvent
  , PickedReadingItem
  , ReadingItem
  , ReadingItemKind
} from "./types";
import { statuses, nowIso, makeGame, formatPlayTime, getTotalPlaySeconds } from "./utils";
import { createLibraryImageLoader } from "./library-images";

export function useLibrary() {
  const [games, setGames] = useState<Game[]>([]);
  const [readingItems, setReadingItems] = useState<ReadingItem[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<GameStatus | "全部">("全部");
  const [viewMode, setViewMode] = useState<"library" | "collection" | "reading">("library");
  const [isEditing, setIsEditing] = useState(false);
  const [isInfoOpen, setIsInfoOpen] = useState(false);
  const [draft, setDraft] = useState<Game | null>(null);
  const [notice, setNotice] = useState("");
  const [lastRemovedEntry, setLastRemovedEntry] = useState<TrashEntry | null>(null);
  const [imageCache, setImageCache] = useState<Record<string, string>>({});
  const [visibleImagePaths, updateVisibleImagePaths] = useState<string[]>([]);
  const setVisibleImagePaths = useMemo(() => (paths: string[]) => {
    const next = Array.from(new Set(paths.filter(Boolean)));
    updateVisibleImagePaths(current => current.length === next.length && current.every((path, i) => path === next[i]) ? current : next);
  }, []);
  const imageLoader = useRef<ReturnType<typeof createLibraryImageLoader> | null>(null);
  if (!imageLoader.current) {
    imageLoader.current = createLibraryImageLoader(path => window.galLauncher.readImageDataUrl(path), setImageCache);
  }
  const [coverCandidates, setCoverCandidates] = useState<CoverCandidate[]>([]);
  const [isCoverPickerOpen, setIsCoverPickerOpen] = useState(false);
  const [coverPickerGameId, setCoverPickerGameId] = useState("");
  const [isFindingCovers, setIsFindingCovers] = useState(false);
  const [metadataCandidates, setMetadataCandidates] = useState<MetadataCandidate[]>([]);
  const [candidateGameId, setCandidateGameId] = useState("");
  const [isCandidatePickerOpen, setIsCandidatePickerOpen] = useState(false);
  const [isSearchingMetadata, setIsSearchingMetadata] = useState(false);
  const [metadataKeyword, setMetadataKeyword] = useState("");
  const [clockTick, setClockTick] = useState(Date.now());
  const [prevImage, setPrevImage] = useState<string | null>(null);
  const [fadingImage, setFadingImage] = useState<string | null>(null);
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ game: Game; x: number; y: number } | null>(null);
  const shelfRef = useRef<HTMLDivElement | null>(null);

  const libraryRevision = useRef("");
  // In-flight UI work belongs to the state it started from, even when a no-op
  // maintenance response reuses the same persisted revision.
  const libraryGeneration = useRef(0);
  const editGeneration = useRef(0);
  const skipNextGameSave = useRef(false);
  function captureLibraryRequest() {
    const generation = libraryGeneration.current;
    const revision = libraryRevision.current;
    return () => generation === libraryGeneration.current && revision === libraryRevision.current;
  }
  function applyLibraryState(state: LibraryState) {
    libraryGeneration.current++;
    editGeneration.current++;
    libraryRevision.current = state.revision;
    skipNextGameSave.current = true;
    setGames(state.games);
    setReadingItems(state.readingItems);
    setSelectedId(current => state.games.some(game => game.id === current) ? current : state.games[0]?.id ?? "");
    setDraft(null);
    setIsEditing(false);
    setIsInfoOpen(false);
    setIsCoverPickerOpen(false);
    setIsCandidatePickerOpen(false);
    setIsFindingCovers(false);
    setIsSearchingMetadata(false);
    setCoverCandidates([]);
    setMetadataCandidates([]);
    setCoverPickerGameId("");
    setCandidateGameId("");
    setMetadataKeyword("");
    setCtxMenu(null);
    setNotice("");
    setLastRemovedEntry(null);
    updateVisibleImagePaths([]);
    imageLoader.current!.reset();
  }
  function reportSaveError(error: unknown) {
    setNotice(error !== null && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : "资料保存失败，请刷新后重试");
  }
  function persistReadingItems(items: ReadingItem[]) {
    const isCurrent = captureLibraryRequest();
    void window.galLauncher.saveReadingLibrary(items, libraryRevision.current).catch(error => {
      if (isCurrent()) reportSaveError(error);
    });
  }
  useEffect(() => {
    const isCurrent = captureLibraryRequest();
    let cancelled = false;
    window.galLauncher.loadLibraryState().then(state => {
      if (!cancelled && isCurrent()) applyLibraryState(state);
    }).catch(error => {
      if (!cancelled && isCurrent()) reportSaveError(error);
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (skipNextGameSave.current) { skipNextGameSave.current = false; return; }
    const isCurrent = captureLibraryRequest();
    if (libraryRevision.current && games.length > 0) void window.galLauncher.saveLibrary(games, libraryRevision.current).catch(error => {
      if (isCurrent()) reportSaveError(error);
    });
  }, [games]);

  useEffect(() => {
    const timer = window.setInterval(() => setClockTick(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), lastRemovedEntry ? 10000 : 3500);
    return () => clearTimeout(timer);
  }, [notice, lastRemovedEntry]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      if (isCoverPickerOpen) { setIsCoverPickerOpen(false); return; }
      if (isCandidatePickerOpen) { setIsCandidatePickerOpen(false); return; }
      if (isEditing) { closeEdit(); return; }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isCoverPickerOpen, isCandidatePickerOpen, isEditing]);

  useEffect(() => {
    return window.galLauncher.onPlaySessionEnded((event: PlaySessionEndedEvent) => {
      setGames((current) =>
        current.map((game) => {
          if (game.id !== event.gameId) return game;
          if (game.currentSessionId && game.currentSessionId !== event.sessionId) return game;
          return {
            ...game,
            totalPlaySeconds: event.totalPlaySeconds ?? game.totalPlaySeconds ?? 0,
            sessions: event.sessions ?? game.sessions,
            currentSessionId: null,
            currentSessionStartedAt: null,
            lastPlayedAt: event.endedAt,
            updatedAt: nowIso()
          };
        })
      );
      setNotice(`本次游玩 ${formatPlayTime(event.durationSeconds)}，已计入总时长`);
    });
  }, []);

  const selected = useMemo(() => games.find((game) => game.id === selectedId) ?? games[0] ?? null, [games, selectedId]);
  const requestedImagePaths = useMemo(() => [
    // The hero is higher priority than overscan covers and picker candidates.
    selected?.backgroundPath ?? "", selected?.coverPath ?? "",
    ...visibleImagePaths, ...coverCandidates.map(candidate => candidate.path)
  ], [selected?.backgroundPath, selected?.coverPath, visibleImagePaths, coverCandidates]);
  useEffect(() => {
    imageLoader.current!.setPaths(requestedImagePaths);
  }, [requestedImagePaths]);
  useEffect(() => () => imageLoader.current!.reset(false), []);
  const selectedImage = selected ? imageCache[selected.backgroundPath] || imageCache[selected.coverPath] : "";
  const selectedAssetPath = selected ? selected.backgroundPath || selected.coverPath : "";

  useEffect(() => {
    const isCurrent = captureLibraryRequest();
    let cancelled = false;
    const root = document.documentElement;
    const resetPalette = () => {
      root.style.removeProperty("--adaptive-action-rgb");
      root.style.removeProperty("--adaptive-chrome-rgb");
    };
    if (!selectedAssetPath) {
      resetPalette();
      return;
    }

    window.galLauncher.sampleButtonPalette(selectedAssetPath).then((palette) => {
      if (cancelled || !isCurrent() || !palette) return;
      root.style.setProperty("--adaptive-action-rgb", palette.actionRgb);
      root.style.setProperty("--adaptive-chrome-rgb", palette.chromeRgb);
    }).catch(() => {
      if (!cancelled && isCurrent()) resetPalette();
    });

    return () => {
      cancelled = true;
    };
  }, [selectedAssetPath]);

  useEffect(() => {
    if (selectedImage && selectedImage !== prevImage && prevImage !== null) {
      setFadingImage(prevImage);
      const timer = setTimeout(() => setFadingImage(null), 500);
      return () => clearTimeout(timer);
    }
    setPrevImage(selectedImage);
  }, [selectedImage]);
  const usesCoverFallback = selected ? !selected.backgroundPath || selected.backgroundPath === selected.coverPath : false;

  useEffect(() => {
    if (!selected || selected.bgmRatingCheckedAt) return;
    const isCurrent = captureLibraryRequest();
    let cancelled = false;
    window.galLauncher.lookupBangumiRating(selected).then((rating) => {
      if (cancelled || !isCurrent()) return;
      setGames((current) =>
        current.map((game) =>
          game.id === selected.id
            ? { ...game, ...rating, updatedAt: nowIso() }
            : game
        )
      );
    }).catch(() => {
      if (cancelled || !isCurrent()) return;
      setGames((current) =>
        current.map((game) =>
          game.id === selected.id
            ? { ...game, bgmScore: 0, bgmScoreCount: 0, bgmRank: 0, bgmId: 0, bgmRatingCheckedAt: nowIso(), updatedAt: nowIso() }
            : game
        )
      );
    });
    return () => {
      cancelled = true;
    };
  }, [selected]);

  const filteredGames = useMemo(() => {
    return games
      .filter((game) => statusFilter === "全部" || game.status === statusFilter)
      .filter((game) => !tagFilter || game.tags.includes(tagFilter));
  }, [games, statusFilter, tagFilter]);

  // Parse each date once per library change, not twice per sort comparison.
  // The two sorted views retain their distinct tie rules without mutating games.
  const datedGames = useMemo(() => games.map(game => {
    const lastPlayedAt = game.lastPlayedAt;
    return { game, title: game.title, hasLastPlayed: Boolean(lastPlayedAt), playedAt: lastPlayedAt ? new Date(lastPlayedAt).getTime() : 0 };
  }), [games]);
  const collectionGames = useMemo(() => {
    return [...datedGames]
      .sort((a, b) => b.playedAt - a.playedAt || a.title.localeCompare(b.title))
      .map(entry => entry.game);
  }, [datedGames]);

  // Keep the public path list, but scope it to actual demand. Browser images
  // load these URLs themselves; preloading the entire library duplicates work.
  const remoteImagePaths = useMemo(
    () => Array.from(new Set(requestedImagePaths.filter(imagePath => /^https?:\/\//i.test(imagePath)))),
    [requestedImagePaths]
  );

  function persistGame(next: Game) {
    setGames((current) => current.map((game) => game.id === next.id ? {
      ...next,
      // Editing and online metadata use snapshots. Session events may have
      // updated these fields while the dialog or network request was pending.
      playCount: game.playCount,
      totalPlaySeconds: game.totalPlaySeconds,
      sessions: game.sessions,
      currentSessionId: game.currentSessionId,
      currentSessionStartedAt: game.currentSessionStartedAt,
      lastPlayedAt: game.lastPlayedAt,
      createdAt: game.createdAt,
      updatedAt: nowIso()
    } : game));
  }

  function mergeMetadata(game: Game, metadata: Partial<PickedLaunchFile>) {
    const newDescription = metadata.description || "";
    const cjk = /[\u3400-\u9fff]/;
    const oldHasCjk = cjk.test(game.description || "");
    const newHasCjk = cjk.test(newDescription);
    const description = newHasCjk || !newDescription ? newDescription || game.description : (oldHasCjk ? game.description : newDescription);
    return {
      ...game,
      title: metadata.title || game.title,
      originalTitle: metadata.originalTitle || game.originalTitle,
      description,
      developer: metadata.developer || game.developer,
      releaseDate: metadata.releaseDate || game.releaseDate,
      coverPath: game.coverPath || metadata.coverPath || "",
      backgroundPath: game.backgroundPath || metadata.backgroundPath || metadata.coverPath || game.coverPath,
      tags: metadata.tags?.length ? metadata.tags : game.tags,
      bgmRatingCheckedAt: undefined,
      bgmScore: 0,
      bgmScoreCount: 0,
      bgmRank: 0,
      bgmId: 0
    };
  }

  async function openMetadataCandidates(game: Game, keyword = "") {
    const isCurrent = captureLibraryRequest();
    if (!navigator.onLine) {
      setNotice("当前处于离线模式，已跳过在线资料搜索");
      setMetadataCandidates([]);
      setCandidateGameId(game.id);
      return;
    }
    setIsSearchingMetadata(true);
    setMetadataCandidates([]);
    setCandidateGameId(game.id);
    setMetadataKeyword(keyword);
    setNotice("正在搜索资料候选");
    try {
      const candidates = await window.galLauncher.searchMetadataCandidates(game, keyword);
      if (!isCurrent()) return;
      setMetadataCandidates(candidates);
      setIsCandidatePickerOpen(true);
      setNotice(candidates.length ? "" : "没有找到可靠的资料候选");
    } catch (error) {
      if (isCurrent()) setNotice(error instanceof Error ? error.message : "搜索资料失败");
    } finally {
      if (isCurrent()) setIsSearchingMetadata(false);
    }
  }

  async function applyMetadataCandidate(candidate: MetadataCandidate) {
    const isCurrent = captureLibraryRequest();
    const game = games.find((item) => item.id === candidateGameId);
    if (!game) return;
    setNotice("正在应用资料");
    try {
      const metadata = await window.galLauncher.applyMetadataCandidate(game, candidate);
      if (!isCurrent()) return;
      persistGame(mergeMetadata(game, metadata));
      setIsCandidatePickerOpen(false);
      setNotice(`已应用资料：${candidate.title}`);
    } catch (error) {
      if (isCurrent()) setNotice(error instanceof Error ? error.message : "应用资料失败");
    }
  }

  async function addGame() {
    const isCurrent = captureLibraryRequest();
    try {
      const picked = await window.galLauncher.pickLaunchFile();
      if (!isCurrent() || !picked) return;
      const next = makeGame(picked);
      setGames((current) => [next, ...current]);
      setSelectedId(next.id);
      setViewMode("library");
      setNotice("已添加，正在搜索候选资料");
      window.setTimeout(() => {
        if (!isCurrent()) return;
        openMetadataCandidates(next).catch((error) => {
          if (isCurrent()) setNotice(error instanceof Error ? error.message : "搜索资料失败，游戏已添加");
        });
      }, 0);
    } catch (error) {
      if (isCurrent()) setNotice(error instanceof Error ? error.message : "添加游戏失败");
    }
  }

  async function launch(game: Game) {
    const isCurrent = captureLibraryRequest();
    try {
      const result = await window.galLauncher.launchGame(game);
      if (!isCurrent()) return;
      const startedAt = result.startedAt ?? nowIso();
      setGames((current) =>
        current.map((item) =>
          item.id === game.id
            ? {
                ...item,
                playCount: item.playCount + 1,
                currentSessionId: result.sessionId ?? null,
                currentSessionStartedAt: result.sessionId ? startedAt : null,
                lastPlayedAt: startedAt,
                status: item.status === statuses[1] ? statuses[2] : item.status,
                updatedAt: nowIso()
              }
            : item
        )
      );
      setNotice(result.sessionId ? "游戏已启动，正在记录游玩时长" : "游戏已启动");
    } catch (error) {
      if (isCurrent()) setNotice(error instanceof Error ? error.message : "启动失败");
    }
  }

  async function rescanMetadata(game: Game) {
    const isCurrent = captureLibraryRequest();
    if (!navigator.onLine) {
      setNotice("当前处于离线模式，无法重新获取在线资料");
      return;
    }
    try {
      const metadata = await window.galLauncher.rescanMetadata(game);
      if (!isCurrent()) return;
      const next = mergeMetadata(game, metadata);
      persistGame(next);
      await openMetadataCandidates(next);
    } catch (error) {
      if (isCurrent()) setNotice(error instanceof Error ? error.message : "自动识别失败");
    }
  }

  async function exportBackup() {
    const isCurrent = captureLibraryRequest();
    try {
      const filePath = await window.galLauncher.exportLibrary(games, readingItems);
      if (!isCurrent()) return;
      if (filePath) setNotice(`备份已导出：${games.length} 个游戏，${readingItems.length} 本读物`);
    } catch (error) {
      if (isCurrent()) setNotice(error instanceof Error ? error.message : "导出失败");
    }
  }

  async function importBackup() {
    const isCurrent = captureLibraryRequest();
    try {
      const imported = await window.galLauncher.importLibrary(libraryRevision.current);
      if (!isCurrent() || !imported) return;
      applyLibraryState(imported);
      setNotice(`备份已恢复：${imported.games.length} 个游戏，${imported.readingItems.length} 本读物`);
    } catch (error) {
      if (isCurrent()) setNotice(error instanceof Error ? error.message : "恢复失败");
    }
  }

  async function findCovers(game: Game, forceRefresh = false) {
    const isCurrent = captureLibraryRequest();
    if (!navigator.onLine) {
      setNotice("当前处于离线模式，无法查找在线封面");
      return;
    }
    setIsFindingCovers(true);
    setCoverCandidates([]);
    setNotice("正在查找横版封面候选");
    try {
      const candidates = await window.galLauncher.findCoverCandidates(game, forceRefresh);
      if (!isCurrent()) return;
      setCoverCandidates(candidates);
      setCoverPickerGameId(game.id);
      setIsCoverPickerOpen(true);
      setNotice(candidates.length ? "" : "没有找到可信横版候选图");
    } catch (error) {
      if (isCurrent()) setNotice(error instanceof Error ? error.message : "查找横版封面失败");
    } finally {
      if (isCurrent()) setIsFindingCovers(false);
    }
  }

  function retryFailedImage(imagePath: string) {
    imageLoader.current!.retry(imagePath);
  }

  function chooseCover(candidate: CoverCandidate) {
    retryFailedImage(candidate.path);
    setGames((current) =>
      current.map((game) =>
        game.id === coverPickerGameId
          ? { ...game, backgroundPath: candidate.path, updatedAt: nowIso() }
          : game
      )
    );
    setIsCoverPickerOpen(false);
    setNotice("");
  }

  async function moveItemToTrash(collection: "games" | "readingItems", itemId: string) {
    const isCurrent = captureLibraryRequest();
    try {
      const result = await window.galLauncher.moveToTrash(collection, itemId, libraryRevision.current);
      if (!isCurrent()) return false;
      applyLibraryState(result);
      setLastRemovedEntry(result.removedEntry);
      setNotice("已移入资料回收站，可撤销；原文件未删除");
      return true;
    } catch (error) {
      if (isCurrent()) reportSaveError(error);
      return false;
    }
  }
  async function deleteGame(game: Game) {
    if (!confirm(`将「${game.title}」移入资料回收站？不会删除硬盘上的游戏文件，可随时恢复资料。`)) return;
    await moveItemToTrash("games", game.id);
  }
  async function undoRemove() {
    if (!lastRemovedEntry) return;
    const isCurrent = captureLibraryRequest();
    try {
      const result = await window.galLauncher.restoreTrashEntry(lastRemovedEntry.id, libraryRevision.current);
      if (!isCurrent()) return;
      applyLibraryState(result);
      setNotice(result.warning || "已撤销移除，资料与记录已恢复");
    } catch (error) { if (isCurrent()) reportSaveError(error); }
  }

  function startEdit(game: Game) {
    editGeneration.current++;
    setDraft({ ...game, tags: [...game.tags] });
    setIsEditing(true);
  }

  function closeEdit() {
    editGeneration.current++;
    setDraft(null);
    setIsEditing(false);
  }

  function openContextMenu(e: React.MouseEvent, game: Game) {
    e.preventDefault();
    setCtxMenu({ game, x: e.clientX, y: e.clientY });
  }

  function closeContextMenu() {
    setCtxMenu(null);
  }

  function saveDraft() {
    if (!draft) return;
    persistGame(draft);
    closeEdit();
    setNotice("资料已保存");
  }

  async function chooseImage(field: "coverPath" | "backgroundPath") {
    const isCurrent = captureLibraryRequest();
    const requestEdit = editGeneration.current;
    try {
      const imagePath = await window.galLauncher.pickImage();
      if (!isCurrent() || requestEdit !== editGeneration.current || !imagePath || !draft) return;
      retryFailedImage(imagePath);
      setDraft(current => current?.id === draft.id ? { ...current, [field]: imagePath } : current);
    } catch (error) {
      if (isCurrent() && requestEdit === editGeneration.current) setNotice(error instanceof Error ? error.message : "选择图片失败");
    }
  }

  async function importReadingItems(kind: ReadingItemKind) {
    const isCurrent = captureLibraryRequest();
    try {
      const picked = await window.galLauncher.pickReadingItems(kind);
      if (!isCurrent() || !picked.length) return;
      setReadingItems((current) => {
        if (!isCurrent()) return current;
        const existingPaths = new Set(current.map((item) => item.filePath));
        const additions = picked
          .filter((item: PickedReadingItem) => !existingPaths.has(item.filePath))
          .map((item: PickedReadingItem) => ({
            ...item,
            id: crypto.randomUUID(),
            importedAt: new Date().toISOString()
          }));
        const next = [...additions, ...current];
        persistReadingItems(next);
        return next;
      });
    } catch (error) {
      if (isCurrent()) setNotice(error instanceof Error ? error.message : "导入读物失败");
    }
  }

  function saveReadingProgress(itemId: string, page: number, chapter: string, mangaPage?: number, position?: { mangaOffset?: number; location?: string }) {
    setReadingItems((current) => {
      const next = current.map((item) => item.id === itemId
        ? { ...item, lastReadPage: page, lastReadChapter: chapter, ...(Number.isInteger(mangaPage) ? { lastReadMangaPage: mangaPage } : {}), ...(position?.mangaOffset !== undefined ? { lastReadMangaOffset: position.mangaOffset } : {}), ...(position?.location ? { lastReadLocation: position.location } : {}), lastReadAt: new Date().toISOString() }
        : item);
      persistReadingItems(next);
      return next;
    });
  }

  function renameReadingItem(itemId: string, title: string) {
    const nextTitle = title.trim();
    if (!nextTitle) return;
    setReadingItems((current) => {
      const next = current.map((item) => item.id === itemId ? { ...item, title: nextTitle } : item);
      persistReadingItems(next);
      return next;
    });
  }

  function addReadingTime(itemId: string, seconds: number) {
    if (seconds <= 0) return;
    setReadingItems((current) => {
      const next = current.map((item) => item.id === itemId
        ? { ...item, totalReadingSeconds: (item.totalReadingSeconds ?? 0) + seconds, lastReadAt: new Date().toISOString() }
        : item);
      persistReadingItems(next);
      return next;
    });
  }

  async function removeReadingItem(item: ReadingItem) {
    if (!confirm(`将「${item.title}」移入资料回收站？不会删除硬盘上的本地文件，可恢复阅读记录。`)) return false;
    return moveItemToTrash("readingItems", item.id);
  }

  function setReadingCover(itemId: string, coverUrl: string, coverSource: string) {
    setReadingItems((current) => {
      const next = current.map((item) => item.id === itemId ? { ...item, coverUrl, coverSource } : item);
      persistReadingItems(next);
      return next;
    });
  }

  function setReadingLocalCover(itemId: string, coverPath: string) {
    setReadingItems((current) => {
      const next = current.map((item) => item.id === itemId ? { ...item, coverPath, coverUrl: undefined, coverSource: "本地图片" } : item);
      persistReadingItems(next);
      return next;
    });
  }

  const { counts, storedPlaySeconds, runningGames } = useMemo(() => {
    let active = 0, done = 0, storedPlaySeconds = 0;
    const runningGames: Game[] = [];
    for (const game of games) {
      const status = game.status;
      if (status === "进行中") active++;
      else if (status === "已通关") done++;
      storedPlaySeconds += game.totalPlaySeconds ?? 0;
      if (game.currentSessionStartedAt) runningGames.push(game);
    }
    return { counts: { total: games.length, active, done }, storedPlaySeconds, runningGames };
  }, [games]);
  const totalSeconds = useMemo(() => {
    return storedPlaySeconds + runningGames.reduce((sum, game) => sum + getTotalPlaySeconds(game, clockTick) - (game.totalPlaySeconds ?? 0), 0);
  }, [storedPlaySeconds, runningGames, clockTick]);
  const recentGames = useMemo(() => {
    return datedGames
      .filter(entry => entry.hasLastPlayed)
      .sort((a, b) => b.playedAt - a.playedAt)
      .slice(0, 3)
      .map(entry => entry.game);
  }, [datedGames]);
  const popularTags = useMemo(() => {
    const freq: Record<string, number> = {};
    for (const g of games) {
      for (const t of g.tags) {
        if (t) freq[t] = (freq[t] || 0) + 1;
      }
    }
    return Object.entries(freq)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([tag]) => tag);
  }, [games]);

  return {
    games,
    readingItems,
    applyLibraryState,
    getLibraryRevision: () => libraryRevision.current,
    selectedId, setSelectedId,
    query, setQuery,
    statusFilter, setStatusFilter,
    viewMode, setViewMode,
    isEditing,
    isInfoOpen, setIsInfoOpen,
    draft, setDraft,
    notice, setNotice,
    lastRemovedEntry, undoRemove,
    imageCache,
    setVisibleImagePaths,
    coverCandidates,
    isCoverPickerOpen, setIsCoverPickerOpen,
    coverPickerGameId,
    isFindingCovers,
    metadataCandidates,
    candidateGameId,
    isCandidatePickerOpen, setIsCandidatePickerOpen,
    isSearchingMetadata,
    metadataKeyword, setMetadataKeyword,
    clockTick,
    fadingImage,
    tagFilter, setTagFilter,
    ctxMenu,
    shelfRef,
    selected,
    selectedImage,
    usesCoverFallback,
    filteredGames,
    collectionGames,
    remoteImagePaths,
    counts,
    totalSeconds,
    recentGames,
    popularTags,
    persistGame,
    openMetadataCandidates,
    applyMetadataCandidate,
    addGame,
    launch,
    rescanMetadata,
    exportBackup,
    importBackup,
    findCovers,
    chooseCover,
    deleteGame,
    startEdit,
    closeEdit,
    openContextMenu,
    closeContextMenu,
    saveDraft,
    chooseImage
    , importReadingItems
    , saveReadingProgress
    , renameReadingItem
    , addReadingTime
    , removeReadingItem
    , setReadingCover
    , setReadingLocalCover
  };
}

export type LibraryController = ReturnType<typeof useLibrary>;
