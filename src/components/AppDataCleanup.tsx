import { useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, Archive, Check, Database, LoaderCircle, Trash2 } from "lucide-react";

type CleanupMode = "cache" | "reset";
type CleanupInfo = Awaited<ReturnType<Window["galLauncher"]["getAppCleanupInfo"]>>;
type CleanupConfirmation = { mode: CleanupMode; revision: string };
type AppDataCleanupProps = {
  getRevision: () => string;
  disabled: boolean;
  run: (label: string, action: () => Promise<void>) => Promise<void>;
};

const RESET_CONFIRMATION = "清空应用数据";
const modeText = (mode: CleanupMode) => mode === "cache" ? "缓存清理" : "应用数据重置";
const errorText = (cause: unknown): string => {
  // IPC and cross-realm errors need not inherit this renderer's Error prototype.
  if (cause && typeof cause === "object" && "message" in cause && typeof cause.message === "string" && cause.message.trim()) return cause.message;
  return typeof cause === "string" && cause.trim() ? cause : "操作未完成，请稍后重试";
};
const dateText = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
};
const sizeText = (bytes: number) => {
  if (bytes < 1024) return `${bytes.toLocaleString("zh-CN")} B`;
  const unit = bytes < 1024 ** 2 ? "KB" : bytes < 1024 ** 3 ? "MB" : "GB";
  const divisor = unit === "KB" ? 1024 : unit === "MB" ? 1024 ** 2 : 1024 ** 3;
  return `${(bytes / divisor).toFixed(1)} ${unit}`;
};

