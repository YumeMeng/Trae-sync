import { useCallback, useRef, useState } from "react";
import { notify, type NotifyIssue } from "../../../platform/notify";
import type { CredentialRefreshEntryDto } from "../../../types/account_switch";
import { safeUiErrorMessage } from "../../../utils/safeUiError";

/**
 * 刷新登录凭据的二次确认编排（P4c-6c-1 接线补齐）。
 *
 * 契约逐字沿用旧 AccountCenterTrae（L680-729）：入口只开弹层，确认后才执行；
 * 执行体逐个向服务端换发并写回本机登录信息，结果走 notify.summary 汇总
 * （成功数 + 异常逐条「名称：原因」），失败走 notify.error。命令由调用方注入，
 * 本 hook 不 import platform/accounts，也不判断产品。
 *
 * P1-5 增「单账号单条回执」路径（single）：WB 的续期命令只作用于当前登录账号，
 * 回执是单条三档（成功 / 仍充裕未轮换 / 失败），压不进逐账号 refreshed/error_code
 * 两态——压进去就会把「仍充裕」谎报成失败、把「未轮换」谎报成已更新。
 */

/** 刷新目标（确认后要换发的账号）：id + 展示名（摘要里的名称优先用备注名）。 */
export interface CredentialRefreshTarget {
  readonly profileId: string;
  readonly displayName: string;
  /** 服务端账号 uid（WB 单账号命令按它核对回执里真正被刷新的账号）；缺省 = 本产品不按 uid 定位。 */
  readonly accountId?: string;
}

/** 单账号回执的通知语气与文案（由接缝给，hook 只负责发）。 */
export interface CredentialRefreshNotice {
  readonly tone: "success" | "info" | "error";
  readonly text: string;
}

/** 单账号「单条回执」路径（P1-5 WB）：命令只作用于当前登录账号，回执含「仍充裕未轮换」中性档。 */
export interface CredentialRefreshSingle {
  /** 执行命令并把回执翻译成通知（含账号名；文案归接缝，hook 不发明产品说法）。 */
  readonly run: (target: CredentialRefreshTarget) => Promise<CredentialRefreshNotice>;
  /** 失败文案（带账号名）：命令抛错时由接缝拼完整句子。 */
  readonly failure: (accountName: string, reason: unknown) => string;
}

export interface CredentialRefreshInput {
  /** 换发命令；与 single 同时缺省 = 本产品/本面不提供该入口（fail-closed，不执行也不开弹层）。 */
  readonly refresh?: (profileIds: readonly string[]) => Promise<readonly CredentialRefreshEntryDto[]>;
  /** 单账号单条回执路径（P1-5）：命令只作用于当前登录账号的产品用它替代 refresh。 */
  readonly single?: CredentialRefreshSingle;
  /** 目标解析（确认时才取，保证用最新快照）；空数组即无事可做。 */
  readonly targets?: () => readonly CredentialRefreshTarget[];
  /** 成功后重读本机缓存（不联网）。 */
  readonly onRefreshed?: () => Promise<void>;
  /** 批次开始（确认通过、命令即将发出）：旧实现在此清本链残进度（L692）。 */
  readonly onStarted?: () => void;
  /** 批次收尾（成功或失败都调，旧 L726 同法）：清本链进度，避免残进度把页头按钮永久禁用。 */
  readonly onFinished?: () => void;
  /** 单账号路径的成功回执（P4c-7c-1）：非空时成功只发该句，缺省走批量摘要。 */
  readonly successMessage?: string;
}

export interface CredentialRefreshResult {
  readonly open: boolean; // 二次确认弹层是否打开
  readonly busy: boolean; // 换发进行中（弹层两侧按钮禁用、页头按钮转圈）
  readonly request: () => void; // 打开确认弹层；无命令或无目标时静默忽略
  readonly cancel: () => void;
  readonly confirm: () => Promise<boolean>; // 确认后执行；返回是否真的跑了一次
}

/** 按语气发通知（三档：成功 / 中性 / 失败）。 */
function notifyByTone(notice: CredentialRefreshNotice): void {
  if (notice.tone === "success") notify.success(notice.text);
  else if (notice.tone === "error") notify.error(notice.text);
  else notify.info(notice.text);
}

/**
 * 逐账号路径的收尾通知：逐条异常 + 成功摘要；单账号详情路径（successMessage 非空）
 * 则全部成功只发一句成功回执、失败按原因逐条报（不压平成成功）。
 */
function notifyBatchResults(
  results: readonly CredentialRefreshEntryDto[],
  rows: readonly CredentialRefreshTarget[],
  successMessage?: string,
): void {
  const nameOf = new Map(rows.map((row) => [row.profileId, row.displayName]));
  const issues: NotifyIssue[] = results.filter((item) => !item.refreshed).map((item) => ({
    displayName: (nameOf.get(item.profile_id) ?? item.screen_name) || "该账号",
    reason: safeUiErrorMessage(item.error_code, "登录凭据刷新未完成，请稍后重试。"),
  }));
  if (successMessage !== undefined) {
    if (issues.length === 0) notify.success(successMessage);
    else notify.error(issues[0].reason);
    return;
  }
  notify.summary("凭据刷新完成", issues, results.filter((item) => item.refreshed).length);
}

export function useCredentialRefresh(input: CredentialRefreshInput): CredentialRefreshResult {
  // 入参经 ref 取最新值：request/confirm 保持稳定身份，页面重建不换引用。
  const inputRef = useRef(input);
  inputRef.current = input;
  // 忙碌位以 ref 为准：同一 tick 内重复确认也拦得住；state 只驱动渲染。
  const busyRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const request = useCallback(() => {
    const { refresh, single, targets } = inputRef.current;
    if ((refresh === undefined && single === undefined) || busyRef.current) return;
    if ((targets?.() ?? []).length === 0) return;
    setOpen(true);
  }, []);
  const cancel = useCallback(() => setOpen(false), []);

  const confirm = useCallback(async () => {
    setOpen(false);
    const { refresh, single, targets, onRefreshed, onStarted } = inputRef.current;
    if (busyRef.current || (refresh === undefined && single === undefined)) return false;
    const rows = targets?.() ?? [];
    if (rows.length === 0) return false;
    busyRef.current = true;
    setBusy(true);
    onStarted?.(); // 旧 L692：批次开始即清本链残进度，避免上一批的账号名冒充本批第一条
    try {
      if (single !== undefined) notifyByTone(await single.run(rows[0]));
      else if (refresh !== undefined) {
        notifyBatchResults(await refresh(rows.map((row) => row.profileId)), rows, inputRef.current.successMessage);
      }
      await onRefreshed?.();
      return true;
    } catch (reason: unknown) {
      // 单账号路径的失败文案带账号名（由接缝拼）；批量路径沿用旧兜底句。
      if (single === undefined) notify.error(safeUiErrorMessage(reason, "凭据刷新未完成，请稍后重试。"));
      else notify.error(single.failure(rows[0]?.displayName ?? "", reason));
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
      inputRef.current.onFinished?.();
    }
  }, []);

  return { open, busy, request, cancel, confirm };
}