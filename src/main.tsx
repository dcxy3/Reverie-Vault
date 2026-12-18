import React, { useEffect } from "react";
import { createRoot } from "react-dom/client";
import {
  Edit3,
  Gamepad2,
  ImagePlus,
  Play,
  RefreshCw,
  Search,
  Trash2,
  X
} from "lucide-react";
import type { CoverCandidate, GameStatus, MetadataCandidate } from "./types";
import { statuses } from "./utils";
import { useLibrary } from "./useLibrary";
import { SideSheet } from "./components/SideSheet";
import { CinemaLayout } from "./layouts/CinemaLayout";
import { StartupExperience } from "./components/StartupExperience";
import { ResilientImage, useOnlineStatus } from "./network";
import "./styles.css";

const SettingsCenter = React.lazy(() => import("./components/SettingsCenter"));
function SettingsLoading({ onClose, failed = false }: { onClose: () => void; failed?: boolean }) {
  return <div className="settings-loader" role="dialog" aria-modal="true" aria-label="统一设置中心"><div role={failed ? "alert" : "status"}><p>{failed ? "设置组件加载失败，请刷新后重试。" : "正在加载统一设置中心…"}</p><button autoFocus onClick={onClose}>关闭</button>{failed && <button onClick={() => window.location.reload()}>刷新应用</button>}</div></div>;
}
class SettingsBoundary extends React.Component<{ children: React.ReactNode; onClose: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <SettingsLoading failed onClose={this.props.onClose} /> : this.props.children; }
}

const sourceColors: Record<string, string> = {
  "Steam": "#1a9fff",
  "官网": "#4caf50",
  "DLsite": "#00bcd4",
  "VNDB截图": "#5c9ce0",
  "VNDB封面": "#5c9ce0",
  "2DFan": "#3f51b5",
  "量子ACG": "#e91e63",
  "本地文件夹": "#ff9800",
  "当前横版图": "#9c27b0",
  "Bangumi": "#f44336"
};

const cinemaFontHref = "https://fonts.googleapis.com/css2?family=Cinzel:wght@500;600&family=Inter:wght@300;400;500;600&family=Noto+Serif+JP:wght@400;600&display=swap";

