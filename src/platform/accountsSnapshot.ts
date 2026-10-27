import {
  readCheckinCapability, readCheckinOverview, readEnvironmentState, readManagedAccountState, readTraeInstanceStates,
} from "./accounts";
import {
  fetchWorkBuddyCheckinOverview, listWorkBuddyAccounts, listWorkBuddyCheckinAccounts,
  loadWorkBuddySessionHealth,
} from "./workbuddyAdapter";
import { safeUiErrorMessage } from "../utils/safeUiError";
import type {
  AccountProfileDto, CheckinCapabilityDto, CheckinOverviewEntryDto, TraeInstanceStateDto,
} from "../types/account_switch";
import type {
  WorkBuddyAccountEntryDto, WorkBuddyCheckinAccountStatusDto, WorkBuddyCheckinParticipationDto,
  WorkBuddySkippedRecordDto,
  WorkBuddySessionHealthDto,
} from "../types/product";

/**
 * 账号页数据面读取与新鲜度缓存（FIX-18 从 useAccountsSnapshot 抽出）。
 *
 * 为什么在 platform/：① 读取器只做 invoke 转接的编排，与 platform/accounts、
 * platform/workbuddyAdapter 同层；② 账号 feature 目录已到文件数预算上限，读取器
 * 留在 hook 里会撑破 hook 150 行预算、另开文件会撑破目录预算。
 * 分层纪律：本文件只用 types/ 层的 DTO 声明数据面结构，不 import features/；
 * features 侧的 TraeAccountsData / WorkBuddyAccountsData 仍是同一结构的别名，
 * 二者兼容性由 useAccountsSnapshot 的赋值处（TS 结构化检查）守住。
 *
 * FIX-7（Standards M-9）：WB 两路旁路读取（参与集 / 逐账号余额）失败不再用
 * `.catch(() => null / [])` 伪装成「没有」——失败路**保留上次读到的数据**，并把可上屏
 * 原因随数据一起交回（outcome 模式），由页面经保留位通知用户。
 *
 * FIX-18：
 * - 并发：WB 四路读取互不依赖，全部并发发起；失败原因按固定顺序归并。
 * - 新鲜度：TTL 门禁只看**全量**读取成功时刻；local 刷新零网络探测，不推进该时刻。
 */

/** TRAE 数据面（旧 AccountCenterTrae L255-313 / L216-226）；traePool 恒 null = 适配器面未启用。 */
export interface TraeAccountsDataShape {
  readonly capability: CheckinCapabilityDto | null;
  readonly overview: readonly CheckinOverviewEntryDto[];
  readonly loginStates: Readonly<Record<string, TraeInstanceStateDto>>;
  readonly observedProfileId: string | null;
  readonly traePool: null;
  readonly poolStatusLabel: null;
  readonly savedAccounts: readonly AccountProfileDto[];
  readonly savedCurrentProfileId: string | null;
}

/** WB 数据面（旧 WorkBuddyPanel L149-170）。 */
export interface WorkBuddyAccountsDataShape {
  readonly sessionHealth: WorkBuddySessionHealthDto | null;
  readonly pool: readonly WorkBuddyAccountEntryDto[];
  /** FIX-POOL-BAD：池容器里读不出来而被跳过的记录（只报告，不进账号列表）。 */
  readonly skippedRecords?: readonly WorkBuddySkippedRecordDto[];
  readonly checkinOverview: readonly WorkBuddyCheckinAccountStatusDto[];
  /** 参与集：null = 未读到（详情页给中性说明）。 */
  readonly participation?: readonly WorkBuddyCheckinParticipationDto[] | null;
}

/** 与 features 侧 AccountsData 同结构（判别字段 + 同名载荷键）。 */
export type AccountsReadPayload =
  | { readonly productId: "trae_cn"; readonly trae: TraeAccountsDataShape }
  | { readonly productId: "workbuddy"; readonly workbuddy: WorkBuddyAccountsDataShape };

/** 一次读取的结果：数据面 + 旁路读取的失败原因（空数组 = 全部成功）。 */
export interface AccountsReadResult {
  readonly data: AccountsReadPayload;
  readonly errors: readonly string[];
}

/** full=完整读取（含网络探测）；local=纯缓存刷新（不触发任何网络命令）。 */
export type AccountsReadMode = "full" | "local";

/** 新鲜度门禁：上次全量读取成功距今不足此值即跳过重拉（60 秒，FIX-18）。 */
export const ACCOUNTS_SNAPSHOT_TTL_MS = 60_000;

/** 缓存条目：fetchedAt = 上次**全量**成功读取的时刻（毫秒）。 */
export interface AccountsSnapshotCacheEntry {
  readonly data: AccountsReadPayload;
  readonly fetchedAt: number;
}

/** WB 旁路读取失败兜底文案（旁路失败不清数据，只报因）。 */
const WB_PARTIAL_FAILURE = {
  participation: "自动签到参与状态暂时不可读取，请稍后重试。",
  checkinOverview: "签到与积分余额暂时不可读取，请稍后重试。",
} as const;

/** 单路旁路读取的 outcome：成功给数据、失败给原因并保留上次值（FIX-7 / FIX-18）。 */
interface SideRead<T> { readonly value: T; readonly error: string | null }

