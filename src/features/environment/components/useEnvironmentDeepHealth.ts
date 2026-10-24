import { useCallback, useRef } from "react";
import { notify } from "../../../platform/notify";
import { safeUiErrorMessage } from "../../../utils/safeUiError";
import type { WorkBuddyDeepHealthDto } from "../../../types/product";
import { ENV_TEXTS, fillEnvText } from "../config";
import type { EnvironmentBusyState } from "./useEnvironmentBusy";

/**
 * 登录域健康深度检测 hook（FIX-2，Spec 审查 B-2 回归修复）。
 *
 * 背景：builder 产出 `workbuddy-env-deep-health-button`，但 App 渲染环境页时没有传 onAction，
 * 点击落到 environmentActionDispatch 末尾的 emit 后无消费者——命令不发、checking 忙碌位永不为真。
 * 旧 WorkBuddyEnvironmentPage L184-194 有完整接线（命令 check_workbuddy_login_health + 忙碌位 + 结果回写）。
 * 本 hook 把那段接线搬回页面内：命令由调用方注入（本文件零 platform 命令、零 invoke、零产品判断），
 * 结果经 onResult 交回页面写进数据面（避免整组重读重复探针），失败按旧文案 notify.error。
 *
 * 与 useEnvironmentActions 同法：busyRef 同步防连点（state 不参与判定），忙碌位就地落回
 * useEnvironmentBusy（单一状态真源），使按钮在同一 tick 内即进入「检测中…」禁用态。
 */

/** 注入命令：深度健康检测（只读零写探针）。 */
export interface DeepHealthCommands {
  /** 文件面登录态 + 客户端运行中时的实时凭据回读；客户端未运行时 live_status=client_offline。 */
  readonly check: () => Promise<WorkBuddyDeepHealthDto>;
}

export interface DeepHealthInput {
  readonly commands: DeepHealthCommands;
  /** 忙碌位落地面（通常传 useEnvironmentBusy 的 patchBusy）。 */
  readonly patchBusy?: (next: Partial<EnvironmentBusyState>) => void;
  /** 检测成功：把回执写回数据面（页面转接 useEnvironmentSnapshot 的 writeDeepHealth）。 */
  readonly onResult: (deepHealth: WorkBuddyDeepHealthDto) => void;
  /** 该产品是否具备深度检测能力（能力表 loginHealth=deep-health）；关闭时点击原样透出（兜底）。 */
  readonly enabled: boolean;
}

export interface DeepHealthResult {
  /** 执行一次检测；返回 true = 回执已到并写回数据面。防连点/未启用时返回 false。 */
  readonly run: () => Promise<boolean>;
}

export function useEnvironmentDeepHealth(input: DeepHealthInput): DeepHealthResult {
  // 入参经 ref 取最新值：run 身份稳定，页面重建不换引用（分发层据此判断是否接线）。
  const latest = useRef(input);
  latest.current = input;
  // 防连点唯一真源：先写 ref 再发命令（同一 tick 内重复点击也拦得住）。
  const running = useRef(false);

  const run = useCallback(async (): Promise<boolean> => {
    if (!latest.current.enabled || running.current) return false;
    running.current = true;
    latest.current.patchBusy?.({ checking: true });
    try {
      const receipt = await latest.current.commands.check();
      latest.current.onResult(receipt); // 结果直接回写数据面：徽章与色档随即更新
      return true;
    } catch (reason: unknown) {
      // 旧 WB L190 逐字：失败只提示，不把上一次结果清空（卡片保持上一轮回执）。
      notify.error(fillEnvText(ENV_TEXTS.wbHealthFailure, { reason: safeUiErrorMessage(reason, ENV_TEXTS.wbHealthRetry) }));
      return false;
    } finally {
      running.current = false;
      latest.current.patchBusy?.({ checking: false });
    }
  }, []);

  return { run };
}
