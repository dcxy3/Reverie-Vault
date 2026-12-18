import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Archive, Check, ChevronRight, Database, FolderOpen, HardDrive, History, LoaderCircle, MonitorPlay, RefreshCw, RotateCcw, Route, SearchCheck, Settings2, ShieldCheck, Trash2, X } from "lucide-react";
import type { AppSettings, BackupPreview, BackupVersion, LibraryState } from "../types";
import type { LibraryController } from "../useLibrary";
import { useStartupAnimation } from "./StartupExperience";
import { AppDataCleanup } from "./AppDataCleanup";
import "./SettingsCenter.css";

type Tab = "general" | "backups" | "trash" | "paths";
type StorageLocation = { directory: string; defaultDirectory: string; pendingDirectory: string | null; restartRequired: boolean; migrationWarning?: string };
type TrashEntry = { id: string; originalId: string; title: string; kind: "game" | "novel" | "manga"; removedAt: string };
type PathStatus = "missing" | "unavailable" | "wrong-type";
type PathReference = { collection: "games" | "readingItems"; itemId: string; title: string; field: string };
type PathIssue = PathReference & { path: string; status: PathStatus; message: string };
type PathReport = { checked: number; healthy: number; missing: number; unavailable: number; wrongType: number; issues: PathIssue[]; skipped: number; uniquePaths: number };
type PathChange = PathReference & { oldPath: string; newPath: string; exists: boolean; status?: string; applicable: boolean; message?: string };
type MappingPreview = { token: string; revision: string; oldRoot: string; newRoot: string; changes: PathChange[]; applicable: number; checked: number; skipped: number; uniquePaths: number };
type Confirmation =
  | { kind: "migrate"; directory: string }
  | { kind: "backup"; preview: BackupPreview; revision: string }
  | { kind: "purge"; entry: TrashEntry }
  | { kind: "clear-trash" }
  | { kind: "mapping"; preview: MappingPreview };

const VISIBLE_LIMIT = 200;
const TABS = [
  { id: "general", label: "通用", detail: "启动体验与存储位置", icon: Settings2 },
  { id: "backups", label: "备份与恢复", detail: "为资料留一份退路", icon: History },
  { id: "trash", label: "资料回收站", detail: "找回移除的作品", icon: Trash2 },
  { id: "paths", label: "路径检查", detail: "检查与修复本地引用", icon: Route }
] as const;
const FIELD_LABELS: Record<string, string> = { installPath: "安装目录", workingDirectory: "工作目录", executablePath: "启动文件", coverPath: "封面", backgroundPath: "背景图", filePath: "阅读文件 / 目录", coverUrl: "本地封面地址" };
const STATUS_LABELS: Record<string, string> = { missing: "路径缺失", unavailable: "无法访问", "wrong-type": "类型不符", healthy: "可应用" };
const KIND_LABELS = { game: "游戏", novel: "轻小说", manga: "漫画" };
const errorText = (error: unknown) => error instanceof Error ? error.message : "操作未完成，请稍后重试";
const dateText = (value: string) => { const date = new Date(value); return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false }); };
const sizeText = (bytes: number) => bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

function Section({ title, description, icon, children }: { title: string; description?: string; icon?: ReactNode; children: ReactNode }) {
  return <section className="settings-section"><header className="settings-section-heading">{icon}<div><h3>{title}</h3>{description && <p>{description}</p>}</div></header>{children}</section>;
}
function LimitedNotice({ count }: { count: number }) {
  return count > VISIBLE_LIMIT ? <p className="settings-hint">共 {count.toLocaleString()} 项，仅显示前 {VISIBLE_LIMIT} 项；操作仍针对完整结果。</p> : null;
}
function EmptyState({ children }: { children: ReactNode }) {
  return <div className="settings-empty"><ShieldCheck size={26} aria-hidden="true" /><p>{children}</p></div>;
}

