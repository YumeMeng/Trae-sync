import { useCallback, useState } from "react";
import { claimGrowthTask } from "../../../platform/checkin";
import { notify } from "../../../platform/notify";
import { safeUiErrorMessage } from "../../../utils/safeUiError";

/**
 * P2-1 成长任务领取编排（单次确认入口）。
 *
 * 纪律：写路径**不重试**（后端先查后写 + 服务端 already_claimed 双重幂等，
 * 前端只发一次）；失败原因同时进区块内提示与全局通知。
 */
export interface GrowthClaimState {
  /** 正在领取的任务键（profileId:taskCode）；null = 空闲。 */
  readonly pendingTask: string | null;
  /** 最近一次领取失败原因（用户可读；null = 无）。 */
  readonly failure: string | null;
  readonly claim: (profileId: string, taskCode: string) => void;
}

export function useGrowthClaim(onReload: () => void): GrowthClaimState {
  const [pendingTask, setPendingTask] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const claim = useCallback((profileId: string, taskCode: string) => {
    setPendingTask(`${profileId}:${taskCode}`);
    setFailure(null);
    void claimGrowthTask(profileId, taskCode)
      .then((receipt) => {
        if (receipt.outcome === "claimed") {
          notify.success(`已领取成长奖励（+${receipt.credit} 积分）。`);
        } else if (receipt.outcome === "already_claimed") {
          notify.info("这个任务奖励已经领过了。");
        } else if (receipt.outcome === "not_claimable") {
          notify.info("这个任务还没完成，完成后才能领取。");
        } else {
          notify.error("成长奖励没有领取成功。", receipt.detail ?? undefined);
        }
        // 领取会改变任务状态与积分：成功与幂等空操作都重读一次。
        onReload();
      })
      .catch((reason: unknown) => {
        const message = safeUiErrorMessage(reason, "成长奖励领取失败，请稍后重试。");
        setFailure(message);
        notify.error(message);
      })
      .finally(() => setPendingTask(null));
  }, [onReload]);

  return { pendingTask, failure, claim };
}