function App() {
  const isOnline = useOnlineStatus();
  const lib = useLibrary();
  const [isSettingsOpen, setIsSettingsOpen] = React.useState(false);
  const {
    statusFilter,
    isEditing,
    isInfoOpen, setIsInfoOpen,
    draft, setDraft,
    notice, setNotice,
    imageCache,
    coverCandidates,
    isCoverPickerOpen, setIsCoverPickerOpen,
    isFindingCovers,
    metadataCandidates,
    candidateGameId,
    isCandidatePickerOpen, setIsCandidatePickerOpen,
    isSearchingMetadata,
    metadataKeyword, setMetadataKeyword,
    clockTick,
    ctxMenu,
    selected,
    usesCoverFallback,
    games,
    openMetadataCandidates,
    applyMetadataCandidate,
    launch,
    rescanMetadata,
    findCovers,
    chooseCover,
    deleteGame,
    startEdit,
    closeEdit,
    closeContextMenu,
    saveDraft,
    chooseImage,
    persistGame
  } = lib;

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", "cinema");
    const linkId = "theme-font";
    let link = document.getElementById(linkId) as HTMLLinkElement | null;
    if (!link) {
      link = document.createElement("link");
      link.id = linkId;
      link.rel = "stylesheet";
      document.head.appendChild(link);
    }
    link.href = cinemaFontHref;
  }, []);

  return (
    <div className={`app-shell ${usesCoverFallback ? "cover-fallback-mode" : "keyvisual-mode"} ${isInfoOpen ? "info-open" : ""}`}>
      <CinemaLayout lib={lib} onOpenSettings={() => setIsSettingsOpen(true)} />
      {isSettingsOpen && <SettingsBoundary onClose={() => setIsSettingsOpen(false)}><React.Suspense fallback={<SettingsLoading onClose={() => setIsSettingsOpen(false)} />}><SettingsCenter lib={lib} onClose={() => setIsSettingsOpen(false)} /></React.Suspense></SettingsBoundary>}
      {isInfoOpen && (
        <button
          type="button"
          className="sheet-scrim"
          aria-label="关闭游戏资料"
          onClick={() => setIsInfoOpen(false)}
        />
      )}

      <SideSheet
        game={selected}
        isOpen={isInfoOpen}
        onClose={() => setIsInfoOpen(false)}
        clockTick={clockTick}
        onRescanMetadata={openMetadataCandidates}
        onFindCovers={findCovers}
        onEdit={startEdit}
        onDelete={deleteGame}
        isSearchingMetadata={isSearchingMetadata}
        isFindingCovers={isFindingCovers}
        metadataKeyword={metadataKeyword}
      />

      {isEditing && draft && (
        <div className="modal-backdrop">
          <section className="modal">
            <div className="modal-header">
              <h2>编辑资料</h2>
              <button className="icon-button" onClick={closeEdit}>
                <X size={18} />
              </button>
            </div>

            <div className="form-grid">
              <label>
                标题
                <input value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
              </label>
              <label>
                原名
                <input value={draft.originalTitle} onChange={(event) => setDraft({ ...draft, originalTitle: event.target.value })} />
              </label>
              <label>
                会社
                <input value={draft.developer} onChange={(event) => setDraft({ ...draft, developer: event.target.value })} />
              </label>
              <label>
                发售日期
                <input value={draft.releaseDate} onChange={(event) => setDraft({ ...draft, releaseDate: event.target.value })} placeholder="YYYY-MM-DD" />
              </label>
              <label>
                状态
                <select value={draft.status} onChange={(event) => setDraft({ ...draft, status: event.target.value as GameStatus })}>
                  {statuses.map((status) => (
                    <option key={status}>{status}</option>
                  ))}
                </select>
              </label>
              <label className="full">
                标签
                <input value={draft.tags.join(", ")} onChange={(event) => setDraft({ ...draft, tags: event.target.value.split(/[，,]/).map((item) => item.trim()).filter(Boolean) })} placeholder="纯爱, 悬疑, 汉化" />
              </label>
              <label className="full">
                简介
                <textarea value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
              </label>
              <label className="full">
                启动文件
                <input value={draft.executablePath} onChange={(event) => setDraft({ ...draft, executablePath: event.target.value })} />
              </label>
              <label className="full">
                工作目录
                <input value={draft.workingDirectory} onChange={(event) => setDraft({ ...draft, workingDirectory: event.target.value })} />
              </label>
            </div>

            <div className="asset-row">
              <button onClick={() => chooseImage("coverPath")}>
                <ImagePlus size={18} />
                选择封面
              </button>
              <button onClick={() => chooseImage("backgroundPath")}>
                <ImagePlus size={18} />
                选择背景图
              </button>
            </div>

            <div className="modal-actions">
              <button className="soft-button" onClick={closeEdit}>取消</button>
              <button className="play-button" onClick={saveDraft}>保存</button>
            </div>
          </section>
        </div>
      )}

      {isCoverPickerOpen && (
        <div className="modal-backdrop">
          <section className="modal cover-picker">
            <div className="modal-header">
              <div className="cover-picker-heading">
                <h2>选择横版封面</h2>
                <button
                  type="button"
                  className="soft-button cover-retry-button"
                  disabled={isFindingCovers || !isOnline}
                  title={isOnline ? "重新从全部图片源查找" : "离线模式下不可用"}
                  onClick={() => {
                    const game = games.find((item) => item.id === lib.coverPickerGameId);
                    if (game) void findCovers(game, true);
                  }}
                >
                  <RefreshCw size={15} className={isFindingCovers ? "spin" : ""} />
                  {isFindingCovers ? "寻找中" : "再次寻找"}
                </button>
              </div>
              <button className="icon-button" onClick={() => setIsCoverPickerOpen(false)}>
                <X size={18} />
              </button>
            </div>

            <div className="candidate-grid">
              {isFindingCovers
                ? Array.from({ length: 8 }).map((_, i) => (
                    <div key={i} className="candidate-card skeleton">
                      <div className="candidate-image skeleton-pulse" />
                      <div className="skeleton-line" style={{ width: "60%" }} />
                      <div className="skeleton-line" style={{ width: "40%" }} />
                    </div>
                  ))
                : coverCandidates.map((candidate: CoverCandidate) => (
                    <button key={candidate.id} className="candidate-card" onClick={() => chooseCover(candidate)}>
                      <div className="candidate-image">
                        <ResilientImage src={imageCache[candidate.path]} alt="" fallback={<span className="cover-missing-state"><Gamepad2 size={24} /><b>封面丢失了喵</b></span>} />
                      </div>
                      <span
                        className="source-badge"
                        style={{ "--badge-color": sourceColors[candidate.source] || "#888" } as React.CSSProperties}
                      >
                        {candidate.source}
                      </span>
                      <span>{candidate.width} x {candidate.height}</span>
                      <small>{candidate.reason}</small>
                    </button>
                  ))}
              {!isFindingCovers && coverCandidates.length === 0 && <p className="candidate-empty">{isOnline ? "没有找到符合横版比例的候选图。" : "当前处于离线模式，无法查找在线封面。"}</p>}
            </div>
          </section>
        </div>
      )}

      {isCandidatePickerOpen && (
        <div className="modal-backdrop">
          <section className="modal metadata-picker">
            <div className="modal-header">
              <h2>确认作品资料</h2>
              <button className="icon-button" onClick={() => setIsCandidatePickerOpen(false)}>
                <X size={18} />
              </button>
            </div>
            <div className="metadata-search-row">
              <input value={metadataKeyword} onChange={(event) => setMetadataKeyword(event.target.value)} placeholder="输入标题重新搜索，例如 サクラノ刻 / WHITE ALBUM2" />
              <button className="soft-button" disabled={!isOnline} title={isOnline ? "搜索在线资料" : "离线模式下不可用"} onClick={() => {
                const game = games.find((item) => item.id === candidateGameId);
                if (game) openMetadataCandidates(game, metadataKeyword);
              }}>
                <Search size={18} />
                搜索
              </button>
            </div>
            <div className="metadata-candidate-list">
              {metadataCandidates.map((candidate: MetadataCandidate) => (
                <button key={`${candidate.source}-${candidate.sourceId}`} className="metadata-candidate" onClick={() => applyMetadataCandidate(candidate)}>
                  <div className="metadata-cover">
                    <ResilientImage src={candidate.coverUrl} alt="" fallback={<span className="cover-missing-state"><Gamepad2 size={22} /><b>封面丢失了喵</b></span>} />
                  </div>
                  <div>
                    <strong>{candidate.title}</strong>
                    <span>{candidate.originalTitle || candidate.releaseDate || candidate.sourceId}</span>
                    <small>{candidate.developer || "未知会社"} · 匹配度 {Math.round(candidate.confidence * 100)}%</small>
                    <p>{candidate.descriptionPreview || "暂无简介预览"}</p>
                  </div>
                </button>
              ))}
              {metadataCandidates.length === 0 && <p className="candidate-empty">{isOnline ? "没有找到候选。可以换日文原名、英文名或会社名再搜。" : "当前处于离线模式，本地游戏仍可正常启动。"}</p>}
            </div>
          </section>
        </div>
      )}

      {ctxMenu && (
        <>
          <div className="ctx-backdrop" onClick={closeContextMenu} onContextMenu={(e) => { e.preventDefault(); closeContextMenu(); }} />
          <div className="ctx-menu" style={{ left: ctxMenu.x, top: ctxMenu.y }}>
            <button onClick={() => { launch(ctxMenu.game); closeContextMenu(); }}><Play size={16} /> 启动</button>
            <div className="ctx-divider" />
            <div className="ctx-subheader">修改状态</div>
            {statuses.map((s) => (
              <button key={s} className={ctxMenu.game.status === s ? "ctx-active" : ""} onClick={() => { persistGame({ ...ctxMenu.game, status: s }); closeContextMenu(); }}>
                {ctxMenu.game.status === s ? "✓ " : ""}{s}
              </button>
            ))}
            <div className="ctx-divider" />
            <button onClick={() => { startEdit(ctxMenu.game); closeContextMenu(); }}><Edit3 size={16} /> 编辑</button>
            <button className="ctx-danger" onClick={() => { deleteGame(ctxMenu.game); closeContextMenu(); }}><Trash2 size={16} /> 删除</button>
          </div>
        </>
      )}

      {notice && (
        <div className="toast" role="status" aria-live="polite">
          <button className="toast-message" onClick={() => setNotice("")}>{notice}</button>
          {lib.lastRemovedEntry && <button className="toast-undo" onClick={() => void lib.undoRemove()}>撤销移除</button>}
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <StartupExperience><App /></StartupExperience>
  </React.StrictMode>
);