export function AppDataCleanup({ getRevision, disabled, run }: AppDataCleanupProps) {
  const api = window.galLauncher;
  const id = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(false);
  const operationRef = useRef(false);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const initialRequestRef = useRef<Promise<CleanupInfo> | null>(null);
  const [info, setInfo] = useState<CleanupInfo | null>(null);
  const [confirmation, setConfirmation] = useState<CleanupConfirmation | null>(null);
  const [typedConfirmation, setTypedConfirmation] = useState("");
  const [localBusy, setLocalBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const blocked = disabled || localBusy || !info || Boolean(info.pendingMode);

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    // One static, read-only request per mount, including React StrictMode effect replay.
    initialRequestRef.current ??= Promise.resolve().then(() => api.getAppCleanupInfo());
    void initialRequestRef.current.then(value => {
      if (active) setInfo(value);
    }).catch(cause => {
      if (active) setError(errorText(cause));
    });
    return () => { active = false; mountedRef.current = false; };
  }, [api]);

  useEffect(() => {
    if (!confirmation) return;
    cancelRef.current?.focus();
    cancelRef.current?.scrollIntoView({ block: "nearest" });
    // SettingsCenter handles Escape on document capture. Intercept on window only
    // while our inline confirmation is open, so Escape cancels rather than closes it.
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (operationRef.current || disabledRef.current) return;
      setConfirmation(null);
      setTypedConfirmation("");
      triggerRef.current?.focus();
    };
    window.addEventListener("keydown", onEscape, true);
    return () => window.removeEventListener("keydown", onEscape, true);
  }, [confirmation]);

  function cancelConfirmation() {
    if (disabledRef.current || operationRef.current) return;
    setConfirmation(null);
    setTypedConfirmation("");
    triggerRef.current?.focus();
  }

  function ask(mode: CleanupMode, trigger: HTMLButtonElement) {
    if (blocked || operationRef.current) return;
    try {
      const revision = getRevision();
      triggerRef.current = trigger;
      setError("");
      setStatus("");
      setTypedConfirmation("");
      setConfirmation({ mode, revision });
    } catch (cause) { setError(errorText(cause)); }
  }

  async function perform(label: string, action: () => Promise<void>) {
    if (disabledRef.current || operationRef.current || !info || info.pendingMode) return;
    // Synchronous guard covers double clicks before the parent's busy prop renders.
    operationRef.current = true;
    setLocalBusy(true);
    setError("");
    setStatus("");
    try {
      await run(label, async () => {
        if (!mountedRef.current) return;
        try { await action(); }
        catch (cause) { if (mountedRef.current) setError(errorText(cause)); }
      });
    } catch (cause) {
      if (mountedRef.current) setError(errorText(cause));
    } finally {
      operationRef.current = false;
      if (mountedRef.current) setLocalBusy(false);
    }
  }

  async function exportBeforeReset() {
    await perform("正在导出重置前资料备份", async () => {
      const path = await api.exportAppDataBeforeReset();
      if (!mountedRef.current || !path) return; // A cancelled save dialog is not success.
      setStatus(`资料备份已导出：${path}。请妥善保留；导出资料不等于保留全部应用状态。`);
    });
  }

  async function confirmCleanup() {
    if (!confirmation || blocked || operationRef.current) return;
    const selected = confirmation;
    if (selected.mode === "reset" && typedConfirmation !== RESET_CONFIRMATION) return;
    await perform(`正在预约${modeText(selected.mode)}并重启`, async () => {
      const value = await api.requestAppCleanup(
        selected.mode,
        selected.mode === "reset" ? RESET_CONFIRMATION : "清理缓存",
        selected.revision
      );
      if (!mountedRef.current) return;
      setInfo(value);
      setConfirmation(null);
      setTypedConfirmation("");
      setStatus(`已预约${modeText(selected.mode)}，应用将自动重启后执行；当前尚未完成清理。重启后可回到此处查看执行结果。`);
    });
  }

  const lastResult = info?.lastResult;

  return <section ref={sectionRef} className="settings-section" aria-labelledby={`${id}-title`} data-app-data-cleanup>
    <header className="settings-section-heading">
      <Database size={18} aria-hidden="true" />
      <div><h3 id={`${id}-title`}>删除应用数据和缓存</h3><p>清理须重启应用后执行。请先结束运行中的游戏；运行游戏时不能执行。</p></div>
    </header>

    {error && <div className="settings-message is-error" role="alert"><AlertTriangle size={17} aria-hidden="true" /><span>{error}</span></div>}
    {status && <div className="settings-message is-success" role="status"><Check size={17} aria-hidden="true" /><span>{status}</span></div>}
    {!info && !error && <p className="settings-hint" role="status"><LoaderCircle size={13} className="settings-spinning" aria-hidden="true" /> 正在读取清理信息……</p>}

    <dl className="settings-locations"><div><dt>当前目录</dt><dd>{info?.directory || "尚未读取"}</dd></div></dl>
    <p className="settings-hint">只作用于当前应用数据目录中的已知清理项目；旧迁移副本和未知文件保留，不会自动删除。自定义保存位置及指向该位置的路径指针保留，不要手动删除路径指针。</p>
    <p className="settings-hint">不会删除游戏、书籍、歌曲或游戏存档的原文件；清空应用数据会删除应用内记录，不等于删除这些原文件。</p>

    {info?.pendingMode && <p className="settings-warning" role="status">已预约{modeText(info.pendingMode)}，等待应用自动重启后执行；当前尚未完成清理，请勿重复操作。重启后可在此查看结果。</p>}

    {lastResult && <div className={`settings-message ${lastResult.success ? "is-success" : "is-error"}`} role={lastResult.success ? "status" : "alert"}>
      {lastResult.success ? <Check size={17} aria-hidden="true" /> : <AlertTriangle size={17} aria-hidden="true" />}
      <div>
        <strong>上次{modeText(lastResult.mode)}：{lastResult.success ? "成功" : "部分失败，请查看警告"}</strong>
        <p>执行时间：{dateText(lastResult.completedAt)}</p>
        <p>已删除 {lastResult.deletedFiles.toLocaleString("zh-CN")} 个文件，{sizeText(lastResult.deletedBytes)}（{lastResult.deletedBytes.toLocaleString("zh-CN")} bytes）。</p>
        {lastResult.warnings.length > 0 && <><p>执行警告：</p><ul className="settings-title-list" aria-label="上次清理警告">{lastResult.warnings.map((warning, index) => <li key={`${index}-${warning}`}>{warning}</li>)}</ul></>}
      </div>
    </div>}

    <section className="settings-preview" aria-labelledby={`${id}-cache-title`}>
      <header><h4 id={`${id}-cache-title`}>缓存清理</h4></header>
      <p className="settings-hint">仅清理网络缓存、代码缓存、渲染缓存、搜索索引、临时文件（temp）及日志；下次使用可能需要重新生成或加载。不清理封面、资料库、游玩 / 阅读进度或音乐登录状态。</p>
      {info && <details className="settings-hint"><summary>查看已知缓存清理项目</summary><ul className="settings-title-list">{info.cacheItems.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul></details>}
      <div className="settings-actions"><button type="button" disabled={blocked || Boolean(confirmation)} onClick={event => ask("cache", event.currentTarget)}>清理缓存</button></div>
    </section>

    <section className="settings-preview" aria-labelledby={`${id}-reset-title`}>
      <header><h4 id={`${id}-reset-title`}><Trash2 size={14} aria-hidden="true" /> 危险操作：清空应用数据</h4></header>
      <p className="settings-warning">将清空当前目录的资料库、游玩 / 阅读进度、全部已知备份、回收站、封面、音乐登录状态、LocalStorage 和应用设置，同时清理已知缓存。原应用数据重置不可撤销，也无法再依赖这些内置备份恢复。</p>
      <p className="settings-hint">请先使用下方按钮，将资料 JSON 备份导出到当前应用数据目录之外并妥善保留。资料导出不是完整应用状态备份，不保证保留设置、登录状态或原有备份。</p>
      {info && <details className="settings-hint"><summary>查看已知数据重置项目</summary><ul className="settings-title-list">{info.resetItems.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul></details>}
      <div className="settings-actions">
        <button type="button" disabled={blocked} onClick={() => void exportBeforeReset()}><Archive size={14} aria-hidden="true" />重置前导出资料备份</button>
        <button type="button" className="settings-danger" disabled={blocked || Boolean(confirmation)} onClick={event => ask("reset", event.currentTarget)}>清空应用数据</button>
      </div>
    </section>

    {confirmation && <div className="settings-confirm" role="group" aria-labelledby={`${id}-confirm-title`} aria-describedby={`${id}-confirm-description`}>
      <div><AlertTriangle size={19} aria-hidden="true" /><h3 id={`${id}-confirm-title`}>{confirmation.mode === "reset" ? "再次确认：永久清空应用数据" : "确认清理缓存"}</h3></div>
      <p id={`${id}-confirm-description`}>{confirmation.mode === "reset"
        ? "此操作不可撤销。请确认已将需要的资料备份导出到当前数据目录之外；当前资料、进度、全部已知内置备份与其他上述应用数据将在自动重启后删除。"
        : "将预约清理上述缓存，自动重启后才开始执行；资料库、进度、封面和登录状态保留。"}</p>
      <p>作用目录：{info?.directory}。两种清理均需重启；运行游戏时不能执行。取消或按 Esc 可退出确认，不会预约清理。</p>
      {confirmation.mode === "reset" && <>
        <label className="settings-label" htmlFor={`${id}-reset-input`}>请输入完全一致的“清空应用数据”以继续（不含引号）</label>
        <div className="settings-input-action"><input
          id={`${id}-reset-input`}
          aria-label="输入清空应用数据确认"
          aria-describedby={`${id}-confirm-description`}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled || localBusy || Boolean(info?.pendingMode)}
          value={typedConfirmation}
          onChange={event => setTypedConfirmation(event.target.value)}
        /></div>
      </>}
      <div className="settings-actions">
        <button type="button" ref={cancelRef} disabled={disabled || localBusy} onClick={cancelConfirmation}>取消</button>
        <button type="button" className="settings-danger" disabled={blocked || (confirmation.mode === "reset" && typedConfirmation !== RESET_CONFIRMATION)} onClick={() => void confirmCleanup()}>
          {confirmation.mode === "reset" ? "确认清空数据并重启" : "确认清理缓存并重启"}
        </button>
      </div>
    </div>}
  </section>;
}
