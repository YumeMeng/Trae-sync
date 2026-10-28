import { restoreWorkBuddySessions } from "../../platform/library";
import type { WorkBuddyRestoreDto } from "../../types/workbuddyLibrary";
import { notify } from "../../platform/notify";
import { LIBRARY_TEXTS, fillLibraryText } from "./config";
import { safeUiErrorMessage } from "../../utils/safeUiError";
import type { DeleteRunOutcome, WbDeleteSelection } from "./components/useLibraryDeleteActions";

/**
 * 恢复软删（2026-10-28 补齐）：`wbSoftDeletedHint` 文案承诺「可恢复」，
 * 而此前全仓无任何恢复命令——本模块就是那条承诺的实现。
 *
 * 抽成独立模块而非塞在 hook 里：hook 已接近行数预算，恢复是一条完整的
 * 「校验 → 调用 → 回执 → 重读」链，独立后职责更清楚、也便于单独测。
 * WB-ALIGN 收尾：文件从 components/ 平移到 library/ 根目录（components 直属文件已超预算），
 * 逻辑逐字未改。
 */
export const NO_RUN_RESTORE: DeleteRunOutcome = { ok: false, count: 0 };

export interface RestoreDeps {
  readonly busyRef: { current: { restoring: boolean; softDeleting: boolean; purging: boolean } };
  readonly mark: (patch: { restoring: boolean }) => void;
  readonly reload: () => Promise<boolean>;
  readonly reloadCheckup: () => Promise<void>;
  /** 写后尾巴 → 「已重启客户端」后缀；直接用后端 DTO 的 tail 类型，避免手写形状漂移。 */
  readonly restartedOf: (tail: WorkBuddyRestoreDto["tail"]) => string;
}

/** 执行恢复；返回回执（ok=false 表示未执行或失败，均不谎报成功）。 */
export async function runWbRestore(
  selection: WbDeleteSelection | null,
  deps: RestoreDeps,
): Promise<DeleteRunOutcome> {
  if (selection === null || selection.targets.length === 0) return NO_RUN_RESTORE;
  const { busyRef, mark } = deps;
  if (busyRef.current.restoring || busyRef.current.softDeleting || busyRef.current.purging) return NO_RUN_RESTORE;
  mark({ restoring: true });
  try {
    const ids = selection.targets.map((target) => target.id);
    const receipt = await restoreWorkBuddySessions(ids, selection.userId);
    notify.success(fillLibraryText(LIBRARY_TEXTS.wbRestoreReceipt, {
      count: receipt.restored_sessions, skipped: receipt.skipped_ids, restarted: deps.restartedOf(receipt.tail),
    }));
    if (!(await deps.reload())) notify.warning(LIBRARY_TEXTS.refreshFailedAfterAction);
    await deps.reloadCheckup();
    return { ok: true, count: receipt.restored_sessions };
  } catch (reason: unknown) {
    notify.error(safeUiErrorMessage(reason, LIBRARY_TEXTS.wbFailureSuffix));
    return NO_RUN_RESTORE;
  } finally { mark({ restoring: false }); }
}
