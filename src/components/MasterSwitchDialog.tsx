import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { CheckCircle2, TriangleAlert } from "lucide-react";
import type {
  MasterAccountSwitchDto,
  MasterSwitchErrorCode,
  MasterSwitchHandoverProgress,
  MasterSwitchProgressEvent,
  MasterSwitchRolledBackEvent,
  MasterSwitchStage,
  MasterSwitchPluginPreviewDto,
  PluginCloudSyncDto,
} from "../types/account_switch";
import { safeUiErrorMessage } from "../utils/safeUiError";
import {
  forceResetMasterCurrentAccount,
  previewMasterSwitchPlugins,
  switchMasterAccount,
} from "../platform/accounts";

/** P7-3 交接进度 → 细目文案（label 为项目名/数据类别，技术 ID 不进主视野）。 */
function handoverProgressText(progress: MasterSwitchHandoverProgress): string {
  const counter = progress.total > 1 ? `（${progress.current}/${progress.total}）` : "";
  switch (progress.phase) {
    case "mapping":
      return `正在整理项目“${progress.label}”的会话${counter}`;
    case "executing":
      return `正在写入${progress.label}${counter}`;
    case "verifying":
      return `正在校验项目“${progress.label}”的会话${counter}`;
  }
}

/** 提取后端原始错误码（invoke 拒绝值为裸字符串码；不映射文案，由弹层分支处理）。 */
function rawErrorCode(reason: unknown): string {
  if (typeof reason === "string") return reason.trim();
  if (reason instanceof Error) return reason.message.trim();
  if (typeof reason === "object" && reason !== null) {
    const candidate = reason as { code?: unknown; message?: unknown };
    const parts = [candidate.code, candidate.message].filter((part): part is string => typeof part === "string");
    if (parts.length > 0) return parts.join(" ").trim();
  }
  return "";
}

/** 切换目标账号（弹层头部展示所需的最小信息）。 */
export interface MasterSwitchTarget {
  readonly profile_id: string;
  /** 展示名（备注名优先）。 */
  readonly display_name: string;
}

interface MasterSwitchDialogProps {
  /** 目标账号；非空即打开弹层并开始切换。 */
  target: MasterSwitchTarget | null;
  /** 切换完成（成功）后通知账号页刷新环境状态与总览。 */
  onFinished: () => Promise<void> | void;
  /** 弹层关闭（完成/取消）时清理目标。 */
  onClose: () => void;
}

/** 切号阶段（Q1.1 顺序）与用户文案；done 是回执不是步骤。 */
const STAGES: ReadonlyArray<{ stage: MasterSwitchStage; label: string }> = [
  { stage: "closing", label: "关闭 TRAE 主库实例" },
  { stage: "backing_up", label: "备份主库数据" },
  { stage: "switching_login", label: "写入目标账号登录态" },
  { stage: "handing_over", label: "转移对话记录到新账号" },
  { stage: "syncing_plugins", label: "同步插件到目标账号" },
  { stage: "restarting", label: "重启 TRAE" },
];

/** 插件同步回执 → 回执行文案；无差异时静默（无事发生即最佳）。 */
function pluginSyncNote(sync: PluginCloudSyncDto): string {
  if (sync.aborted) {
    return " · 插件未能同步，可在 TRAE 插件市场重新安装";
  }
  if (sync.failed > 0) {
    return ` · 插件同步新增 ${sync.installed} 项、移除 ${sync.removed} 项，${sync.failed} 项失败，可在插件市场处理`;
  }
  if (sync.installed > 0 || sync.removed > 0) {
    return ` · 插件已同步（新增 ${sync.installed} 项、移除 ${sync.removed} 项）`;
  }
  return "";
}

