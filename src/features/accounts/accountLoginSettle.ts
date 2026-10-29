import { notify } from "../../platform/notify";
import { safeUiErrorMessage } from "../../utils/safeUiError";
import { withWatchdog } from "../../utils/watchdog";
import type { AccountLoginReceipt } from "./components/useAccountLogin";

/**
 * 登录收尾（2026-10-29 AUDIT-STATE 抽离）：从 useAccountLogin 拆出，让 hook 回到行数预算。
 *
 * 纪律逐字保留旧实现：
 * - 成功后成功提示；acceptance=failed 只警告，不自动重试、不发起第二次授权；
 * - 取消（login_cancelled）走中性提示，不算错误；
 * - 其他失败如实报错并返回 null；
 * - **看门狗**：命令挂起时超时抛 login_complete_timeout（前端此前零超时兜底）。
 */
const COMPLETE_WATCHDOG_MS = 330 * 1000;

export interface SettleDeps {
  readonly complete: (attemptId: number) => Promise<AccountLoginReceipt>;
  readonly onMobileBackfill?: (profileId: string) => void;
  readonly onPhase: (phase: "settling") => void;
  readonly onError: (text: string) => void;
  readonly acceptanceReasonText: (code: string | null | undefined) => string;
  readonly beginCompleting: () => void;
  readonly endCompleting: () => void;
}

export async function settleLogin(
  attemptId: number,
  deps: SettleDeps,
): Promise<AccountLoginReceipt | null> {
  deps.beginCompleting();
  deps.onPhase("settling");
  try {
    const receipt = await withWatchdog(
      deps.complete(attemptId),
      COMPLETE_WATCHDOG_MS,
      "login_complete_timeout",
    );
    notify.success(`账号“${receipt.screen_name}”登录成功。`);
    if (receipt.acceptance === "failed") {
      const why = deps.acceptanceReasonText(receipt.acceptance_error_code);
      notify.warning(`账号“${receipt.screen_name}”已保存，但可持续性验收未通过（${why}）。`,
        "可稍后在账号详情手动刷新凭据或重新登录。");
    }
    if (!receipt.mobile_full) deps.onMobileBackfill?.(receipt.profile_id);
    return receipt;
  } catch (reason: unknown) {
    if (typeof reason === "string" && reason === "login_cancelled") {
      notify.info("登录已取消；若浏览器已关闭或未完成授权，可重新发起登录。");
      return null;
    }
    const text = safeUiErrorMessage(reason, "登录未完成，请重新发起登录。");
    deps.onError(text); notify.error(text);
    return null;
  } finally {
    deps.endCompleting();
  }
}
