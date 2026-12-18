const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("galLauncher", {
  getAppCleanupInfo: () => ipcRenderer.invoke("cleanup:getInfo"),
  requestAppCleanup: (mode, confirmation, revision) => ipcRenderer.invoke("cleanup:request", mode, confirmation, revision),
  exportAppDataBeforeReset: () => ipcRenderer.invoke("cleanup:exportBackup"),
  getStorageLocation: () => ipcRenderer.invoke("storage:get"),
  relocateAppData: (newDirectory, revision) => ipcRenderer.invoke("storage:relocate", newDirectory, revision),
  openDataFolder: () => ipcRenderer.invoke("storage:openFolder"),
  inspectLibraryPaths: () => ipcRenderer.invoke("paths:inspect"),
  previewLibraryPathMapping: (oldRoot, newRoot) => ipcRenderer.invoke("paths:preview", oldRoot, newRoot),
  applyLibraryPathMapping: (token, revision) => ipcRenderer.invoke("paths:apply", token, revision),
  listTrashEntries: () => ipcRenderer.invoke("trash:list"),
  moveToTrash: (collection, itemId, revision) => ipcRenderer.invoke("trash:move", collection, itemId, revision),
  restoreTrashEntry: (id, revision) => ipcRenderer.invoke("trash:restore", id, revision),
  purgeTrashEntry: (id) => ipcRenderer.invoke("trash:purge", id),
  clearTrashEntries: () => ipcRenderer.invoke("trash:clear"),
  loadLibraryState: () => ipcRenderer.invoke("library:loadState"),
  getAppSettings: () => ipcRenderer.invoke("settings:get"),
  saveAppSettings: (patch) => ipcRenderer.invoke("settings:save", patch),
  listBackupVersions: () => ipcRenderer.invoke("backup:list"),
  createBackupVersion: () => ipcRenderer.invoke("backup:create"),
  previewBackupVersion: (id) => ipcRenderer.invoke("backup:preview", id),
  restoreBackupVersion: (id, revision) => ipcRenderer.invoke("backup:restore", id, revision),
  openBackupFolder: () => ipcRenderer.invoke("backup:openFolder"),
  loadReadingLibrary: () => ipcRenderer.invoke("reader:load"),
  saveReadingLibrary: (items, revision) => ipcRenderer.invoke("reader:save", items, revision),
  pickReadingItems: (kind) => ipcRenderer.invoke("dialog:pickReadingItems", kind),
  readNovel: (item) => ipcRenderer.invoke("reader:readNovel", item),
  readManga: (item) => ipcRenderer.invoke("reader:readManga", item),
  releaseReaderResources: () => ipcRenderer.invoke("reader:releaseResources"),
  onReadingContentChanged: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("reader:contentChanged", listener);
    return () => ipcRenderer.removeListener("reader:contentChanged", listener);
  },
  toggleFullscreen: () => ipcRenderer.invoke("window:toggleFullscreen"),
  openCiallo: () => ipcRenderer.invoke("window:openCiallo"),
  readCialloAudio: () => ipcRenderer.invoke("window:readCialloAudio"),
  getMusicSession: () => ipcRenderer.invoke("music:getSession"),
  createMusicQr: () => ipcRenderer.invoke("music:createQr"),
  checkMusicQr: (key) => ipcRenderer.invoke("music:checkQr", key),
  getLikedMusicPlaylist: () => ipcRenderer.invoke("music:getLikedPlaylist"),
  getMusicSongUrl: (id) => ipcRenderer.invoke("music:getSongUrl", id),
  logoutMusic: () => ipcRenderer.invoke("music:logout"),
  loadLocalMusicLibrary: () => ipcRenderer.invoke("music:loadLocalLibrary"),
  pickLocalMusicTracks: () => ipcRenderer.invoke("music:pickLocalTracks"),
  removeLocalMusicTrack: (id) => ipcRenderer.invoke("music:removeLocalTrack", id),
  readLocalMusicTrack: (id) => ipcRenderer.invoke("music:readLocalTrack", id),
  onFullscreenChanged: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("window:fullscreenChanged", listener);
    return () => ipcRenderer.removeListener("window:fullscreenChanged", listener);
  },
  findReadingCoverCandidates: (item) => ipcRenderer.invoke("reader:findCoverCandidates", item),
  loadLibrary: () => ipcRenderer.invoke("library:load"),
  saveLibrary: (games, revision) => ipcRenderer.invoke("library:save", games, revision),
  pickLaunchFile: () => ipcRenderer.invoke("dialog:pickLaunchFile"),
  exportLibrary: (games, readingItems) => ipcRenderer.invoke("library:export", games, readingItems),
  importLibrary: (revision) => ipcRenderer.invoke("library:import", revision),
  pickImage: () => ipcRenderer.invoke("dialog:pickImage"),
  pickFolder: () => ipcRenderer.invoke("dialog:pickFolder"),
  rescanMetadata: (game) => ipcRenderer.invoke("game:rescanMetadata", game),
  enrichOnlineMetadata: (game) => ipcRenderer.invoke("game:enrichOnlineMetadata", game),
  searchMetadataCandidates: (game, keyword) => ipcRenderer.invoke("game:searchMetadataCandidates", game, keyword),
  applyMetadataCandidate: (game, candidate) => ipcRenderer.invoke("game:applyMetadataCandidate", game, candidate),
  findCoverCandidates: (game, forceRefresh = false) => ipcRenderer.invoke("game:findCoverCandidates", game, forceRefresh),
  lookupBangumiRating: (game) => ipcRenderer.invoke("game:lookupBangumiRating", game),
  readImageDataUrl: (path) => ipcRenderer.invoke("image:readDataUrl", path),
  sampleButtonPalette: (path) => ipcRenderer.invoke("image:sampleButtonPalette", path),
  launchGame: (game) => ipcRenderer.invoke("game:launch", game),
  onPlaySessionEnded: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("game:sessionEnded", listener);
    return () => ipcRenderer.removeListener("game:sessionEnded", listener);
  }
});