/** 错误码 → 用户文案（独立分支文案；busy 由弹层分支处理，不在此列）。 */
const ERROR_COPY: Record<MasterSwitchErrorCode, string> = {
  master_switch_busy: "主库正在生成回复，暂不能切换。",
  master_switch_db_missing: "主库尚未启动登录过：请先在本页启动主库并在 TRAE 内登录一次。",
  master_login_missing: "主库内没有登录凭据：请先启动主库并登录一次。",
  // 2026-11-27 文案修正：融合版切号已无 E1 存档移植路径（switch_login_identity_fused
  // 不消费 donor_dir），"本地存档均未通过"是 Work 时代遗留表述，已删除。
  // 真实原因通常是登录代次（.fused 容器）的 access token 过期——工具会每
  // 6 小时自动续期；仍失败说明签到通道凭据也失效，需重新登录。
  switch_donor_login_missing: "目标账号的登录凭据已过期，暂时无法切换。工具会自动续期（每 6 小时一次），请稍后重试；若持续失败，请在账号页重新登录该账号。",
  switch_same_account: "目标账号已是主库当前登录账号，无需切换。",
  master_switch_conflict: "目标账号名下存在同名项目的非空记录，需要人工决策：请先在 TRAE 中核对该项目后再试。",
  master_switch_close_failed: "关闭主库实例失败，请稍后重试。",
  master_switch_backup_failed: "主库数据备份失败，切换已中止（主库数据未受影响）。",
  switch_verify_failed: "登录信息写入后校验失败，切换已中止；主库数据备份已保留。",
  master_switch_committed_needs_attention: "账号与对话记录已切换，但写后校验未通过，主库尚未自动启动。请保留切换前备份，不要重复切换；检查数据后再启动主库。",
  master_switch_commit_outcome_unknown: "账号登录信息已切换，但对话记录提交结果无法确认，主库尚未自动启动。请保留备份并检查主库状态，不要重复切换。",
  master_switch_db_open_failed: "主库数据库暂时无法打开（可能仍在写入），请稍后重试。",
  master_switch_rollback_failed: "切换失败，且自动还原未完成：请使用切换前的备份恢复主库数据。",
  switch_auth_failed: "账号登录状态切换失败，已中止。",
  master_switch_join_failed: "切换任务异常结束，请稍后重试。",
  trae_real_mode_required: "当前为演示模式，切换账号需要真实模式。",
  source_key_unavailable: "本机密钥暂不可用，请稍后重试。",
  checkin_registry_invalid: "账号注册表读取失败，请重启应用后重试。",
  trae_profile_invalid: "目标账号档案不存在，请刷新账号页后重试。",
  environment_registry_invalid: "环境档案写入失败，请重启应用后重试。",
};

type DialogPhase =
  | { kind: "previewing" }
  | { kind: "confirm"; preview: MasterSwitchPluginPreviewDto }
  | { kind: "running"; stage: MasterSwitchStage }
  | { kind: "busy" }
  | { kind: "done"; receipt: MasterAccountSwitchDto; refreshFailed: boolean }
  | { kind: "failed"; message: string; code?: string };

/**
 * 主库切号进度弹层（P5-2，消费 P5-1 的 master-switch-progress 事件）：
 * 插件差异预检（ADR-0026：仅差异含移除时单次确认，纯新增静默直过）
 * → 五步进度 → 完成回执；`master_switch_busy` 走「等待完成 / 强制切换」
 * 分支（Q1.2）。
 */
