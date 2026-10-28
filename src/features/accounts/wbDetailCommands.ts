import { claimWorkBuddyCheckinBatch, fetchWorkBuddyCheckinOverview } from "../../platform/workbuddyAdapter";
import type { CheckinBatchSummaryDto, CreditsRefreshEntryDto } from "../../types/account_switch";
import type { WorkBuddyCheckinBatchItemDto } from "../../types/product";

/**
 * WB 详情页两条单账号命令（WB-ALIGN）。
 *
 * 为什么单独成文件：detailActionCommands 已触 300 行文件预算，两个纯适配函数搬出去后
 * 该文件回到预算内；本文件只做「WB 命令 → 页面通用回执结构」的转换，零 React、零状态。
 *
 * 口径纪律（与池级实现 actionCommands 同源，不另立一份判定）：
 * - 额度：整行读取失败看 `error`，仅余额查询失败看 `balance_error`，两者都不伪装成功；
 * - 签到：单账号走批次通道（platform 已注明单签语义由 claim_batch 单元素承载），
 *   幂等 already_checked_in 由后端兜底。
 */

/** 单账号余额重查：目标收敛到详情这一行，回执转成页面通用的逐账号额度结构。 */
export const refreshWorkbuddyDetailCredits = async (profileId: string): Promise<readonly CreditsRefreshEntryDto[]> => {
  const rows = await fetchWorkBuddyCheckinOverview(profileId);
  return rows.map((row) => ({
    profile_id: row.profile_id, screen_name: row.screen_name,
    credits: row.total_credits, checked_in: row.today_checked_in, usage_remaining_credits: row.credits_balance,
    error_code: row.error ?? row.balance_error,
  }));
};

/**
 * WB 批量回执 → 页面通用批次摘要：详情单签只取 results[0].outcome / detail_code，
 * 故这里只补齐该结构；failed 按「既非 claimed 也非 already_checked_in」计。
 */
function toBatchSummary(items: readonly WorkBuddyCheckinBatchItemDto[]): CheckinBatchSummaryDto {
  const failed = items.filter((item) => item.outcome !== "claimed" && item.outcome !== "already_checked_in").length;
  return {
    total: items.length, completed: items.length - failed, failed, cancelled: 0,
    results: items.map((item) => ({
      profile_id: item.profile_id, outcome: item.outcome, state: item.outcome,
      claim_attempted: true, before: null, after: null, detail_code: item.detail_code,
      started_at: "", finished_at: "",
    })),
  };
}

/** 单账号领取：批次通道的单元素调用（与签到页行内单签同一路径）。 */
export const claimWorkbuddyDetailCheckin = (profileId: string): Promise<CheckinBatchSummaryDto> =>
  claimWorkBuddyCheckinBatch([profileId]).then(toBatchSummary);
