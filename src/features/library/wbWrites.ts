import { deleteWorkBuddySessions, purgeWorkBuddySessions } from "../../platform/library";
import { notify } from "../../platform/notify";
import { LIBRARY_TEXTS, fillLibraryText } from "./config";
import { safeUiErrorMessage } from "../../utils/safeUiError";
import type {
  DeleteRunOutcome, WbDeleteSelection, WbPurgeOrder, WbSoftDeleteOrder,
} from "./components/useLibraryDeleteActions";

/**
 * WB 库写链（软删 / 彻底删）的纯工厂：确认单构造 + 执行回执。
 *
 * 为什么独立成文件（WB-ALIGN）：useLibraryDeleteActions 已触 hook 150 行 / 单函数 60 行预算，
 * 而软删、彻底删、恢复三条链都是同构的「预览单 → 执行 → 回执 → 重读」，搬出来后才在预算内。
 * 本文件零 React、零状态：忙碌位与重读全部经 deps 注入，与 wbRestoreAction 同一形状。
 *
 * 决策 7 纪律（不变）：软删与彻底删是两个入口、两张订单、两个忙碌位，不共用确认、不互相兜底；
 * 彻底删必须先取预览单，备份前置由后端承担，失败即整单拒绝（不许降级成软删）。
 */

export const NO_RUN: DeleteRunOutcome = { ok: false, count: 0 };
const restartedOf = (tail: { readonly restarted: boolean }): string => (tail.restarted ? LIBRARY_TEXTS.wbRestarted : "");
/** 归属锚 + 非空选：两者缺一即不给确认单（后端按 userId 校验归属，空锚必然空跑）。 */
const readyToDelete = (selection: WbDeleteSelection): boolean => selection.userId !== "" && selection.targets.length > 0;

export interface WbWriteDeps {
  readonly busyRef: { current: { softDeleting: boolean; purging: boolean } };
  readonly mark: (patch: { softDeleting?: boolean; purging?: boolean }) => void;
  readonly reload: () => Promise<boolean>;
  readonly reloadCheckup: () => Promise<void>;
}

/** WB 软删确认单（可逆；只写 deleted_at，cloud/他人账号行由后端跳过）。 */
export function buildWbSoftDeleteOrder(selection: WbDeleteSelection): WbSoftDeleteOrder | null {
  if (!readyToDelete(selection)) return null;
  const count = selection.targets.length;
  return { kind: "soft", sessionIds: selection.targets.map((item) => item.id), userId: selection.userId,
    preview: { testId: LIBRARY_TEXTS.wbSoftConfirmTestId, title: LIBRARY_TEXTS.wbSoftConfirmTitle,
      confirmLabel: LIBRARY_TEXTS.wbSoftConfirm, busyLabel: LIBRARY_TEXTS.wbSoftConfirmBusy, danger: false,
      lines: [fillLibraryText(LIBRARY_TEXTS.wbSoftConfirmLine1, { count }), LIBRARY_TEXTS.wbSoftConfirmLine2],
      sessions: selection.targets, sessionCount: count, messageCount: 0, backupRequired: false, backupNote: null } };
}

/** WB 彻底删确认单（必须先预览；备份前置，失败整单拒绝）。 */
export function buildWbPurgeOrder(selection: WbDeleteSelection): WbPurgeOrder | null {
  if (!readyToDelete(selection)) return null;
  const count = selection.targets.length;
  return { kind: "purge", sessionIds: selection.targets.map((item) => item.id), userId: selection.userId,
    preview: { testId: LIBRARY_TEXTS.wbPurgeConfirmTestId, title: LIBRARY_TEXTS.wbPurgeConfirmTitle,
      confirmLabel: LIBRARY_TEXTS.wbPurgeConfirm, busyLabel: LIBRARY_TEXTS.wbPurgeConfirmBusy, danger: true,
      lines: [fillLibraryText(LIBRARY_TEXTS.wbPurgeConfirmLine1, { count }), LIBRARY_TEXTS.wbPurgeConfirmLine2, LIBRARY_TEXTS.wbPurgeConfirmLine3],
      sessions: selection.targets, sessionCount: count, messageCount: 0, backupRequired: true, backupNote: LIBRARY_TEXTS.wbPurgeConfirmLine2 } };
}

/** 执行软删（与彻底删互斥；成功后强制重读 + 重跑体检）。 */
export async function runWbSoftDelete(order: WbSoftDeleteOrder | null, deps: WbWriteDeps): Promise<DeleteRunOutcome> {
  if (order === null || deps.busyRef.current.softDeleting || deps.busyRef.current.purging) return NO_RUN;
  deps.mark({ softDeleting: true });
  try {
    const receipt = await deleteWorkBuddySessions(order.sessionIds, order.userId);
    notify.success(fillLibraryText(LIBRARY_TEXTS.wbSoftDeleteReceipt, { count: receipt.deleted_sessions, restarted: restartedOf(receipt.tail) }));
    if (!(await deps.reload())) notify.warning(LIBRARY_TEXTS.refreshFailedAfterAction);
    await deps.reloadCheckup();
    return { ok: true, count: receipt.deleted_sessions };
  } catch (reason: unknown) {
    notify.error(safeUiErrorMessage(reason, LIBRARY_TEXTS.wbFailureSuffix)); // 数据未被改动
    return NO_RUN;
  } finally { deps.mark({ softDeleting: false }); }
}

/** 执行彻底删（备份前置失败 = 整单拒绝，库原样；不许降级成软删）。 */
export async function runWbPurge(order: WbPurgeOrder | null, deps: WbWriteDeps): Promise<DeleteRunOutcome> {
  if (order === null || deps.busyRef.current.purging || deps.busyRef.current.softDeleting) return NO_RUN;
  deps.mark({ purging: true });
  try {
    const receipt = await purgeWorkBuddySessions(order.sessionIds, order.userId);
    notify.success(fillLibraryText(LIBRARY_TEXTS.wbPurgeReceipt,
      { count: receipt.purged_sessions, bodies: receipt.removed_body_files, backup: receipt.backup_path, restarted: restartedOf(receipt.tail) }));
    if (!(await deps.reload())) notify.warning(LIBRARY_TEXTS.refreshFailedAfterAction);
    await deps.reloadCheckup();
    return { ok: true, count: receipt.purged_sessions };
  } catch (reason: unknown) {
    notify.error(safeUiErrorMessage(reason, LIBRARY_TEXTS.wbFailureSuffix)); // 备份前置失败 = 整单拒绝，库原样
    return NO_RUN;
  } finally { deps.mark({ purging: false }); }
}