export function MasterSwitchDialog({ target, onFinished, onClose }: MasterSwitchDialogProps) {
  const [phase, setPhase] = useState<DialogPhase>({ kind: "previewing" });
  // P7-3 交接细粒度进度（仅 handing_over 阶段显示；进入其他阶段自动隐藏）。
  const [handoverProgress, setHandoverProgress] = useState<MasterSwitchHandoverProgress | null>(null);
  // G18：强制重置是死锁兜底，必须在弹层内完成一次明确确认。
  const [forceResetConfirm, setForceResetConfirm] = useState(false);
  // busy 分支记忆目标（强制切换时无需上层重新传参）。
  const busyTargetRef = useRef<MasterSwitchTarget | null>(null);
  // 已发起预检的 profile：防止 onFinished 身份变化引起 startSwitch 重建后重复 invoke。
  const startedForRef = useRef<string | null>(null);
  // P7-2 回滚标记：后端在 invoke 拒绝前发 rolled-back 事件（事件先到、
  // 错误后到），失败文案据此附「已自动还原，可安全重试」。
  const rolledBackRef = useRef(false);

  useEffect(() => {
    if (!target) startedForRef.current = null;
  }, [target]);

  const startSwitch = useCallback(async (next: MasterSwitchTarget, force: boolean) => {
    setPhase({ kind: "running", stage: "closing" });
    rolledBackRef.current = false;
    setHandoverProgress(null);
    try {
      const receipt = await switchMasterAccount({
        profileId: next.profile_id,
        force,
      });
      setPhase({ kind: "done", receipt, refreshFailed: false });
      try {
        await onFinished();
      } catch {
        setPhase((current) => current.kind === "done" ? { ...current, refreshFailed: true } : current);
      }
    } catch (reason: unknown) {
      const code = rawErrorCode(reason);
      if (code === "master_switch_busy") {
        busyTargetRef.current = next;
        setPhase({ kind: "busy" });
      } else {
        const base = (code && code in ERROR_COPY ? ERROR_COPY[code as MasterSwitchErrorCode] : null)
          ?? safeUiErrorMessage(reason, "切换未完成，请稍后重试。");
        const copy = rolledBackRef.current
          ? `${base}主库已自动还原到切换前的登录状态，可安全重试。`
          : base;
        setPhase({ kind: "failed", message: copy, code });
      }
    }
  }, [onFinished]);

  // 插件差异预检（fail-soft）：纯新增或无差异 → 静默直过切号（对账在后端
  // 静默应用，ADR-0026 决策 3）；仅当差异含移除时弹一次移除确认。
  const runPreview = useCallback(async (next: MasterSwitchTarget) => {
    setPhase({ kind: "previewing" });
    try {
      const preview = await previewMasterSwitchPlugins({
        profileId: next.profile_id,
      });
      if (!preview.aborted && preview.remove_names.length > 0) {
        setPhase({ kind: "confirm", preview });
        return;
      }
    } catch {
      // 预检失败不阻断切号（与执行侧 fail-soft 语义一致）。
    }
    void startSwitch(next, false);
  }, [startSwitch]);

  // 目标账号变化即开始一次切换（上层通过传入新 target 触发）。
  useEffect(() => {
    if (target && startedForRef.current !== target.profile_id) {
      startedForRef.current = target.profile_id;
      void runPreview(target);
    }
  }, [target, runPreview]);

  // 监听后端六阶段进度事件（done 只用于把进度条推满，回执以 invoke 返回为准）。
  useEffect(() => {
    if (!target) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void listen<MasterSwitchProgressEvent>("master-switch-progress", (event) => {
      const payload = event.payload;
      if (payload.profile_id !== target.profile_id) return;
      // P7-3：交接明细进度随 handing_over 事件携带，进入其他阶段即清空。
      setHandoverProgress(payload.stage === "handing_over" ? (payload.progress ?? null) : null);
      setPhase((current) => current.kind === "running" ? { kind: "running", stage: payload.stage } : current);
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    }).catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [target]);

  // P7-2 回滚结果事件：仅记录标记（事件先于 invoke 拒绝到达），
  // 失败文案在 startSwitch 的 catch 分支读取拼装。
  useEffect(() => {
    if (!target) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void listen<MasterSwitchRolledBackEvent>("master-switch-rolled-back", (event) => {
      if (event.payload.profile_id !== target.profile_id) return;
      rolledBackRef.current = event.payload.rolled_back;
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    }).catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [target]);

  if (!target) return null;

  // done 事件先于回执到达时，五步全部置完成（stageIndex = 步数）。
  const allDone = phase.kind === "done" || (phase.kind === "running" && phase.stage === "done");
  const stageIndex = allDone
    ? STAGES.length
    : phase.kind === "running"
      ? Math.max(0, STAGES.findIndex((item) => item.stage === phase.stage))
      : 0;
  const progressPercent = allDone ? 100 : Math.round((stageIndex + 1) / STAGES.length * 100);
  const displayName = (phase.kind === "busy" ? busyTargetRef.current?.display_name : null) ?? target.display_name;
  const doneWarnings = phase.kind === "done"
    ? [
        phase.receipt.current_profile_saved ? null : "应用未能记住当前账号；请刷新账号页，问题持续时重启应用。",
        phase.receipt.relaunch_outcome === "failed" ? "账号已切换，但 TRAE 未能自动启动，请手动启动 TRAE。" : null,
        phase.refreshFailed ? "账号页刷新失败，请稍后手动刷新。" : null,
      ].filter((warning): warning is string => warning !== null)
    : [];
  const forceResetAvailable = phase.kind === "failed"
    && ["master_login_missing", "switch_auth_failed", "switch_verify_failed"].includes(phase.code ?? "");

  const handleClose = () => {
    busyTargetRef.current = null;
    setForceResetConfirm(false);
    onClose();
  };

  const handleForceReset = async () => {
    try {
      await forceResetMasterCurrentAccount({ profileId: target.profile_id });
      onClose();
    } catch (reason: unknown) {
      setForceResetConfirm(false);
      setPhase({
        kind: "failed",
        message: safeUiErrorMessage(reason, "强制重置未完成，请先关闭主库后重试。"),
      });
    }
  };

  return (
    <div className="switch-veil" role="presentation" onClick={(event) => {
      // 运行中不允许点遮罩中断（后端事务已开）；完成/失败/忙时可点遮罩关闭。
      if (event.target === event.currentTarget && phase.kind !== "running") handleClose();
    }}>
      <div className="switch-dialog" role="dialog" aria-modal="true" aria-label="正在切换账号" data-testid="master-switch-dialog">
        <div className="switch-dialog__title">正在切换账号</div>
        <div className="switch-dialog__target">
          <span className="switch-dialog__avatar" aria-hidden="true">{displayName.slice(0, 1)}</span>
          <div>
            <div className="switch-dialog__target-name" data-testid="master-switch-target">{displayName}</div>
            <div className="switch-dialog__target-meta">全部对话记录保留 · 自动完成转移</div>
          </div>
        </div>

        {phase.kind === "busy" ? (
          <>
            <div className="switch-dialog__notice">
              <TriangleAlert size={18} aria-hidden="true" />
              <div>
                <strong>TRAE 正在生成回复</strong>
                <p>当前会话的回复尚未完成。强制切换会中断本轮回复——已生成的内容将保留为不完整轮次，随主库记录一起转移。</p>
              </div>
            </div>
            <div className="switch-dialog__actions">
              <button className="btn" type="button" onClick={handleClose} data-testid="master-switch-wait">等待完成</button>
              <button
                className="btn btn--danger"
                type="button"
                onClick={() => {
                  const next = busyTargetRef.current;
                  busyTargetRef.current = null;
                  if (next) void startSwitch(next, true);
                }}
                data-testid="master-switch-force"
              >
                强制切换
              </button>
            </div>
          </>
        ) : phase.kind === "failed" ? (
          <>
            <div className="switch-dialog__notice switch-dialog__notice--danger" role="alert">
              <TriangleAlert size={18} aria-hidden="true" />
              <p>{phase.message}</p>
            </div>
            {forceResetAvailable && !forceResetConfirm && (
              <button
                className="btn btn--danger"
                type="button"
                onClick={() => setForceResetConfirm(true)}
                data-testid="master-switch-force-reset"
              >
                强制重置为此账号
              </button>
            )}
            {forceResetAvailable && forceResetConfirm && (
              <div className="switch-dialog__notice switch-dialog__notice--danger" data-testid="master-switch-force-reset-confirm">
                <div>
                  <strong>确认强制重置？</strong>
                  <p>这只会纠正工具记录，不会修复 TRAE 登录数据；完成后仍需在 TRAE 内重新登录。</p>
                  <div className="switch-dialog__actions">
                    <button className="btn" type="button" onClick={() => setForceResetConfirm(false)}>
                      取消
                    </button>
                    <button
                      className="btn btn--danger"
                      type="button"
                      onClick={() => void handleForceReset()}
                      data-testid="master-switch-force-reset-confirm-action"
                    >
                      确认重置
                    </button>
                  </div>
                </div>
              </div>
            )}
            <div className="switch-dialog__actions">
              <button className="btn" type="button" onClick={handleClose}>关闭</button>
            </div>
          </>
        ) : phase.kind === "confirm" ? (
          <>
            <div className="switch-dialog__notice">
              <TriangleAlert size={18} aria-hidden="true" />
              <div>
                <strong>切换将移除部分插件</strong>
                <p>
                  切换后{displayName}的插件将与当前账号一致
                  {phase.preview.install_names.length > 0 && `（新装 ${phase.preview.install_names.length} 个）`}
                  ，以下 {phase.preview.remove_names.length} 个插件将从该账号卸载。
                </p>
              </div>
            </div>
            <ul className="switch-dialog__diff" data-testid="master-switch-plugin-diff">
              {phase.preview.remove_names.map((name) => (
                <li key={`remove-${name}`} className="switch-dialog__diff-item switch-dialog__diff-item--remove">− {name}</li>
              ))}
            </ul>
            <div className="switch-dialog__actions">
              <button
                className="btn"
                type="button"
                onClick={handleClose}
                data-testid="master-switch-cancel"
              >
                取消切换
              </button>
              <button
                className="btn btn--primary"
                type="button"
                onClick={() => void startSwitch(target, false)}
                data-testid="master-switch-confirm-removal"
              >
                继续切换
              </button>
            </div>
          </>
        ) : (
          <>
            {phase.kind === "previewing" && (
              <div className="switch-dialog__prepare">正在核对两账号的插件差异…</div>
            )}
            {phase.kind === "done" && (
              <div className="switch-dialog__done" role="status">
                <CheckCircle2 size={18} aria-hidden="true" />
                <span>
                  已切换到 {displayName}：保留项目 {phase.receipt.transferred_projects} 个 · 转移会话 {phase.receipt.switched_sessions} 个
                  {pluginSyncNote(phase.receipt.plugin_sync)}
                </span>
              </div>
            )}
            {doneWarnings.length > 0 && (
              <div className="switch-dialog__notice switch-dialog__notice--danger" role="alert">
                <TriangleAlert size={18} aria-hidden="true" />
                <p>{doneWarnings.join(" ")}</p>
              </div>
            )}
            <div className="switch-dialog__bar" aria-hidden="true">
              <div className="switch-dialog__bar-fill" style={{ width: `${progressPercent}%` }} />
            </div>
            <ol className="switch-dialog__steps">
              {STAGES.map((item, index) => {
                const restartFailed = phase.kind === "done"
                  && item.stage === "restarting"
                  && phase.receipt.relaunch_outcome === "failed";
                const state = restartFailed ? "failed"
                  : phase.kind === "done" || index < stageIndex ? "done"
                  : phase.kind === "running" && index === stageIndex ? "run" : "idle";
                return (
                  <li key={item.stage} className={`switch-step switch-step--${state}`} data-stage={item.stage}>
                    <span className="switch-step__icon" aria-hidden="true">
                      {state === "done" ? <CheckCircle2 size={16} />
                        : state === "failed" ? <TriangleAlert size={16} />
                          : <span className="switch-step__ring" />}
                    </span>
                    <span className="switch-step__label">{item.label}</span>
                  </li>
                );
              })}
            </ol>
            {phase.kind === "running" && phase.stage === "handing_over" && handoverProgress && (
              <div className="switch-dialog__subprogress" data-testid="master-switch-handover-progress">
                {handoverProgressText(handoverProgress)}
              </div>
            )}
            <div className="switch-dialog__actions">
              {phase.kind === "done" && (
                <button className="btn btn--primary" type="button" onClick={handleClose} data-testid="master-switch-close">完成</button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
