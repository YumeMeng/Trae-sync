import { useCallback, useRef, useState } from "react";
import { withWatchdog } from "../../../utils/watchdog";
import { cancelCheckin, runCheckin } from "../../../platform/checkin";
import { notify } from "../../../platform/notify";
import { safeUiErrorMessage } from "../../../utils/safeUiError";
import type { CheckinPhasePayload, CheckinProgressPayload } from "./useCheckinLiveEvents";

/** 签到批次看门狗（2026-10-29 AUDIT-STATE）：命令挂起时强制收位，避免整页永久禁用。 */
const CHECKIN_WATCHDOG_MS = 10 * 60 * 1000;

/**
 * 取消批次（2026-10-29 抽离）：失败不静默吞（旧实现无 catch，失败后按钮状态不明）。
 */
async function cancelBatch(productId: string, failureText: string): Promise<void> {
  try {
    await cancelCheckin(productId);
  } catch (reason: unknown) {
    notify.error(safeUiErrorMessage(reason, failureText));
  }
}

/**
 * 批次执行体（2026-10-29 抽离）：从 useCheckinRun 拆出，让 hook 回到行数预算。
 * 纪律逐字保留：先清上一批状态 → 看门狗包住命令 → 成功/部分成功通知 → 重读快照。
 */
async function executeBatch(
  productId: string,
  ids: readonly string[],
  texts: { readonly notificationPrefix: string; readonly runSuccess: string;
    readonly runPartial: string; readonly runFailure: string },
  reload: () => Promise<void>,
): Promise<Record<string, RowResult>> {
  const outcome = await withWatchdog(
    runCheckin(productId, ids), CHECKIN_WATCHDOG_MS, "checkin_run_timeout",
  );
  const prefix = texts.notificationPrefix;
  if (outcome.failed === 0) notify.success(`${prefix}：${texts.runSuccess}`);
  else notify.warning(`${prefix}：${texts.runPartial}`);
  await reload();
  return Object.fromEntries(
    outcome.results.map((item) => [item.profile_id, { outcome: item.outcome, detail_code: item.detail_code }]),
  );
}

/**
 * 签到批次执行状态（P4b-3）：勾选/执行/进度游标/错峰倒计时集中在这里，
 * 页面只负责把事件喂进来并渲染视图模型。
 *
 * 进度游标：后端串行批次逐账号推送 completed（权威游标），无事件时回落
 * 已完成行数——两者取大，保证行阶段推进不倒退。
 */

/** 行结果（本批次逐行 outcome；执行期间由进度事件实时写入）。 */
export type RowResult = { readonly outcome: string; readonly detail_code: string | null };

/** 通知文案（来自视图模型的 texts，产品差异不落在这里）。 */
export interface CheckinRunTexts {
  readonly notificationPrefix: string;
  readonly runSuccess: string;
  readonly runPartial: string;
  readonly runFailure: string;
}

export interface CheckinRunOptions {
  productId: string;
  texts: CheckinRunTexts;
  /** 批次结束后重读快照（签到写回今日状态与积分缓存）。 */
  reload: () => Promise<void>;
}

export interface CheckinRun {
  readonly busy: boolean;
  readonly results: Record<string, RowResult>;
  /** 当前执行到的行（进度游标；null = 不在执行）。 */
  readonly cursorId: string | null;
  readonly progress: { readonly completed: number; readonly total: number };
  /** 账号间错峰剩余秒数（profileId → 秒；批次结束清空）。 */
  readonly waits: Record<string, number>;
  readonly run: (ids: readonly string[]) => Promise<void>;
  readonly cancel: () => Promise<void>;
  readonly onProgress: (payload: CheckinProgressPayload) => void;
  readonly onPhase: (payload: CheckinPhasePayload) => void;
}

export function useCheckinRun({ productId, texts, reload }: CheckinRunOptions): CheckinRun {
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Record<string, RowResult>>({});
  const [runIds, setRunIds] = useState<readonly string[]>([]); // 本批次顺序（进度游标依据）
  const busyRef = useRef(false); // 防重入唯一真源（state 异步，同 tick 双击拦不住）
  const [liveCompleted, setLiveCompleted] = useState(0);
  const [waits, setWaits] = useState<Record<string, number>>({});

  // 通用执行入口（全签/补签/所选/行内单签共用）。2026-10-29 AUDIT-STATE：
  // 防重入改用 busyRef（state 异步，同 tick 双击拦不住）；执行体带看门狗。
  const settle = useCallback(() => { // 收位（执行/取消共用）
    busyRef.current = false;
    setBusy(false);
    setRunIds([]);
    setWaits({});
  }, []);

  const run = useCallback(async (ids: readonly string[]) => {
    if (busyRef.current || ids.length === 0) return;
    busyRef.current = true;
    setBusy(true); setResults({}); setLiveCompleted(0); setWaits({}); setRunIds(ids);
    try {
      setResults(await executeBatch(productId, ids, texts, reload));
    } catch (reason: unknown) {
      notify.error(`${texts.notificationPrefix}：${safeUiErrorMessage(reason, texts.runFailure)}`);
    } finally { settle(); }
  }, [productId, reload, settle, texts]);

  const cancel = useCallback(async () => {
    await cancelBatch(productId, texts.runFailure);
    settle();
  }, [productId, settle, texts]);

  // 逐账号进度：结果落行 + 权威游标推进。
  const onProgress = useCallback((payload: CheckinProgressPayload) => {
    setLiveCompleted(payload.completed);
    setResults((current) => ({
      ...current,
      [payload.profile_id]: { outcome: payload.outcome, detail_code: payload.detail_code },
    }));
  }, []);

  // 阶段事件：仅账号间错峰等待需要行内倒计时（冷却阶段已随决议 6 退役）。
  const onPhase = useCallback((payload: CheckinPhasePayload) => {
    if (payload.phase !== "inter_wait") return;
    setWaits((current) => ({ ...current, [payload.profile_id]: payload.remaining_secs }));
  }, []);

  const total = runIds.length;
  const completed = Math.min(Math.max(liveCompleted, Object.keys(results).length), total);
  const cursorId = busy && total > 0 ? runIds[Math.min(completed, total - 1)] : null;

  return {
    busy,
    results,
    cursorId,
    progress: { completed, total },
    waits,
    run,
    cancel,
    onProgress,
    onPhase,
  };
}
