/**
 * WB「重试会话过户」入口（WB-GAP-1）：dry_run 预览 → 单次确认 → 执行。
 *
 * 为什么需要这个入口：切号命令内已自动过户，但过户失败不回滚切号——后端只把
 * transfer_error 如实报回来，用户此前除了「再切一次号」没有别的补救路径。
 * 命令 transfer_workbuddy_sessions（dry_run 计划 + 执行回执合一）早就在、adapter
 * 也在，缺的只是这条按钮与两段式编排。
 *
 * 后端前置条件（如实告知，不隐藏）：执行时会**完全退出 WorkBuddy**（进程状态未知
 * 时拒绝一切写副作用），事务内只改写本地会话归属（transport='local'，云端红线不碰），
 * 正文抽验后再重启客户端。故确认层必须提醒用户先保存客户端里未提交的内容。
 *
 * 纯接线纪律：本文件只做「预览 → 确认 → 执行 → 回执」，不判断产品、不出现命令名。
 */
import { useCallback, useRef, useState, type ReactNode } from "react";
import { ConfirmDialog } from "../../components/shared/ConfirmDialog";
import { notify } from "../../platform/notify";
import type { WorkBuddyTransferDto } from "../../types/product";
import { safeUiErrorMessage } from "../../utils/safeUiError";

/** 接缝：动作 id + 两条命令 + 通知前缀（登记在 pageAdapters，页面不判断产品）。 */
export interface WbTransferRetrySeam {
  readonly actionId: string;
  readonly preview: () => Promise<WorkBuddyTransferDto>;
  readonly run: () => Promise<WorkBuddyTransferDto>;
  readonly prefix: string;
}

/** 确认层文案（逐条事实，不承诺未发生的事）。 */
export interface TransferConfirmCopy {
  readonly title: string;
  readonly lines: readonly string[];
  readonly confirmLabel: string;
  readonly busyLabel: string;
}

/**
 * 计划 → 确认层文案：只写后端计划里真实给出的数字；云端残留 >0 时明示不随行。
 * 方向口径与后端一致：previous（上一个登录账号）→ current（当前登录账号）。
 */
export function transferConfirmOf(plan: WorkBuddyTransferDto): TransferConfirmCopy {
  const from = plan.previous_label ?? "上一个登录账号";
  const to = plan.current_label || "当前登录账号";
  const cloud = plan.cloud_residual_rows > 0
    ? `「${from}」名下还有 ${plan.cloud_residual_rows} 条云端会话，不随行（不碰云端数据）。`
    : "本次不涉及云端会话。";
  return {
    title: "重试会话过户",
    lines: [
      `将把「${from}」名下的 ${plan.pending_local_rows} 条本地会话过户到「${to}」。`,
      "执行时会先完全退出 WorkBuddy，写库后再重新启动；请先保存客户端里未提交的内容。",
      cloud,
      "只改写本地会话归属，不删除任何会话；过户后当前账号即可看到这些历史。",
    ],
    confirmLabel: "开始过户",
    busyLabel: "过户中…",
  };
}

/** 执行回执 → 一句话（数量与结果，不含内部标识）。 */
export function transferReceiptOf(receipt: WorkBuddyTransferDto, prefix: string): string {
  const updated = receipt.updated_rows ?? 0;
  const verified = receipt.verified_sessions ?? 0;
  const missing = receipt.missing_body_files ?? 0;
  const tail = receipt.restarted === true ? "，客户端已重启" : "";
  const missingText = missing > 0 ? `；其中 ${missing} 条会话正文文件缺失，可到对话库复核` : "";
  return `${prefix}已过户 ${updated} 条本地会话（校验 ${verified} 条）${missingText}${tail}。`;
}

export interface WbTransferRetryInput {
  /** 本产品接缝；undefined = 未登记（动作原样透出，fail-closed）。 */
  readonly seam: WbTransferRetrySeam | undefined;
  /** 过户后重读本机缓存（账号页数据面不变，但库页/总览会变）。 */
  readonly onSettled: () => Promise<void>;
}

export interface WbTransferRetryResult {
  readonly busy: readonly string[];
  readonly handle: (actionId: string) => boolean;
  readonly dialogs: ReactNode;
}

