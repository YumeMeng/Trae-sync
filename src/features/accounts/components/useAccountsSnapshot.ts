import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  isSnapshotFresh, payloadOf, readAccountsSnapshot, writeSnapshotCache,
  type AccountsReadMode, type AccountsSnapshotCacheEntry,
} from "../../../platform/accountsSnapshot";
import { safeUiErrorMessage } from "../../../utils/safeUiError";
import type { TraeAccountsSnapshot } from "../traeAccounts";
import type { WorkBuddyAccountsSnapshot } from "../workbuddyAccounts";

/**
 * 账号页快照读取 hook（P4c-5a）：代次守卫防竞态、按产品缓存、refreshLocal 只重读
 * 本机缓存（零网络命令）。只产出数据面——filter/sort/busy/nowUnixSeconds 由页面与
 * 动作 hook 注入后合成 builder 快照。读取失败不静默成空数组：主读取失败清 snapshot
 * 并暴露 error（旧 L281-286 同纪律）。
 *
 * 读取器与缓存门禁在 platform/accountsSnapshot（FIX-18 抽出，同时守住 hook 行数预算）。
 *
 * FIX-18（账号页每次进入全量重拉导致卡顿）：
 * 1. 按产品缓存 + stale-while-revalidate：页面用 hidden 保持挂载，重新进入时先把缓存
 *    数据上屏，再按新鲜度决定是否后台校验；骨架只在「本产品没有任何可渲染数据」时出现。
 * 2. 新鲜度门禁：上次**全量**读取成功距今 < 60 秒即跳过重拉；local 刷新不推进该时刻。
 * 3. 手动刷新（页头 refresh-local / 错误卡「重新读取」）走 local 读取，不经过门禁。
 * 4. 切产品照旧清屏并重拉：缓存键 = productId，旧产品数据不得漏进新产品首帧，
 *    产品切换一律重拉（不把上一产品留下的新鲜度当成本产品的新鲜度）。
 */

/** 数据面 = builder 快照去掉页面自持字段（排序/过滤/忙碌位/判定时刻）。 */
export type TraeAccountsData = Omit<TraeAccountsSnapshot, "filter" | "sort" | "busy" | "nowUnixSeconds">;
export type WorkBuddyAccountsData = Omit<WorkBuddyAccountsSnapshot, "filter" | "sort" | "busy" | "nowUnixSeconds">;
/** 与 registry.AccountsSnapshot 同形（判别字段 + 同名载荷键）：页面补 UI 字段即得快照。 */
export type AccountsData =
  | { readonly productId: "trae_cn"; readonly trae: TraeAccountsData }
  | { readonly productId: "workbuddy"; readonly workbuddy: WorkBuddyAccountsData };

export interface AccountsSnapshotResult {
  /** 已取回数据面；null = 未读到（加载中 / 已清态 / 未登记产品 / 主读取失败）。 */
  readonly snapshot: AccountsData | null;
  /** 是否在等第一份数据：仅「本产品没有任何可渲染数据」时为真，后台校验一律不置位。 */
  readonly loading: boolean;
  /** 读取失败的人话原因（主读取失败或旁路读取失败）；有原因即表示本次读取不完整。 */
  readonly error: string | null;
  /** 纯缓存刷新：只重读本机缓存，零网络命令；失败同样落 error。不受新鲜度门禁限制。 */
  readonly refreshLocal: () => Promise<void>;
}

/** @param productId 与 registry / 能力表同键的产品；@param active 页面可见才读取。 */
export function useAccountsSnapshot(productId: string, active: boolean): AccountsSnapshotResult {
  const [snapshot, setSnapshot] = useState<AccountsData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 代次守卫：每次读取领票，落地前比对；晚到的旧请求一律丢弃（旧 L204-214 同法）。
  const generation = useRef(0);
  // 按产品缓存（FIX-18）：跨「隐藏 → 再进入」与「切产品 → 切回来」复用，键 = productId。
  // 缓存与 state 分离：清屏只清可见态，不清缓存——否则重新进入仍要全量重拉。
  const cache = useRef(new Map<string, AccountsSnapshotCacheEntry>());
  // 渲染期写入的读取快照：load 经 ref 取上一次数据与可见性，state 不进依赖。
  const latest = useRef({ active, snapshot });
  latest.current = { active, snapshot };
  // 上次在可见态读取的产品：切产品一律重拉（不吃 TTL），重新进入才吃门禁。
  const seenProduct = useRef(productId);
  // 产品切换：立即作废在途读取并换屏，旧产品数据不得泄露到新首帧；
  // 目标产品自己有缓存就先上屏（切回原产品时秒开），由可见性 effect 决定是否校验。
  useLayoutEffect(() => {
    generation.current += 1;
    setSnapshot(cache.current.get(productId)?.data ?? null);
    setError(null);
    setLoading(false);
  }, [productId]);
  const load = useCallback(async (mode: AccountsReadMode) => {
    const read = readAccountsSnapshot(productId, mode, payloadOf(cache.current.get(productId), productId));
    if (read === null) return; // 未登记产品 fail-closed：不猜数据面（页面按 registry 空视图渲染）。
    const ticket = ++generation.current;
    // loading 只在当前没有任何可渲染数据时置位（首读 / 上次失败后重试）：已有数据时
    // 校验走后台，不闪骨架；也不看缓存，否则失败后重试永远进不了忙碌态。
    const visibleNow = latest.current.snapshot;
    setLoading(visibleNow === null || visibleNow.productId !== productId);
    setError(null);
    try {
      const next = await read.result;
      // 缓存不依赖代次：读到的数据对本产品有效，即使已被换代（页面隐藏 / 切产品）也留用。
      writeSnapshotCache(cache.current, productId, next.data, mode, Date.now());
      if (ticket === generation.current) {
        // 旁路失败不清数据：数据面照旧落地，失败原因进 error（页面保留位据此通知，不退回空列表）。
        setSnapshot(next.data as AccountsData);
        setError(next.errors.length === 0 ? null : next.errors.join("；"));
      }
    } catch (reason: unknown) {
      // 主读取失败不得静默成空数组：清快照 + 暴露原因，由页面渲染错误态。
      if (ticket === generation.current) {
        setSnapshot(null);
        setError(safeUiErrorMessage(reason, read.failure));
      }
    } finally {
      if (ticket === generation.current) setLoading(false);
    }
  }, [productId]);
  useEffect(() => {
    if (!active) return; // 隐藏不清态：可见态与缓存都留着，再进入零等待（FIX-18）。
    const cached = cache.current.get(productId);
    const productChanged = seenProduct.current !== productId;
    seenProduct.current = productId;
    // 可见态为空（切产品回来 / 上次读取失败）但有缓存：先上屏，再决定是否校验。
    if (latest.current.snapshot === null && cached !== undefined) setSnapshot(cached.data as AccountsData);
    // 门禁看「即将可见的数据」（可见态优先，其次刚上屏的缓存），不看本次渲染前的 state。
    const visible = latest.current.snapshot ?? cached?.data ?? null;
    // 新鲜度门禁：非手动刷新、未切产品、已有数据可渲染、上次全量成功在 60 秒内 → 跳过重拉。
    if (!productChanged && visible !== null && isSnapshotFresh(cached, Date.now())) return;
    void load("full");
    return () => { generation.current += 1; }; // 卸载 / 换代作废在途读取
  }, [active, productId, load]);
  const refreshLocal = useCallback(async () => {
    if (!latest.current.active) return;
    await load("local"); // 手动刷新：不经新鲜度门禁，也不推进 fetchedAt。
  }, [load]);
  return { snapshot, loading, error, refreshLocal };
}