export function SettingsCenter({ lib, onClose }: { lib: LibraryController; onClose: () => void }) {
  const api = window.galLauncher;
  const startup = useStartupAnimation();
  const id = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const confirmCancelRef = useRef<HTMLButtonElement>(null);
  const confirmationTrigger = useRef<HTMLElement | null>(null);
  const mounted = useRef(false);
  const busyRef = useRef("");
  const closeCallback = useRef(onClose);
  closeCallback.current = onClose;
  const [tab, setTab] = useState<Tab>("general");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [storage, setStorage] = useState<StorageLocation | null>(null);
  const [targetDirectory, setTargetDirectory] = useState("");
  const [retention, setRetention] = useState("10");
  const [versions, setVersions] = useState<BackupVersion[] | null>(null);
  const [backupPreview, setBackupPreview] = useState<BackupPreview | null>(null);
  const [trash, setTrash] = useState<TrashEntry[] | null>(null);
  const [health, setHealth] = useState<PathReport | null>(null);
  const [oldRoot, setOldRoot] = useState("");
  const [newRoot, setNewRoot] = useState("");
  const [mapping, setMapping] = useState<MappingPreview | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const confirmationRef = useRef(confirmation);
  confirmationRef.current = confirmation;
  const disabled = Boolean(busy);
  const retentionValid = /^\d+$/.test(retention) && Number(retention) >= 3 && Number(retention) <= 50;

  async function run(label: string, action: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = label;
    setBusy(label);
    setError("");
    setStatus("");
    try { await action(); }
    catch (cause) { if (mounted.current) setError(errorText(cause)); }
    finally {
      busyRef.current = "";
      if (mounted.current) setBusy("");
    }
  }
  function updateSettings(value: AppSettings) {
    if (!mounted.current) return;
    setSettings(value);
    setRetention(String(value.backupRetention));
  }
  async function loadGeneral() {
    const [value, location] = await Promise.all([api.getAppSettings(), api.getStorageLocation()]);
    if (!mounted.current) return;
    updateSettings(value);
    setStorage(location);
  }
  async function loadBackups() {
    const [value, entries] = await Promise.all([api.getAppSettings(), api.listBackupVersions()]);
    if (!mounted.current) return;
    updateSettings(value);
    setVersions(entries);
  }
  async function loadTrash() {
    const entries = await api.listTrashEntries();
    if (mounted.current) setTrash(entries);
  }
  function cancelConfirmation() {
    if (busyRef.current) return;
    setConfirmation(null);
    confirmationTrigger.current?.focus();
  }
  function ask(value: Confirmation) {
    if (busyRef.current) return;
    confirmationTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setError("");
    setStatus("");
    setConfirmation(value);
  }
  function changeTab(next: Tab) {
    if (busyRef.current || next === tab) return;
    setTab(next);
    setError("");
    setStatus("");
    setConfirmation(null);
    if (next === "general") void run("加载通用设置", loadGeneral);
    if (next === "backups") void run("加载备份历史", loadBackups);
    if (next === "trash") void run("加载回收站", loadTrash);
  }
  function tabKeys(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    if (busyRef.current) return;
    let next = index;
    if (["ArrowDown", "ArrowRight"].includes(event.key)) next = (index + 1) % TABS.length;
    else if (["ArrowUp", "ArrowLeft"].includes(event.key)) next = (index + TABS.length - 1) % TABS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = TABS.length - 1;
    else return;
    event.preventDefault();
    changeTab(TABS[next].id);
    dialogRef.current?.querySelector<HTMLButtonElement>(`[data-settings-tab="${TABS[next].id}"]`)?.focus();
  }
  function closeAndReload(state: LibraryState) {
    lib.applyLibraryState(state);
    closeCallback.current();
    window.location.reload();
  }

  useEffect(() => {
    mounted.current = true;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusables = () => Array.from(dialogRef.current?.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [tabindex]:not([tabindex='-1'])") ?? [])
      .filter(element => !element.matches(":disabled") && element.getClientRects().length > 0);
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (busyRef.current) return;
        if (confirmationRef.current) {
          setConfirmation(null);
          confirmationTrigger.current?.focus();
        } else closeCallback.current();
      }
      if (event.key === "Tab") {
        const elements = focusables();
        const first = elements[0];
        const last = elements[elements.length - 1];
        if (!first || !last) { event.preventDefault(); dialogRef.current?.focus(); return; }
        if (event.shiftKey && (document.activeElement === first || !elements.includes(document.activeElement as HTMLElement))) {
          event.preventDefault(); last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !elements.includes(document.activeElement as HTMLElement))) {
          event.preventDefault(); first.focus();
        }
      }
    };
    const focusin = (event: FocusEvent) => {
      if (event.target instanceof Node && !dialogRef.current?.contains(event.target)) (focusables()[0] ?? dialogRef.current)?.focus();
    };
    document.addEventListener("keydown", keydown, true);
    document.addEventListener("focusin", focusin);
    closeRef.current?.focus();
    void run("加载通用设置", loadGeneral);
    return () => {
      mounted.current = false;
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", keydown, true);
      document.removeEventListener("focusin", focusin);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
    // Settings is mounted as one lazy modal; refs keep its close/busy handlers current.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!confirmation) return;
    confirmCancelRef.current?.focus();
    confirmCancelRef.current?.scrollIntoView({ block: "nearest" });
  }, [confirmation]);

  async function savePreferences(patch: Partial<Pick<AppSettings, "autoBackupEnabled" | "backupRetention">>) {
    const value = await api.saveAppSettings(patch);
    if (!mounted.current) return;
    updateSettings(value);
    setStatus("备份设置已保存");
  }
  async function createBackup() {
    const created = await api.createBackupVersion();
    if (!mounted.current) return;
    setStatus(created.warning || "已创建资料库快照");
    try {
      const entries = await api.listBackupVersions();
      if (mounted.current) setVersions(entries);
    } catch (cause) { if (mounted.current) setError(`快照已创建，但历史列表刷新失败：${errorText(cause)}`); }
  }
  async function restoreTrash(entry: TrashEntry) {
    const state = await api.restoreTrashEntry(entry.id, lib.getLibraryRevision());
    if (!mounted.current) return;
    lib.applyLibraryState(state);
    setTrash(current => current?.filter(value => value.id !== entry.id) ?? null);
    setMapping(null);
    setHealth(null);
    setStatus(state.warning || `已恢复「${entry.title}」`);
    try { await loadTrash(); }
    catch (cause) { if (mounted.current) setError(`作品已恢复，但回收站刷新失败：${errorText(cause)}`); }
  }
  async function chooseMappingRoot(which: "old" | "new") {
    const selected = await api.pickFolder();
    if (!mounted.current || !selected) return;
    if (which === "old") setOldRoot(selected); else setNewRoot(selected);
    setMapping(null);
    setConfirmation(null);
  }
  async function confirmAction() {
    if (!confirmation) return;
    const selected = confirmation;
    await run(selected.kind === "migrate" ? "迁移应用数据，请勿退出" : "正在处理，请稍候", async () => {
      if (selected.kind === "migrate") {
        await api.relocateAppData(selected.directory, lib.getLibraryRevision());
        if (!mounted.current) return;
        setStorage(current => current ? { ...current, pendingDirectory: selected.directory, restartRequired: true } : current);
        setConfirmation(null);
        setStatus("迁移已完成，应用正在重启；原目录已保留。");
      } else if (selected.kind === "backup") {
        const state = await api.restoreBackupVersion(selected.preview.id, selected.revision);
        if (mounted.current) closeAndReload(state);
      } else if (selected.kind === "purge") {
        const entries = await api.purgeTrashEntry(selected.entry.id);
        if (!mounted.current) return;
        setTrash(entries);
        setConfirmation(null);
        setStatus("回收记录已永久移除，硬盘原文件未被删除。");
      } else if (selected.kind === "clear-trash") {
        const entries = await api.clearTrashEntries();
        if (!mounted.current) return;
        setTrash(entries);
        setConfirmation(null);
        setStatus("回收站已清空，硬盘原文件未被删除。");
      } else {
        const revision = lib.getLibraryRevision();
        if (selected.preview.revision !== revision) throw new Error("资料库已更新，请取消并重新预览路径映射");
        const state = await api.applyLibraryPathMapping(selected.preview.token, revision);
        if (mounted.current) closeAndReload(state);
      }
    });
  }

  const confirmationCopy = confirmation?.kind === "migrate"
    ? { title: "迁移应用数据并重启？", body: `将应用资料、封面与缓存复制到「${confirmation.directory}」。目标必须为空，原目录会保留，不会移动任何游戏或读物原文件。数据较多时可能耗时，请勿中断；成功后应用自动重启。`, button: "确认迁移并重启" }
    : confirmation?.kind === "backup"
      ? { title: "用此快照恢复整个资料库？", body: `快照包含 ${confirmation.preview.gameCount} 个游戏、${confirmation.preview.readingCount} 本读物，将替换当前资料与进度。操作前会创建安全快照，不会修改作品原文件；完成后会刷新界面并关闭旧阅读状态。`, button: "确认恢复并刷新" }
      : confirmation?.kind === "purge"
        ? { title: `永久移除「${confirmation.entry.title}」的回收记录？`, body: "此记录移除后不能再从回收站恢复。只删除回收站中的元数据，不会删除硬盘上的游戏、读物或其他原文件。", button: "永久移除记录" }
        : confirmation?.kind === "clear-trash"
          ? { title: "永久清空资料回收站？", body: `将永久移除当前 ${trash?.length ?? 0} 条回收记录，之后不能从回收站找回。仅清除元数据，不会删除硬盘上的游戏、读物或其他原文件。`, button: "确认清空回收站" }
          : confirmation?.kind === "mapping"
            ? { title: "应用全部可用路径映射？", body: `将更新 ${confirmation.preview.applicable} 处已确认存在且类型正确的路径；缺失、不可访问或类型不符的候选保持不变。操作前会创建安全快照，不会移动真实文件；完成后刷新界面。`, button: "确认应用并刷新" }
            : null;

  const title = TABS.find(value => value.id === tab)!;
  return createPortal(<div className="settings-backdrop" onMouseDown={event => {
    if (event.target === event.currentTarget && !busyRef.current) closeCallback.current();
  }}>
    <div className="settings-center" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-subtitle`} aria-busy={disabled} tabIndex={-1} ref={dialogRef}>
      <header className="settings-topbar"><div className="settings-brand"><span><Settings2 size={20} aria-hidden="true" /></span><div><h1 id={`${id}-title`}>设置</h1><p id={`${id}-subtitle`}>管理资料，让作品安心留在原处</p></div></div><button type="button" className="settings-icon-button" ref={closeRef} disabled={disabled} onClick={() => closeCallback.current()} aria-label="关闭设置" title={disabled ? "请等待当前操作完成" : "关闭设置（Esc）"}><X size={20} /></button></header>
      <div className="settings-body">
        <nav className="settings-nav" role="tablist" aria-label="设置分类" aria-orientation="vertical">{TABS.map((item, index) => <button type="button" key={item.id} id={`${id}-tab-${item.id}`} role="tab" aria-selected={tab === item.id} aria-controls={`${id}-panel-${item.id}`} tabIndex={tab === item.id ? 0 : -1} disabled={disabled} data-settings-tab={item.id} onKeyDown={event => tabKeys(event, index)} onClick={() => changeTab(item.id)}><item.icon size={18} aria-hidden="true" /><span><b>{item.label}</b><small>{item.detail}</small></span><ChevronRight size={14} aria-hidden="true" /></button>)}<div className="settings-nav-note"><ShieldCheck size={17} aria-hidden="true" /><span>仅管理资料与引用<br />不触碰作品原文件</span></div></nav>
        <main className="settings-main" id={`${id}-panel-${tab}`} role="tabpanel" aria-labelledby={`${id}-tab-${tab}`}>
          <div className="settings-page-title"><title.icon size={22} aria-hidden="true" /><div><h2>{title.label}</h2><p>{title.detail}</p></div></div>
          {error && <div className="settings-message is-error" role="alert"><AlertTriangle size={17} aria-hidden="true" /><span>{error}</span></div>}
          {status && <div className="settings-message is-success" role="status"><Check size={17} aria-hidden="true" /><span>{status}</span></div>}
          {confirmation && confirmationCopy && <section className="settings-confirm" role="group" aria-labelledby={`${id}-confirm-title`} aria-describedby={`${id}-confirm-body`}><div><AlertTriangle size={20} aria-hidden="true" /><h3 id={`${id}-confirm-title`}>{confirmationCopy.title}</h3></div><p id={`${id}-confirm-body`}>{confirmationCopy.body}</p><div className="settings-actions"><button type="button" ref={confirmCancelRef} disabled={disabled} onClick={cancelConfirmation}>取消</button><button type="button" className="settings-danger" disabled={disabled} onClick={() => void confirmAction()}>{confirmationCopy.button}</button></div></section>}

          {tab === "general" && <>
            <Section title="启动体验" description="与侧栏的开屏偏好实时同步，下次启动生效。" icon={<MonitorPlay size={19} aria-hidden="true" />}>
              <div className="settings-row"><div><strong>播放开屏动画</strong><p>关闭后直接进入资料库，不加载开屏影片。</p></div><button type="button" className="settings-switch" role="switch" aria-checked={startup.enabled} aria-label="播放开屏动画" disabled={disabled} onClick={() => { try { startup.toggle(); setStatus(startup.enabled ? "开屏动画已关闭" : "开屏动画已开启"); } catch (cause) { setError(errorText(cause)); } }}><span /><small>{startup.enabled ? "已开启" : "已关闭"}</small></button></div>
            </Section>
            <Section title="应用数据与缓存" description="资料库、封面与缓存的存放位置；不是游戏安装目录。" icon={<HardDrive size={19} aria-hidden="true" />}>
              {storage ? <><dl className="settings-locations"><div><dt>当前目录</dt><dd title={storage.directory}>{storage.directory}</dd></div><div><dt>默认目录</dt><dd title={storage.defaultDirectory}>{storage.defaultDirectory}</dd></div>{storage.pendingDirectory && <div><dt>待启用目录</dt><dd>{storage.pendingDirectory}</dd></div>}</dl><div className="settings-actions"><button type="button" disabled={disabled} onClick={() => void run("打开数据目录", async () => { await api.openDataFolder(); })}><FolderOpen size={15} />打开当前目录</button><button type="button" disabled={disabled} onClick={() => void run("刷新存储位置", loadGeneral)}><RefreshCw size={15} />刷新位置</button></div>{storage.migrationWarning && <p className="settings-warning">{storage.migrationWarning}</p>}{storage.restartRequired && <p className="settings-warning">存储位置变更将在重启后生效，请等待应用重新启动。</p>}</> : <div><p className="settings-hint">{disabled ? "正在读取存储位置…" : "无法读取存储位置，请重新加载。"}</p>{!disabled && <div className="settings-actions"><button type="button" onClick={() => void run("重新加载通用设置", loadGeneral)}><RefreshCw size={15} />重新加载</button></div>}</div>}
              <div className="settings-divider" /><label className="settings-label" htmlFor={`${id}-target`}>迁移到新的空目录</label><div className="settings-input-action"><input id={`${id}-target`} value={targetDirectory} readOnly placeholder="请选择一个空文件夹" disabled={disabled} /><button type="button" disabled={disabled || !storage || storage.restartRequired} onClick={() => void run("选择应用数据空目录", async () => { const selected = await api.pickFolder(); if (mounted.current && selected) { setTargetDirectory(selected); setConfirmation(null); } })}><FolderOpen size={15} />选择空目录</button></div>
              <p className="settings-hint">只复制应用资料与缓存，不移动游戏或读物，原目录保留。数据量较大时可能耗时；固定 AppData 位置仅保留一个微小的路径指针。</p><div className="settings-actions"><button type="button" className="settings-primary" disabled={disabled || !storage || storage.restartRequired || !targetDirectory || targetDirectory === storage.directory} onClick={() => ask({ kind: "migrate", directory: targetDirectory })}>迁移数据并重启</button></div>
            </Section>
            <AppDataCleanup getRevision={lib.getLibraryRevision} disabled={disabled} run={run} />
          </>}

          {tab === "backups" && <>
            <Section title="备份策略" icon={<ShieldCheck size={19} aria-hidden="true" />}>
              {settings ? <><div className="settings-row"><div><strong>自动备份资料库</strong><p>普通保存最多每分钟创建一份变更前快照。</p></div><button type="button" className="settings-switch" role="switch" aria-label="自动备份资料库" aria-checked={settings.autoBackupEnabled} disabled={disabled} onClick={() => void run("保存自动备份设置", () => savePreferences({ autoBackupEnabled: !settings.autoBackupEnabled }))}><span /><small>{settings.autoBackupEnabled ? "已开启" : "已关闭"}</small></button></div><div className="settings-row settings-retention"><label htmlFor={`${id}-retention`}><strong>保留最近的快照</strong><p>范围 3–50 份；成功创建新快照后清理更旧的版本。</p></label><div className="settings-input-action"><input id={`${id}-retention`} type="number" inputMode="numeric" min={3} max={50} value={retention} disabled={disabled} aria-invalid={!retentionValid} onChange={event => setRetention(event.target.value)} /><span>份</span><button type="button" disabled={disabled || !retentionValid || Number(retention) === settings.backupRetention} onClick={() => void run("保存备份保留数量", () => savePreferences({ backupRetention: Number(retention) }))}>保存</button></div></div>{settings.backupWarning && <p className="settings-warning">{settings.backupWarning}</p>}<p className="settings-hint">关闭自动备份不会关闭恢复、移除或路径修复前的关键操作安全快照。快照只包含元数据、本地路径与进度，不打包作品文件。</p><div className="settings-path-note"><FolderOpen size={15} /><code>{settings.backupDirectory}</code></div></> : <p className="settings-hint">未能加载备份设置，请刷新重试。</p>}
            </Section>
            <Section title="历史快照" description="先预览内容，再决定是否恢复整个资料库。" icon={<Archive size={19} aria-hidden="true" />}>
              <div className="settings-actions"><button type="button" className="settings-primary" disabled={disabled} onClick={() => void run("创建资料库快照", createBackup)}><Archive size={15} />立即创建快照</button><button type="button" disabled={disabled} onClick={() => void run("刷新备份历史", loadBackups)}><RefreshCw size={15} />刷新</button><button type="button" disabled={disabled} onClick={() => void run("打开备份目录", async () => { await api.openBackupFolder(); })}><FolderOpen size={15} />打开备份目录</button></div>
              {versions && versions.length === 0 && <EmptyState>还没有历史快照。手动创建第一份，让资料多一层保障。</EmptyState>}
              {versions && versions.length > 0 && <><div className="settings-entry-list">{versions.slice(0, VISIBLE_LIMIT).map(entry => <article className={`settings-entry ${backupPreview?.id === entry.id ? "is-selected" : ""}`} key={entry.id}><div><strong>{entry.reason}</strong><p>{dateText(entry.createdAt)}</p><small>{entry.gameCount} 个游戏 · {entry.readingCount} 本读物 · {sizeText(entry.bytes)}</small></div><button type="button" disabled={disabled} onClick={() => void run("预览备份内容", async () => { const preview = await api.previewBackupVersion(entry.id); if (mounted.current) { setBackupPreview(preview); setConfirmation(null); } })}>预览</button></article>)}</div><LimitedNotice count={versions.length} /></>}
              {backupPreview && <div className="settings-preview"><header><div><h4>快照内容</h4><p>{dateText(backupPreview.createdAt)} · {backupPreview.gameCount} 个游戏 / {backupPreview.readingCount} 本读物</p></div><button type="button" disabled={disabled} className="settings-primary" onClick={() => ask({ kind: "backup", preview: backupPreview, revision: lib.getLibraryRevision() })}><RotateCcw size={15} />恢复此版本</button></header><ul className="settings-title-list">{[...backupPreview.games.slice(0, VISIBLE_LIMIT).map(item => ({ ...item, label: "游戏" })), ...backupPreview.readingItems.slice(0, Math.max(0, VISIBLE_LIMIT - backupPreview.games.length)).map(item => ({ ...item, label: KIND_LABELS[item.kind] }))].map((item, index) => <li key={`${item.label}-${item.id}-${index}`}><span>{item.label}</span>{item.title || "未命名作品"}</li>)}</ul>{backupPreview.gameCount + backupPreview.readingCount === 0 && <p className="settings-hint">这是一份空资料库快照。</p>}<LimitedNotice count={backupPreview.gameCount + backupPreview.readingCount} /></div>}
            </Section>
          </>}

          {tab === "trash" && <Section title="已移除的资料" description="作品原文件始终保留。恢复会带回保存的资料、游玩记录或阅读进度。" icon={<Trash2 size={19} aria-hidden="true" />}>
            <div className="settings-actions"><button type="button" disabled={disabled} onClick={() => void run("刷新资料回收站", loadTrash)}><RefreshCw size={15} />刷新列表</button><button type="button" className="settings-danger" disabled={disabled || !trash?.length} onClick={() => ask({ kind: "clear-trash" })}><Trash2 size={15} />清空回收站</button>{trash && <span className="settings-count">{trash.length.toLocaleString()} 条记录</span>}</div>
            {trash?.length === 0 && <EmptyState>回收站是空的。移除的资料会先留在这里。</EmptyState>}
            {trash && trash.length > 0 && <><div className="settings-entry-list">{trash.slice(0, VISIBLE_LIMIT).map(entry => <article className="settings-entry" key={entry.id}><div><strong>{entry.title || "未命名作品"}</strong><p>{KIND_LABELS[entry.kind]} · 移除于 {dateText(entry.removedAt)}</p></div><div className="settings-entry-actions"><button type="button" disabled={disabled} onClick={() => void run("恢复回收站资料", () => restoreTrash(entry))}><RotateCcw size={14} />恢复</button><button type="button" className="settings-danger-quiet" disabled={disabled} onClick={() => ask({ kind: "purge", entry })}>永久移除</button></div></article>)}</div><LimitedNotice count={trash.length} /></>}
            {!trash && !disabled && <p className="settings-hint">未能加载回收记录，请刷新重试。</p>}
          </Section>}

          {tab === "paths" && <>
            <Section title="手动路径健康检查" description="只检查已收录的本地路径，不扫描目录、不递归寻找文件，也不访问远程封面。" icon={<SearchCheck size={19} aria-hidden="true" />}>
              <div className="settings-actions"><button type="button" className="settings-primary" disabled={disabled} onClick={() => void run("检查已收录路径", async () => { const report = await api.inspectLibraryPaths(); if (mounted.current) { setHealth(report); setStatus(`已检查 ${report.checked} 处本地路径引用`); } })}><SearchCheck size={15} />{health ? "重新检查" : "开始检查"}</button></div>
              {health && <><div className="settings-stats">{[["已检查", health.checked], ["正常", health.healthy], ["缺失", health.missing], ["无法访问", health.unavailable], ["类型不符", health.wrongType]].map(([label, count]) => <div key={label}><strong>{count?.toLocaleString()}</strong><span>{label}</span></div>)}</div><p className="settings-hint">按字段引用计数，共检查 {health.uniquePaths} 个不同路径。外接盘或网络共享离线时，请连接后重试；权限异常不会误记为文件缺失。</p>{health.issues.length === 0 ? <EmptyState>已收录的本地路径均可访问，未发现类型问题。</EmptyState> : <><div className="settings-table-wrap"><table className="settings-table"><caption className="settings-sr-only">已收录路径的问题</caption><thead><tr><th>作品 / 字段</th><th>本地路径</th><th>检查结果</th></tr></thead><tbody>{health.issues.slice(0, VISIBLE_LIMIT).map((issue, index) => <tr key={`${issue.collection}-${issue.itemId}-${issue.field}-${index}`}><td><strong>{issue.title || "未命名作品"}</strong><small>{issue.collection === "games" ? "游戏" : "读物"} · {FIELD_LABELS[issue.field] || issue.field}</small></td><td><code>{issue.path}</code></td><td><span className="settings-badge is-warning">{STATUS_LABELS[issue.status] || issue.status}</span><small>{issue.message}</small></td></tr>)}</tbody></table></div><LimitedNotice count={health.issues.length} /></>}</>}
            </Section>
            <Section title="目录映射" description="例如 D:\Games → E:\Games。只修改目录内已收录路径的引用，不搬运真实文件。" icon={<Route size={19} aria-hidden="true" />}>
              <div className="settings-root-grid"><div><label className="settings-label" htmlFor={`${id}-old-root`}>原根目录</label><div className="settings-input-action"><input id={`${id}-old-root`} value={oldRoot} placeholder="D:\Games" disabled={disabled} onChange={event => { setOldRoot(event.target.value); setMapping(null); setConfirmation(null); }} /><button type="button" className="settings-icon-button" disabled={disabled} aria-label="选择原根目录" onClick={() => void run("选择原根目录", () => chooseMappingRoot("old"))}><FolderOpen size={16} /></button></div></div><div><label className="settings-label" htmlFor={`${id}-new-root`}>新根目录</label><div className="settings-input-action"><input id={`${id}-new-root`} value={newRoot} placeholder="E:\Games" disabled={disabled} onChange={event => { setNewRoot(event.target.value); setMapping(null); setConfirmation(null); }} /><button type="button" className="settings-icon-button" disabled={disabled} aria-label="选择新根目录" onClick={() => void run("选择新根目录", () => chooseMappingRoot("new"))}><FolderOpen size={16} /></button></div></div></div>
              <p className="settings-hint">原目录可以离线或已不存在，此时直接输入路径即可。按完整目录边界匹配，Games 不会匹配 Games2；空路径与远程 URL 不会被替换。</p><div className="settings-actions"><button type="button" disabled={disabled || !oldRoot.trim() || !newRoot.trim()} onClick={() => void run("预览目录映射", async () => { const preview = await api.previewLibraryPathMapping(oldRoot.trim(), newRoot.trim()); if (mounted.current) { setMapping(preview); setConfirmation(null); setStatus(`已预览 ${preview.checked} 处更改，其中 ${preview.applicable} 处可应用，尚未写入资料库。`); } })}>预览映射</button>{mapping && <button type="button" className="settings-primary" disabled={disabled || mapping.applicable < 1} onClick={() => ask({ kind: "mapping", preview: mapping })}>应用 {mapping.applicable} 处可用映射</button>}</div>
              {mapping && <><p className="settings-hint">仅应用存在且类型正确的 {mapping.applicable} 处更改。缺失、不可访问或类型错误的候选不会自动应用。</p>{mapping.changes.length === 0 ? <EmptyState>没有已收录路径位于该原根目录内。</EmptyState> : <><div className="settings-table-wrap"><table className="settings-table settings-mapping-table"><caption className="settings-sr-only">目录映射预览，尚未修改资料</caption><thead><tr><th>作品 / 字段</th><th>原路径 → 新路径</th><th>可用性</th></tr></thead><tbody>{mapping.changes.slice(0, VISIBLE_LIMIT).map((change, index) => <tr key={`${change.collection}-${change.itemId}-${change.field}-${index}`}><td><strong>{change.title || "未命名作品"}</strong><small>{FIELD_LABELS[change.field] || change.field}</small></td><td><code className="settings-old-path">{change.oldPath}</code><span className="settings-path-arrow" aria-label="映射到">↓</span><code>{change.newPath}</code></td><td><span className={`settings-badge ${change.applicable && change.exists ? "is-good" : "is-warning"}`}>{change.applicable && change.exists ? "可应用" : STATUS_LABELS[change.status || ""] || "不可应用"}</span>{change.message && <small>{change.message}</small>}</td></tr>)}</tbody></table></div><LimitedNotice count={mapping.changes.length} /></>}</>}
            </Section>
          </>}
        </main>
      </div>
      <footer className="settings-footer"><span role="status" aria-live="polite">{disabled ? <><LoaderCircle size={15} className="settings-spinning" aria-hidden="true" />{busy}…</> : <><Database size={14} aria-hidden="true" />所有变更仅作用于本机资料</>}</span><small>{disabled ? "操作期间请勿关闭设置或退出应用" : "Esc 关闭 · 数据安全优先"}</small></footer>
    </div>
  </div>, document.body);
}

export default SettingsCenter;