/** 动作状态（工厂与 hook 共用的最小写口）。 */
interface TransferState {
  readonly setPlan: (plan: WorkBuddyTransferDto | null) => void;
  readonly setRunning: (value: boolean) => void;
}

/**
 * 两条动作的纯工厂（零 React 状态声明）：hook 只持 state 与分发表。
 * 抽出来是为了守住单函数 60 行预算（hook 本体只做接线）。
 */
function createTransferActions(deps: { readonly latest: { readonly current: WbTransferRetryInput }; readonly busy: { readonly current: boolean };
  readonly setBusy: (value: boolean) => void; readonly state: TransferState }) {
  /** 预览：无待过户直接给中性提示，不出确认层（点了也只会空跑）。 */
  const preview = async (): Promise<void> => {
    const seam = deps.latest.current.seam;
    if (seam === undefined || deps.busy.current) return;
    deps.setBusy(true);
    try {
      const plan = await seam.preview();
      // 无待过户：直接给中性提示，不出确认层（点了也只会空跑）。
      // 判定用 nothing_to_transfer **或** pending_local_rows=0：真机实测存在「上一个账号只有云端会话」
      // 的形态（计划能出、但没有一条本地会话可过户），此时弹「将过户 0 条」是谎报动作。
      if (plan.nothing_to_transfer || plan.pending_local_rows === 0) {
        notify.info(`${seam.prefix}没有需要过户的历史会话（无上一个登录账号，或待过户为 0）`
          + (plan.cloud_residual_rows > 0 ? `；「${plan.previous_label ?? "上一个登录账号"}」名下的 ${plan.cloud_residual_rows} 条云端会话不随行。` : "。"));
        return;
      }
      deps.state.setPlan(plan);
    } catch (reason: unknown) {
      notify.error(`${seam.prefix}过户预览未完成——${safeUiErrorMessage(reason, "请确认 WorkBuddy 已登录后重试。")}`);
    } finally { deps.setBusy(false); }
  };
  /** 执行：成功才关层（失败保留可重试），成功后重读本机缓存。 */
  const run = async (): Promise<void> => {
    const seam = deps.latest.current.seam;
    if (seam === undefined || deps.busy.current) return;
    deps.setBusy(true);
    deps.state.setRunning(true);
    try {
      const receipt = await seam.run();
      deps.state.setPlan(null);
      notify.success(transferReceiptOf(receipt, seam.prefix));
      await deps.latest.current.onSettled();
    } catch (reason: unknown) {
      notify.error(`${seam.prefix}过户未完成——${safeUiErrorMessage(reason, "请稍后重试。")}`);
    } finally { deps.setBusy(false); deps.state.setRunning(false); }
  };
  return { preview, run };
}

/** 两段式接线：handle 只认本动作 id；预览失败不开确认层（如实报错比降级弹窗诚实）。 */
export function useWbTransferRetry(input: WbTransferRetryInput): WbTransferRetryResult {
  const inputRef = useRef(input);
  inputRef.current = input;
  const [plan, setPlan] = useState<WorkBuddyTransferDto | null>(null);
  const [running, setRunning] = useState(false);
  const busyRef = useRef(false); // 同 tick 重复点击也拦得住
  const actions = useRef(createTransferActions({ latest: inputRef, busy: busyRef, setBusy: (value) => { busyRef.current = value; },
    state: { setPlan, setRunning } }));
  const handle = useCallback((actionId: string): boolean => {
    const seam = inputRef.current.seam;
    if (seam === undefined || actionId !== seam.actionId) return false;
    void actions.current.preview();
    return true;
  }, []);
  const copy = plan === null ? null : transferConfirmOf(plan);
  const dialogs = copy === null ? null : (
    <ConfirmDialog
      title={copy.title} lines={copy.lines} confirmLabel={copy.confirmLabel} busyLabel={copy.busyLabel}
      busy={running} testId="workbuddy-transfer-confirm"
      onCancel={() => { if (!running) setPlan(null); }}
      onConfirm={() => void actions.current.run()}
    />
  );
  return { busy: running ? [input.seam?.actionId ?? ""].filter((id) => id !== "") : [], handle, dialogs };
}