/** TRAE 读取：四路本地读取并发；逐账号登录态含网络探测，仅 full 且真实模式有账号才发。 */
async function readTrae(mode: AccountsReadMode, previous: unknown): Promise<AccountsReadResult> {
  const [capability, overview, environment, managed] = await Promise.all([
    readCheckinCapability(), readCheckinOverview(), readEnvironmentState(), readManagedAccountState()]);
  // 登录存档健康度含逐账号凭据实调（有网络成本）：纯缓存刷新保留上次结果，仅
  // 完整读取且真实模式有账号才重探测——旧 L296-313 同一门禁，refreshLocal 不联网。
  const states = mode === "local" || !capability.real_http_enabled || overview.length === 0
    ? null : await readTraeInstanceStates({ profileIds: overview.map((entry) => entry.profile_id) });
  const loginStates = states === null ? (previous as TraeAccountsDataShape | null)?.loginStates ?? {}
    : Object.fromEntries(states.map((state) => [state.profile_id, state]));
  return { errors: [], data: { productId: "trae_cn", trae: { capability, overview, loginStates,
    observedProfileId: environment.observed_profile_id, traePool: null, poolStatusLabel: null,
    savedAccounts: managed.saved_accounts, savedCurrentProfileId: managed.current_account.profile_id } } };
}

/**
 * WB 读取：四路互不依赖，全部并发发起；失败原因按固定顺序归并（先参与集后余额），
 * 不因完成先后抖动文案顺序。
 */
async function readWorkBuddy(mode: AccountsReadMode, previous: unknown): Promise<AccountsReadResult> {
  const prior = previous as WorkBuddyAccountsDataShape | null;
  // 参与集（P4c-6b-2e-3）：本地参与表读取（零网络，纯缓存刷新同样重读）；
  // 失败保留上次参与集（不清成「全部未参与」），原因交回上屏。
  const participationRead: Promise<SideRead<WorkBuddyAccountsDataShape["participation"]>> =
    listWorkBuddyCheckinAccounts().then(
      (value): SideRead<WorkBuddyAccountsDataShape["participation"]> => ({ value, error: null }),
      (reason: unknown): SideRead<WorkBuddyAccountsDataShape["participation"]> => ({
        value: prior?.participation ?? null, error: safeUiErrorMessage(reason, WB_PARTIAL_FAILURE.participation) }));
  // 逐账号签到/积分面经客户端运行时查询（有网络成本）：纯缓存刷新保留上次结果；
  // 完整读取失败同样保留上次结果（不清成「没有余额」），原因交回上屏。
  const overviewRead: Promise<SideRead<WorkBuddyAccountsDataShape["checkinOverview"]>> = mode === "local"
    ? Promise.resolve({ value: prior?.checkinOverview ?? [], error: null })
    : fetchWorkBuddyCheckinOverview(null).then(
      (value): SideRead<WorkBuddyAccountsDataShape["checkinOverview"]> => ({ value, error: null }),
      (reason: unknown): SideRead<WorkBuddyAccountsDataShape["checkinOverview"]> => ({
        value: prior?.checkinOverview ?? [], error: safeUiErrorMessage(reason, WB_PARTIAL_FAILURE.checkinOverview) }));
  const [sessionHealth, listing, participation, checkinOverview] = await Promise.all([
    loadWorkBuddySessionHealth(), listWorkBuddyAccounts(), participationRead, overviewRead]);
  const errors = [participation.error, checkinOverview.error].filter((entry): entry is string => entry !== null);
  // FIX-POOL-BAD：坏记录不进账号列表，但必须透出给界面（否则用户只看到少了一个号）。
  return { errors, data: { productId: "workbuddy", workbuddy: { sessionHealth, pool: listing.accounts,
    skippedRecords: listing.skipped_records,
    checkinOverview: checkinOverview.value, participation: participation.value } } };
}

/** 产品读取表：键 = productId，值 = { 载荷键, 读取, 失败兜底文案 }（新增产品只加一行）。 */
const READERS: Record<string, { key: string; read: typeof readTrae; failure: string }> = {
  trae_cn: { key: "trae", read: readTrae, failure: "账号信息暂时不可读取，请稍后重试。" },
  workbuddy: { key: "workbuddy", read: readWorkBuddy, failure: "WorkBuddy 登录状态暂时不可读取，请稍后重试。" },
};

/** 读取一次数据面；未登记产品返回 null（fail-closed：不猜数据面）。 */
export function readAccountsSnapshot(
  productId: string, mode: AccountsReadMode, previous: unknown,
): { readonly result: Promise<AccountsReadResult>; readonly failure: string } | null {
  const reader = READERS[productId];
  return reader === undefined ? null : { result: reader.read(mode, previous), failure: reader.failure };
}

/** 同产品上次数据经载荷键取（纯缓存刷新沿用字段）；不做产品相等判断，调用方保证同产品。 */
export function payloadOf(entry: AccountsSnapshotCacheEntry | undefined, productId: string): unknown {
  if (entry === undefined) return null;
  const key = READERS[productId]?.key;
  return key === undefined ? null : (entry.data as unknown as Record<string, unknown>)[key];
}

/** 新鲜度门禁：上次全量成功在 TTL 内即视为新鲜（无条目一律不新鲜）。 */
export function isSnapshotFresh(entry: AccountsSnapshotCacheEntry | undefined, now: number): boolean {
  return entry !== undefined && now - entry.fetchedAt < ACCOUNTS_SNAPSHOT_TTL_MS;
}

/** 读取落地后写缓存：full 推进新鲜度，local 刷新保留原时刻（零网络探测不能冒充校验）。 */
export function writeSnapshotCache(
  cache: Map<string, AccountsSnapshotCacheEntry>, productId: string,
  data: AccountsReadPayload, mode: AccountsReadMode, now: number,
): void {
  const fetchedAt = mode === "full" ? now : cache.get(productId)?.fetchedAt ?? 0;
  cache.set(productId, { data, fetchedAt });
}
