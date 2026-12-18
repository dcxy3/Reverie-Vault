export type GameStatus = "想玩" | "未开始" | "进行中" | "已通关" | "搁置";

export interface PlaySession {
  sessionId: string;
  startedAt: string;
  endedAt: string;
  durationSeconds: number;
}

export interface Game {
  id: string;
  title: string;
  originalTitle: string;
  description: string;
  developer: string;
  releaseDate: string;
  installPath: string;
  executablePath: string;
  workingDirectory: string;
  coverPath: string;
  backgroundPath: string;
  status: GameStatus;
  tags: string[];
  rating: number;
  bgmScore?: number;
  bgmScoreCount?: number;
  bgmRank?: number;
  bgmId?: number;
  bgmRatingCheckedAt?: string;
  playCount: number;
  totalPlaySeconds?: number;
  currentSessionId?: string | null;
  currentSessionStartedAt?: string | null;
  lastPlayedAt: string | null;
  createdAt: string;
  updatedAt: string;
  sessions?: PlaySession[];
}

export interface LaunchResult {
  launched: boolean;
  sessionId?: string;
  startedAt?: string;
}

export interface PlaySessionEndedEvent {
  gameId: string;
  sessionId: string;
  startedAt: string;
  endedAt: string;
  durationSeconds: number;
  totalPlaySeconds?: number;
  sessions?: PlaySession[];
}

export interface PickedLaunchFile {
  title: string;
  originalTitle?: string;
  description?: string;
  developer?: string;
  releaseDate?: string;
  coverPath?: string;
  backgroundPath?: string;
  tags?: string[];
  executablePath: string;
  installPath: string;
  workingDirectory: string;
}

export type ReadingItemKind = "novel" | "manga";

export interface ReadingItem {
  id: string;
  title: string;
  kind: ReadingItemKind;
  filePath: string;
  format: string;
  importedAt: string;
  lastReadPage?: number;
  lastReadMangaPage?: number;
  lastReadMangaOffset?: number;
  lastReadLocation?: string;
  lastReadChapter?: string;
  lastReadAt?: string;
  totalReadingSeconds?: number;
  coverUrl?: string;
  coverPath?: string;
  coverSource?: string;
}

export type PickedReadingItem = Omit<ReadingItem, "id" | "importedAt">;

export interface ReadingPosition {
  mangaOffset?: number;
  location?: string;
}

export interface ReadingTextDocument {
  title: string;
  resourceUrl?: string;
  fileName?: string;
  content?: string;
  chapters?: Array<{ title: string; content: string }>;
}

export interface ReadingMangaChapter {
  title: string;
  kind: "pdf" | "images";
  resourceUrl?: string;
  pages?: Array<{ title: string; url: string }>;
}

export interface ReadingMangaDocument {
  title: string;
  chapters: ReadingMangaChapter[];
}

export interface ReadingCoverCandidate {
  id: string;
  title: string;
  source: string;
  imageUrl: string;
  score: number;
  reason: string;
}

export interface CoverCandidate {
  id: string;
  title: string;
  source: string;
  path: string;
  width: number;
  height: number;
  score: number;
  reason: string;
}

export interface MetadataCandidate {
  source: string;
  sourceId: string;
  confidence: number;
  matchedQuery?: string;
  title: string;
  originalTitle: string;
  developer: string;
  releaseDate: string;
  descriptionPreview: string;
  coverUrl: string;
}

export interface LibraryState { games: Game[]; readingItems: ReadingItem[]; revision: string }
export interface AppSettings { autoBackupEnabled: boolean; backupRetention: number; backupDirectory: string; backupWarning: string }
export interface TrashEntry { id: string; originalId: string; title: string; kind: "game" | ReadingItemKind; removedAt: string }
export interface BackupVersion { id: string; createdAt: string; reason: string; gameCount: number; readingCount: number; bytes: number; warning?: string }
export interface BackupPreview extends BackupVersion { games: Array<{ id: string; title: string }>; readingItems: Array<{ id: string; title: string; kind: ReadingItemKind }> }

export type AppCleanupMode = "cache" | "reset";
export interface AppCleanupResult { mode: AppCleanupMode; completedAt: string; deletedFiles: number; deletedBytes: number; warnings: string[]; success: boolean }
export interface AppCleanupInfo { directory: string; cacheItems: string[]; resetItems: string[]; pendingMode: AppCleanupMode | null; lastResult: AppCleanupResult | null }

export interface StorageLocation { directory: string; defaultDirectory: string; pendingDirectory: string | null; restartRequired: boolean; migrationWarning?: string }
export interface LibraryPathIssue { collection: "games" | "readingItems"; itemId: string; title: string; field: string; path: string; status: "missing" | "unavailable" | "wrong-type"; message: string }
export interface LibraryPathReport { checked: number; healthy: number; missing: number; unavailable: number; wrongType: number; issues: LibraryPathIssue[]; skipped: number; uniquePaths: number }
export interface LibraryPathChange { collection: "games" | "readingItems"; itemId: string; title: string; field: string; oldPath: string; newPath: string; exists: boolean; status: "healthy" | "missing" | "unavailable" | "wrong-type"; applicable: boolean; message: string }
export interface LibraryPathMappingPreview { token: string; revision: string; oldRoot: string; newRoot: string; changes: LibraryPathChange[]; applicable: number; checked: number; skipped: number; uniquePaths: number }

