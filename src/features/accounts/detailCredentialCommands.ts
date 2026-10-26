import { refreshCheckinCredentials } from "../../platform/accounts";
import { refreshWorkBuddyAccount } from "../../platform/workbuddyAdapter";
import type { CredentialRefreshEntryDto } from "../../types/account_switch";
import { workbuddyDisplayName } from "../../utils/accountDisplay";
import { safeUiErrorMessage } from "../../utils/safeUiError";
import { ACCOUNT_TEXTS } from "./config";
import { workbuddyRenewReceiptCopy } from "./poolActionCommands";
import type { WorkBuddyAccountsData } from "./components/useAccountsSnapshot";
import type { CredentialRefreshSingle, CredentialRefreshTarget } from "./components/useCredentialRefresh";

/**
 * 详情页单账号「刷新登录凭据」的命令装配（P1-5 / 审计 WB-AUDIT-A 附注 c）。
 *
 * 方案选择（报告 .scratch/cmdr/P1-5-report.md 有完整论证）：**不新增后端按账号续期的命令**，
 * 详情入口只在「该账号 == 当前登录账号」时可用。理由：
 * 1) P1-2 已把 refresh_workbuddy_account 定义成「只刷当前登录账号」——这正是它的真实语义；
 * 2) refreshToken 一次性（P17-T4c⑤ 真机结论），从池里轮换一个**非当前登录**账号的凭据，
 *    会让客户端里该账号的旧副本静默失效——多号池下这是真实的数据损失风险，不是体验问题；
 * 3) 后端零改动 = 零构建/命令清单风险，改动面最小。
 * 因此 WB 的详情入口登记「单条回执」路径（single），而不是复用批量接缝
 * （批量契约是逐账号 refreshed/error_code 两态，压不进「仍充裕未轮换」这一档）。
 */

/** 详情单账号凭据刷新登记（动作 id + 命令 + 目标解析 + 确认弹层文案）。 */
export interface DetailCredentialCommands {
  /** 详情动作 id（= 按钮 data-testid，与 builder 产出的 id 逐字一致）。 */
  readonly actionId: string;
  /** 目标解析：含 account_id 供核对回执里真正被刷新的账号；null = 目标不在数据面内。 */
  readonly targetOf: (payload: unknown, rowId: string, displayName: string) => CredentialRefreshTarget | null;
  /** 逐账号批量命令（TRAE：refresh_checkin_credentials 的单账号调用）。 */
  readonly refresh?: (profileIds: readonly string[]) => Promise<readonly CredentialRefreshEntryDto[]>;
  /** 单账号单条回执路径（WB：命令只作用于当前登录账号）。 */
  readonly single?: CredentialRefreshSingle;
  /** 单账号成功回执（逐账号路径用）；缺省 = 走逐条摘要。 */
  readonly successMessage?: string;
  /** 二次确认弹层（文案必须如实写明该产品的真实限制）。 */
  readonly dialog: {
    readonly title: string;
    readonly lines: (accountName: string) => readonly string[];
    readonly confirmLabel: string;
    readonly busyLabel: string;
    readonly testId: string;
  };
}

/** TRAE 详情（旧 AccountDetail L153-162 逐字）：批量命令的单账号调用，逐账号回执。 */
const traeDetailCredential = (): DetailCredentialCommands => ({
  actionId: "account-detail-refresh-credentials",
  targetOf: (_payload, rowId, displayName) => ({ profileId: rowId, displayName }),
  // 与页头批量凭据刷新同一命令（refresh_checkin_credentials）的单账号调用，回执逐账号。
  refresh: (profileIds) => refreshCheckinCredentials({ profileIds }),
  successMessage: ACCOUNT_TEXTS.credentialRefreshed,
  dialog: {
    title: "刷新登录凭据",
    lines: (name) => [
      `将为账号“${name}”向服务端换发新的登录令牌，并更新本机保存的登录信息。`,
      "期间不会打开新的登录页面。",
    ],
    confirmLabel: "刷新凭据",
    busyLabel: "刷新中…",
    testId: "account-detail-credentials-confirm",
  },
});

/**
 * WB 详情（P1-5）：单条回执路径。回执里的 account_id 与目标账号不一致时**如实报错**——
 * 那说明本次刷新落在了别的账号上，不能借用它的成功给当前行贴「已更新」。
 */
const workbuddyDetailCredential = (): DetailCredentialCommands => ({
  actionId: "workbuddy-detail-refresh-credentials",
  targetOf: (payload, rowId) => {
    const account = (payload as WorkBuddyAccountsData | null)?.pool.find((item) => item.profile_id === rowId);
    return account === undefined ? null
      : { profileId: account.profile_id, displayName: workbuddyDisplayName(account), accountId: account.account_id };
  },
  single: {
    run: async (target) => {
      const receipt = await refreshWorkBuddyAccount();
      if (target.accountId !== undefined && receipt.account_id !== "" && receipt.account_id !== target.accountId) {
        return {
          tone: "error",
          text: `${ACCOUNT_TEXTS.notifyPrefixWorkbuddy}本次刷新落在另一个账号上，账号「${target.displayName}」的凭据没有变化；请先在 WorkBuddy 客户端登录它再试。`,
        };
      }
      return workbuddyRenewReceiptCopy(receipt, target.displayName);
    },
    failure: (accountName, reason) =>
      `${ACCOUNT_TEXTS.notifyPrefixWorkbuddy}账号「${accountName || "该账号"}」刷新登录凭据失败——${safeUiErrorMessage(reason, "凭据续期未完成，请稍后重试。")}`,
  },
  dialog: {
    title: "刷新登录凭据",
    lines: (name) => [
      `将为账号「${name}」向服务端换发新的登录令牌，并更新本机保存的登录信息。`,
      "WorkBuddy 只支持刷新当前登录的这个账号；期间不会打开新的登录页面。",
    ],
    confirmLabel: "刷新凭据",
    busyLabel: "刷新中…",
    testId: "workbuddy-detail-credentials-confirm",
  },
});

/** 登记表（与 detailView / detailActionCommands 同形）；未登记产品 → undefined（fail-closed）。 */
const DETAIL_CREDENTIAL: Record<string, () => DetailCredentialCommands> = {
  trae_cn: traeDetailCredential,
  workbuddy: workbuddyDetailCredential,
};

/** 取本产品的详情单账号凭据刷新登记；未登记产品 → undefined。 */
export function detailCredentialFor(productId: string): DetailCredentialCommands | undefined {
  return DETAIL_CREDENTIAL[productId]?.();
}
