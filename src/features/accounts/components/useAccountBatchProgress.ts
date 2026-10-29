import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTauriEvents } from "../../../hooks/useTauriEvents";
import type { BatchProgressEvent, BatchProgressKind } from "../../../types/batchProgress";

/**
 * 账号页批量进度 hook（P4c-5a）：订阅三路逐账号进度事件，产品切换自动清态。
 * 事件名与校验规则逐条照旧实现（AccountCenterTrae L65-78 / L315-333）：载荷来源
 * 产品不符即丢弃；带 kind 时校验，未知或不匹配 kind 一律丢弃（旧载荷缺 kind 时
 * 按事件名降级接受）。本 hook 只管进度，不发命令（动作编排在 P4c-5b）。
 */

/** 单链进度：第 completed/N 个账号名（进度文案所需最小状态）。 */
export interface AccountBatchProgress {
  readonly completed: number; readonly total: number; readonly name: string;
  /**
   * 落库时刻（Unix 毫秒）。
   *
   * 2026-10-29 修复（用户报「健康检测/刷新额度点击后按钮灰掉不再恢复」）：
   * 进度事件由后端批处理发出，但**若该命令从别的入口触发**（详情页动作、
   * 自动调度）或后端中途崩溃，本页收不到收尾信号，`progress` 会永久残留
   * → builder 的 wait 判定恒为真 → 三个按钮全部灰掉。
   * 加时间戳后由 {@link isStaleProgress} 按 STALE_MS 判定过期，超时即视为无进度。
   */
  readonly at: number;
}

/** 进度超时：超过该时长未再收到事件即视为陈旧（批处理不会静默超过 5 分钟）。 */
export const STALE_PROGRESS_MS = 5 * 60 * 1000;

/** 单链进度是否已陈旧（陈旧 = 当作无进度，按钮恢复可用）。 */
export function isStaleProgress(entry: AccountBatchProgress | undefined, now: number): boolean {
  return entry !== undefined && now - entry.at > STALE_PROGRESS_MS;
}

/** 剔除陈旧条目的进度表（纯函数；hook 与测试共用同一判定）。 */
export function dropStaleProgress(
  progress: AccountBatchProgressMap,
  now: number,
): AccountBatchProgressMap {
  const kept: AccountBatchProgressMap = {};
  for (const [kind, entry] of Object.entries(progress)) {
    if (entry !== undefined && !isStaleProgress(entry, now)) {
      kept[kind as BatchProgressKind] = entry;
    }
  }
  return kept;
}
/** 三链进度表：kind 为键，缺键即该链无进度。 */
export type AccountBatchProgressMap = Partial<Record<BatchProgressKind, AccountBatchProgress>>;

/** 载荷校验：来源产品不符、或 kind 存在且不等于预期（含未知 kind）→ 丢弃返回 null。 */
function toProgress(
  payload: BatchProgressEvent, expected: BatchProgressKind, productId: string,
): AccountBatchProgress | null {
  if (payload.product_id !== productId) return null;
  if (payload.kind !== undefined && payload.kind !== expected) return null;
  return { completed: payload.completed, total: payload.total, name: payload.screen_name, at: Date.now() };
}

export interface AccountBatchProgressResult {
  /**
   * 三链进度（按 kind 判别）；空对象 = 无进行中批次。
   *
   * **已剔除陈旧条目**：超过 {@link STALE_PROGRESS_MS} 未更新的进度不会出现在这里
   * （2026-10-29 AUDIT-STATE：旧实现直接暴露原始 map，且 isStaleProgress 零调用点，
   * 陈旧进度让 builder 的 wait 判定恒为真 → 四个页头按钮自锁，唯一能清残留的
   * 「刷新额度」自身也被禁，形成死锁）。
   */
  readonly progress: AccountBatchProgressMap;
  /** 清进度：不传 kind 清全部（产品切换 / 批次结束），传 kind 只清该链。 */
  readonly reset: (kind?: BatchProgressKind) => void;
}

/**
 * @param productId 进度所属产品的协议值：TRAE 账号域为 `work_cn`（旧 L54-56 / L115
 *   的链路标识，不是产品切换概念），适配器面取该适配器的 productId。WB 无三路进度
 *   事件（旧 WorkBuddyPanel 未订阅），传入其产品 id 时载荷自然全部丢弃。
 */
export function useAccountBatchProgress(productId: string): AccountBatchProgressResult {
  const [progress, setProgress] = useState<AccountBatchProgressMap>({});
  // 事件回调经 ref 取当前产品：产品切换不重订阅，只让不匹配载荷在落地时被丢弃。
  const productIdRef = useRef(productId);
  productIdRef.current = productId;
  // 按 kind 写入单条进度；同值短路避免多余渲染（旧 L156-165 同法）。
  const setKind = useCallback((kind: BatchProgressKind, next: AccountBatchProgress | null) => {
    setProgress((current) => {
      if ((current[kind] ?? null) === next) return current;
      const copy = { ...current };
      if (next) copy[kind] = next; else delete copy[kind];
      return copy;
    });
  }, []);
  // 产品切换：在浏览器绘制前清空，旧产品进度（含账号名）不得泄露到新首帧（旧 L167-169）。
  useLayoutEffect(() => {
    setProgress((current) => (Object.keys(current).length > 0 ? {} : current));
  }, [productId]);
  // 单链落库：事件名对应预期 kind，未知 kind / 来源不符由 toProgress 丢弃。
  const handle = useCallback((payload: BatchProgressEvent, kind: BatchProgressKind) => {
    const next = toProgress(payload, kind, productIdRef.current);
    if (next) setKind(kind, next);
  }, [setKind]);
  // 挂载期订阅、卸载退订；页面隐藏仍保持挂载，事件照收，重新显示即最新进度。
  useTauriEvents({
    "credential-refresh-progress": (payload: BatchProgressEvent) => handle(payload, "credential_refresh"),
    "health-check-progress": (payload: BatchProgressEvent) => handle(payload, "health_check"),
    "credits-refresh-progress": (payload: BatchProgressEvent) => handle(payload, "credits_refresh"),
  }, []);
  // 清进度：缺省清全部（保留空对象身份，无进度时不触发渲染）。
  const reset = useCallback((kind?: BatchProgressKind) => {
    setProgress((current) => {
      if (kind === undefined) return Object.keys(current).length > 0 ? {} : current;
      if (!(kind in current)) return current;
      const copy = { ...current };
      delete copy[kind];
      return copy;
    });
  }, []);
  // ===== 2026-10-29 AUDIT-STATE 修复：陈旧进度自动失效 =====
  // 旧实现把原始 map 直接暴露，且 isStaleProgress 零调用点 → 陈旧进度永久残留，
  // 页头四个按钮自锁（唯一能清残留的「刷新额度」自身也被禁 = 死锁）。
  // 两件事一起做：① 暴露前过滤陈旧条目；② 有进度时挂到期定时器触发重渲染，
  // 否则「过滤」只在下次渲染时生效，页面静止不动就永远不重算。
  const [tick, setTick] = useState(0);
  const hasAny = Object.keys(progress).length > 0;
  useEffect(() => {
    if (!hasAny) return;
    // 每 30 秒重算一次：最长 5 分钟 + 30 秒内必然把陈旧条目剔除。
    const timer = window.setInterval(() => setTick((value) => value + 1), 30 * 1000);
    return () => window.clearInterval(timer);
  }, [hasAny]);
  // tick 参与依赖：到期定时器触发时重算（否则过滤结果不会更新）。
  const effective = useMemo(() => dropStaleProgress(progress, Date.now()), [progress, tick]);
  return { progress: effective, reset };
}