export interface LauncherApi {
  getAppCleanupInfo: () => Promise<AppCleanupInfo>;
  requestAppCleanup: (mode: AppCleanupMode, confirmation: string, revision: string) => Promise<AppCleanupInfo>;
  exportAppDataBeforeReset: () => Promise<string>;
  getStorageLocation: () => Promise<StorageLocation>;
  relocateAppData: (newDirectory: string, revision: string) => Promise<StorageLocation>;
  openDataFolder: () => Promise<void>;
  inspectLibraryPaths: () => Promise<LibraryPathReport>;
  previewLibraryPathMapping: (oldRoot: string, newRoot: string) => Promise<LibraryPathMappingPreview>;
  applyLibraryPathMapping: (token: string, revision: string) => Promise<LibraryState>;
  listTrashEntries: () => Promise<TrashEntry[]>;
  moveToTrash: (collection: "games" | "readingItems", itemId: string, revision: string) => Promise<LibraryState & { removedEntry: TrashEntry }>;
  restoreTrashEntry: (id: string, revision: string) => Promise<LibraryState & { warning?: string }>;
  purgeTrashEntry: (id: string) => Promise<TrashEntry[]>;
  clearTrashEntries: () => Promise<TrashEntry[]>;
  loadLibraryState: () => Promise<LibraryState>;
  getAppSettings: () => Promise<AppSettings>;
  saveAppSettings: (patch: Partial<Pick<AppSettings, "autoBackupEnabled" | "backupRetention">>) => Promise<AppSettings>;
  listBackupVersions: () => Promise<BackupVersion[]>;
  createBackupVersion: () => Promise<BackupVersion>;
  previewBackupVersion: (id: string) => Promise<BackupPreview>;
  restoreBackupVersion: (id: string, revision: string) => Promise<LibraryState>;
  openBackupFolder: () => Promise<void>;
  loadLibrary: () => Promise<Game[]>;
  saveLibrary: (games: Game[], revision: string) => Promise<Game[]>;
  loadReadingLibrary: () => Promise<ReadingItem[]>;
  saveReadingLibrary: (items: ReadingItem[], revision: string) => Promise<ReadingItem[]>;
  pickReadingItems: (kind: ReadingItemKind) => Promise<PickedReadingItem[]>;
  readNovel: (item: ReadingItem) => Promise<ReadingTextDocument>;
  readManga: (item: ReadingItem) => Promise<ReadingMangaDocument>;
  releaseReaderResources: () => Promise<void>;
  onReadingContentChanged: (callback: (payload: { itemId: string }) => void) => () => void;
  toggleFullscreen: () => Promise<boolean>;
  openCiallo: () => Promise<void>;
  readCialloAudio: () => Promise<ArrayBuffer>;
  getMusicSession: () => Promise<{ loggedIn: boolean; profile?: MusicProfile }>;
  createMusicQr: () => Promise<{ key: string; qrimg: string }>;
  checkMusicQr: (key: string) => Promise<{ code: number; message: string; loggedIn: boolean; profile?: MusicProfile }>;
  getLikedMusicPlaylist: () => Promise<MusicPlaylist>;
  getMusicSongUrl: (id: string) => Promise<{ url: string; type: string; level: string }>;
  logoutMusic: () => Promise<void>;
  loadLocalMusicLibrary: () => Promise<LocalMusicTrack[]>;
  pickLocalMusicTracks: () => Promise<LocalMusicTrack[]>;
  removeLocalMusicTrack: (id: string) => Promise<LocalMusicTrack[]>;
  readLocalMusicTrack: (id: string) => Promise<{ data: ArrayBuffer; mimeType: string }>;
  onFullscreenChanged: (callback: (payload: { fullscreen: boolean }) => void) => () => void;
  findReadingCoverCandidates: (item: ReadingItem) => Promise<ReadingCoverCandidate[]>;
  exportLibrary: (games: Game[], readingItems: ReadingItem[]) => Promise<string>;
  importLibrary: (revision: string) => Promise<(LibraryState & { version: number }) | null>;
  pickLaunchFile: () => Promise<PickedLaunchFile | null>;
  pickImage: () => Promise<string | null>;
  pickFolder: () => Promise<string | null>;
  rescanMetadata: (game: Game) => Promise<Partial<PickedLaunchFile>>;
  enrichOnlineMetadata: (game: Game) => Promise<Partial<PickedLaunchFile> & { confidence?: number; source?: string; sourceId?: string }>;
  searchMetadataCandidates: (game: Game, keyword?: string) => Promise<MetadataCandidate[]>;
  applyMetadataCandidate: (game: Game, candidate: MetadataCandidate) => Promise<Partial<PickedLaunchFile> & { confidence?: number; source?: string; sourceId?: string }>;
  findCoverCandidates: (game: Game, forceRefresh?: boolean) => Promise<CoverCandidate[]>;
  lookupBangumiRating: (game: Game) => Promise<Partial<Game>>;
  readImageDataUrl: (path: string) => Promise<string>;
  sampleButtonPalette: (path: string) => Promise<{ actionRgb: string; chromeRgb: string } | null>;
  launchGame: (game: Game) => Promise<LaunchResult>;
  onPlaySessionEnded: (callback: (event: PlaySessionEndedEvent) => void) => () => void;
}

export interface MusicProfile {
  userId: string;
  nickname: string;
  avatarUrl: string;
}

export interface MusicTrack {
  id: string;
  name: string;
  artists: string;
  album: string;
  coverUrl: string;
  durationMs: number;
}

export interface LocalMusicTrack {
  id: string;
  title: string;
  format: string;
}

export interface MusicPlaylist {
  id: string;
  name: string;
  coverUrl: string;
  trackCount: number;
  tracks: MusicTrack[];
}

declare global {
  interface Window {
    galLauncher: LauncherApi;
  }
}
