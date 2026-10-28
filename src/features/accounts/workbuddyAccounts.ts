/**
 * WorkBuddy 账号页 builder（P4c-4）：WB 快照 → AccountsView 的纯映射（零 React / 零 JSX / 零命令）。
 * 判定时刻与忙碌态由快照注入；徽章经 deriveWorkBuddyPoolLoginState 求态；能力只读 accountCapabilitiesFor("workbuddy")。
 */
import { deriveWorkBuddyPoolLoginState, type LoginSlotState } from "../../components/StatusBadges";
import type { WorkBuddyAccountEntryDto, WorkBuddyCheckinAccountStatusDto, WorkBuddyCheckinParticipationDto, WorkBuddySessionHealthDto, WorkBuddySkippedRecordDto,
} from "../../types/product";
import { workbuddyDisplayName } from "../../utils/accountDisplay";
import { formatCreditsPrecise } from "../../utils/format";
import { ACCOUNT_TEXTS, accountCapabilitiesFor, type AccountActionView, type AccountBadgeView, type AccountMetricView, type AccountRowView, type AccountsEmptyView, type AccountsFiltersView, type AccountsOptionView, type AccountsView, type AccountsSkippedRecordsView, type AccountTone } from "./config";

/**
 * 归档筛选档键（FIX-10，DIFF-1 #10）：后端 workbuddy_commands.rs 明确「归档过滤由前端执行」，
 * 全量返回带 archived 标记，故隐藏归档账号必须由本页给档位。键即 testid 后缀
 * （account-filter-all / -active / -archived），沿用 TRAE attention 档的同一命名习惯。
 * active = 在册（非归档），与详情页归档开关的「在册」一词同源（detailView ARCHIVE_WORDS.off）。
 */
export type WorkBuddyFilter = "all" | "active" | "archived";

/** 忙碌态：builder 只用来算 disabled；按钮忙碌文案覆盖由页面负责。 */
export interface WorkBuddyAccountsBusy {
  readonly loading: boolean; // 首读
  readonly refreshing: boolean; // 页头「刷新」
  readonly renewing: boolean; // 「刷新登录凭据」
  readonly health: boolean; // 「健康检测」
  readonly capturing: boolean; // 「保存当前登录账号」
  readonly switching: boolean; // 切号执行中
  readonly preview: boolean; // 切号影响面预览中
  readonly login: boolean; // 等待浏览器授权中（loginAttemptId 非空）
  /** WB-ALIGN：页头「刷新额度」在跑（TRAE 有该入口，WB 此前只有逐账号余额重查的命令、没有按钮）。 */
  readonly credits: boolean;
  /** WB-GAP-1：页头「重试会话过户」在跑（预览与执行都算）。 */
  readonly transfer: boolean;
}

/** 聚合页面需要的所有已取回数据：builder 只消费，不发起任何读取。 */
export interface WorkBuddyAccountsSnapshot {
  readonly sessionHealth: WorkBuddySessionHealthDto | null; // get_workbuddy_session_health；null = 未读到
  readonly pool: readonly WorkBuddyAccountEntryDto[]; // list_workbuddy_accounts（档案字段全量，归档不预过滤）
  /** FIX-POOL-BAD：池容器里读不出来而被跳过的记录（只报告，不进账号列表）。 */
  readonly skippedRecords?: readonly WorkBuddySkippedRecordDto[];
  readonly checkinOverview: readonly WorkBuddyCheckinAccountStatusDto[]; // get_workbuddy_checkin_overview（逐账号余额面）
  /** 自动签到参与集（list_workbuddy_checkin_accounts；矩阵 #46）：null/缺省 = 未读到 → 详情页给中性说明。 */
  readonly participation?: readonly WorkBuddyCheckinParticipationDto[] | null;
  /** FIX-10 归档筛选档（全部 / 在册 / 已归档）：后端全量返回 archived 标记，过滤只在前端。 */
  readonly filter: WorkBuddyFilter;
  readonly sort: "added" | "name" | "checkin"; // U-2 排序档（WB-ALIGN：补齐签到档；偏好持久化在页面）
  readonly busy: WorkBuddyAccountsBusy;
  readonly nowUnixSeconds: number; // 纯函数不读时钟：凭据判定时刻由调用方注入
}

/** 行 testid 锚点：逐字抄旧实现（WorkBuddyPanel L421-423 / L396 / L430）。 */
export function workbuddyRowTestIds(profileId: string, accountId: string): {
  readonly row: string; readonly action: string; readonly selected: string; readonly credits: string; readonly archived: string;
} {
  return {
    row: `workbuddy-pool-card-${profileId}`,
    action: `workbuddy-switch-${profileId}`,
    selected: `workbuddy-pool-current-${profileId}`,
    credits: `workbuddy-credits-${accountId}`, // 旧实现按 account_id 而非 profile_id
    archived: `workbuddy-archived-${profileId}`,
  };
}

const CAPS = accountCapabilitiesFor("workbuddy");
// 凭据槽枚举态 → 词与色档（FIX-19 四色语义；词逐字抄 WorkBuddyPoolSlotBadge）。
// 绿(ok)=正常；琥珀(warn)=已过期/待确认（需处理）；红(danger)=需重登；灰(neutral)=未登录（未知态保持中性）。
const POOL_SLOTS: Record<LoginSlotState, readonly [string, AccountTone]> = {
  ok: ["正常", "ok"], expired: ["已过期", "warn"], relogin: ["需重登", "danger"], pending: ["待确认", "warn"], signed_out: ["未登录", "neutral"],
};
/** 归档标记（旧 L426-433）：与凭据槽并列的独立标记，不占槽位。 */
const ARCHIVED: AccountBadgeView = { text: "已归档", tone: "neutral" };
/** 当前客户端登录账号（旧 L356-357：health.uid 与池 account_id 同源）。 */
const CURRENT: AccountBadgeView = { text: "使用中", tone: "accent" };
/** P2-2 副本发现账号（尚未入池）：琥珀=需用户处理，与凭据槽并列不占槽位。 */
const DISCOVERED: AccountBadgeView = { text: "待保存", tone: "warn" };
// 排序档键与文案逐字抄 shared/account/AccountListControls（本文件不 import UI 组件）。
const SORT_KEYS = ["added", "name", "checkin"] as const;
const SORT_LABELS = { added: "添加顺序", name: "名称", checkin: "签到状态" } as const;

/** Unix 秒 → 本地「日期 时:分」；0 = 未知返回 null（旧 L53-62 同口径）。 */
const fmtUnixTime = (unixSeconds: number): string | null => unixSeconds
  ? new Date(unixSeconds * 1000).toLocaleString(undefined, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
  : null;

/** 逐账号余额数据面（旧 L372）。 */
const overviewOf = (snapshot: WorkBuddyAccountsSnapshot, profileId: string): WorkBuddyCheckinAccountStatusDto | null =>
  snapshot.checkinOverview.find((row) => row.profile_id === profileId) ?? null;

/**
 * 余额四态（旧 L372-379 逐字）：未获取 / 查询失败 / 余额查询失败 / 真实数值（0 照实显示）。
 * 旧实现四态同一文字色；此处把两个读取失败态提为琥珀（可重试的读取失败，不属凭据失效，故不用红）。
 */
function balanceMetric(row: WorkBuddyCheckinAccountStatusDto | null): AccountMetricView {
  if (row === null) return { label: "积分余额", value: "未获取", tone: "neutral" };
  if (row.error) return { label: "积分余额", value: "查询失败", tone: "warn" };
  if (row.credits_balance == null) return { label: "积分余额", value: "余额查询失败", tone: "warn" };
  // 服务端给带小数的字符串（2103.03000072），官方客户端用 toFixed(2) 显示 2103.03。
  // 走 formatCreditsPrecise（2 位小数），与官方口径一致；TRAE 侧仍用 1 位的 formatCredits。
  return { label: "积分余额", value: formatCreditsPrecise(row.credits_balance), tone: "neutral" };
}

/** meta 行（旧 L408-416）：有效期 / 更新于 / 本期累计 / 脱敏手机号，空段不进文案。 */
function metaFor(account: WorkBuddyAccountEntryDto, row: WorkBuddyCheckinAccountStatusDto | null): string {
  const accum = row && !row.error && row.total_credits != null ? ` · 本期签到累计 ${row.total_credits}` : "";
  const phone = account.masked_phone ? ` · ${account.masked_phone}` : "";
  return `登录有效期至 ${fmtUnixTime(account.access_token_expires_at_unix_seconds) ?? "未知"} · 更新于 ${fmtUnixTime(account.last_updated_at_unix_seconds) ?? "未知"}${accum}${phone}`;
}

/** 池行（旧 L351-448）：单槽凭据徽章 + 归档标记 + 余额指标 + 切号动作。 */
function poolRow(account: WorkBuddyAccountEntryDto, snapshot: WorkBuddyAccountsSnapshot): AccountRowView {
  const slot = POOL_SLOTS[deriveWorkBuddyPoolLoginState({
    access_expires_at_unix_seconds: account.access_token_expires_at_unix_seconds,
    refresh_expires_at_unix_seconds: account.refresh_token_expires_at_unix_seconds,
    now_unix_seconds: snapshot.nowUnixSeconds,
  })];
  const current = snapshot.sessionHealth !== null && snapshot.sessionHealth.uid === account.account_id;
  const overviewRow = overviewOf(snapshot, account.profile_id);
  // P2-2：副本发现来的账号尚未入池（只有明文元数据，没有可用令牌），
  // 标记「待保存」并禁用切号——把用户引到「保存当前登录账号」这条唯一可行路径。
  const discovered = Boolean(account.discovered_from);
  return {
    // 发现来的账号没有可用昵称（.info 的 nickname 是加密信封），统一给可理解的
    // 自然语言标签；具体是哪一份由 meta 行的「更新于」时间区分。
    id: account.profile_id, displayName: discovered ? "未保存的账号" : workbuddyDisplayName(account), archived: account.archived,
    // 行「使用中」= 当前客户端登录账号（health.uid 与池 account_id 同源）；页面据此给不可见锚点。
    current,
    subtitle: metaFor(account, overviewRow),
    badges: [...(CAPS.archiveTag && account.archived ? [ARCHIVED] : []), { text: slot[0], tone: slot[1] },
      ...(discovered ? [DISCOVERED] : []), ...(current ? [CURRENT] : [])],
    metrics: CAPS.creditsColumn ? [balanceMetric(overviewRow)] : [],
    // 当前账号渲染「使用中」chip 替代动作（旧 SharedAccountEntry L89-104 同语义）。
    actions: current ? [] : [{
      id: `workbuddy-switch-${account.profile_id}`, label: "切换到此账号", kind: "primary",
      disabled: discovered
        ? { reason: "该账号还没保存，先在客户端登录它再点「保存当前登录账号」" }
        : snapshot.busy.switching || snapshot.busy.preview ? { reason: "切换正在进行中" } : undefined,
    }],
  };
}

/** 页头（旧 L458-528）：刷新 / 刷新登录凭据 / 健康检测 / 保存当前登录账号 / 添加账号（等待中可取消）。 */
function headerFor(snapshot: WorkBuddyAccountsSnapshot, savedCount: number): AccountsView["header"] {
  const { busy } = snapshot;
  const wait = busy.loading || busy.capturing || busy.login;
  // 客户端未登录时捕获必然失败（旧 L321）：UI 提前禁用并给原因。
  const captureBlocked = snapshot.sessionHealth !== null && snapshot.sessionHealth.status !== "active";
  const actions: AccountActionView[] = [
    { id: "workbuddy-refresh", label: ACCOUNT_TEXTS.refreshLocal, kind: "ghost", disabled: busy.refreshing || busy.loading ? { reason: "正在读取账号信息" } : undefined },
    { id: "workbuddy-renew-credentials", label: "刷新登录凭据", kind: "ghost",
      // P2-2：续期按池记录定位，副本发现账号不算「已保存」——只靠发现账号时按钮仍禁用。
      disabled: busy.renewing || busy.loading || savedCount === 0 ? { reason: savedCount === 0 ? "还没有已保存的账号" : "刷新正在进行中" } : undefined },
    { id: "workbuddy-deep-health-button", label: ACCOUNT_TEXTS.healthCheck, kind: "ghost", disabled: busy.health || busy.loading ? { reason: "健康检测正在进行中" } : undefined },
    // WB-ALIGN：逐账号积分余额重查（TRAE 有「刷新额度」入口，WB 此前命令在、按钮缺）。
    // 与 TRAE 同文案、同目标解析（选中行优先，否则全池）。
    { id: "workbuddy-refresh-credits", label: ACCOUNT_TEXTS.refreshCredits, kind: "ghost",
      disabled: busy.credits || busy.loading || savedCount === 0 ? { reason: savedCount === 0 ? "还没有已保存的账号" : "额度刷新正在进行中" } : undefined },
    // WB-GAP-1：切号内自动过户失败后的人工补救入口（dry_run 预览 → 确认 → 执行）。
    // 不挂在行上：过户方向由后端按登录日志判定，与选中行无关。
    { id: "workbuddy-transfer-retry", label: "重试会话过户", kind: "ghost",
      disabled: busy.transfer ? { reason: "过户正在进行中" } : undefined },
    { id: "workbuddy-capture-button", label: "保存当前登录账号", kind: "ghost",
      disabled: captureBlocked ? { reason: "WorkBuddy 客户端当前未登录，请先在客户端中登录" } : wait ? { reason: "登录或保存正在进行中" } : undefined },
    { id: "workbuddy-add-account-button", label: busy.login ? ACCOUNT_TEXTS.addAccountBusy : ACCOUNT_TEXTS.addAccount, kind: "primary",
      disabled: busy.login || busy.capturing || busy.loading ? { reason: "登录或保存正在进行中" } : undefined },
  ];
  if (busy.login) actions.push({ id: "workbuddy-login-cancel", label: "取消等待", kind: "ghost" });
  // 旧页面页头无徽章（本机加密说明由 WB 健康卡承担，不臆造）：诚实留空。
  return { title: ACCOUNT_TEXTS.pageTitle, badges: [], actions };
}

/**
 * 归档筛选档（FIX-10）：全部 / 在册 / 已归档。计数口径 = 本档命中数（与可见行同源，
 * 不拿池总数冒充）；全部档不给计数（与 TRAE attention 档同习惯：只给有区分度的档计数）。
 * 沿用 TRAE 的「filter × count」写法，选项顺序固定，testid 由 key 派生。
 */
const FILTER_KEYS: readonly WorkBuddyFilter[] = ["all", "active", "archived"];
const FILTER_LABELS: Record<WorkBuddyFilter, string> = { all: "全部", active: "在册", archived: "已归档" };

/** 本档命中的账号（all = 原池；active = 非归档；archived = 归档）。 */
export function workbuddyFilteredPool(pool: readonly WorkBuddyAccountEntryDto[], filter: WorkBuddyFilter): readonly WorkBuddyAccountEntryDto[] {
  if (filter === "active") return pool.filter((account) => !account.archived);
  if (filter === "archived") return pool.filter((account) => account.archived);
  return pool;
}

/** 控件行（旧 L540-549 无过滤行）：FIX-10 起给归档筛选三档；排序档按 checkinSort 裁剪。 */
function filtersFor(snapshot: WorkBuddyAccountsSnapshot): AccountsFiltersView {
  const sortOptions: AccountsOptionView[] = SORT_KEYS
    .filter((key) => key !== "checkin" || CAPS.checkinSort)
    .map((key) => ({ key, label: SORT_LABELS[key], count: null }));
  const options: AccountsOptionView[] = CAPS.archiveFilter
    ? FILTER_KEYS.map((key) => ({
      key, label: FILTER_LABELS[key],
      // 全部档不计数：池总数已由 section-caption「N 个」承载，重复一个数字只会误导。
      count: key === "all" ? null : workbuddyFilteredPool(snapshot.pool, key).length,
    }))
    : [];
  return { options, active: snapshot.filter, sortOptions, sort: snapshot.sort };
}

/** 空态（旧 L553-556 逐字）：testId 沿用旧实现的空态类名（旧实现无 data-testid）。 */
const EMPTY: AccountsEmptyView = { description: ACCOUNT_TEXTS.emptyWorkbuddy, actionLabel: null, testId: "workbuddy-page__empty" };
/**
 * 过滤空态（FIX-10）：只说明「本档没有」，绝不冒充「一个账号都没有」——
 * 前者给的是换档线索，后者会让用户以为账号被删了。独立 testId 让两者在 DOM 上可分。
 */
const FILTERED_EMPTY: Record<"active" | "archived", AccountsEmptyView> = {
  active: { description: ACCOUNT_TEXTS.emptyWorkbuddyActive, actionLabel: null, testId: "workbuddy-page__empty-filtered" },
  archived: { description: ACCOUNT_TEXTS.emptyWorkbuddyArchived, actionLabel: null, testId: "workbuddy-page__empty-filtered" },
};

/** 快照 → 账号页视图模型（纯函数：同一快照恒得同一视图）。 */
/** FIX-POOL-BAD：被跳过的池记录提示（null = 全部正常）。 */
function skippedRecordsFor(snapshot: WorkBuddyAccountsSnapshot): AccountsSkippedRecordsView | null {
  const skipped = snapshot.skippedRecords ?? [];
  if (skipped.length === 0) return null;
  return {
    count: skipped.length,
    fileNames: skipped.map((record) => record.file_name),
    title: `有 ${skipped.length} 个账号记录无法读取`,
    description: "这些记录不是账号，未计入上方列表。可能是保存时中断或文件损坏；在客户端重新登录该账号后再保存即可修复。文件不会被自动删除。",
    testId: "account-center__skipped-records",
  };
}

/** 展示名本地化比较（旧 L347-350 同口径）。 */
const byWbName = (a: WorkBuddyAccountEntryDto, b: WorkBuddyAccountEntryDto): number =>
  workbuddyDisplayName(a).localeCompare(workbuddyDisplayName(b), "zh-Hans-CN");

/** 今日签到态（WB-ALIGN）：未读到/读取失败一律按「未签」参与排序，不猜成已签。 */
const wbCheckedIn = (snapshot: WorkBuddyAccountsSnapshot, account: WorkBuddyAccountEntryDto): boolean =>
  overviewOf(snapshot, account.profile_id)?.today_checked_in === true;

/**
 * 排序（WB-ALIGN 补齐 checkin 档）：added=池原序（注册表顺序）；name=展示名本地化比较（旧 L347-350）；
 * checkin=未签在前、同档按名称（与 TRAE 的签到档同一口径，便于两产品互看）。
 */
function sortPool(snapshot: WorkBuddyAccountsSnapshot): readonly WorkBuddyAccountEntryDto[] {
  if (snapshot.sort === "name") return [...snapshot.pool].sort(byWbName);
  if (snapshot.sort !== "checkin") return snapshot.pool;
  return [...snapshot.pool].sort((a, b) =>
    (Number(wbCheckedIn(snapshot, a)) - Number(wbCheckedIn(snapshot, b))) || byWbName(a, b));
}

export function buildWorkBuddyAccountsView(snapshot: WorkBuddyAccountsSnapshot): AccountsView {
  // 排序：added=池原序；name=展示名；checkin=未签在前（WB-ALIGN 补齐）。
  const sorted = sortPool(snapshot);
  // FIX-10：归档隐藏只在前端（后端全量返回 archived 标记）——先按档过滤再算行与计数。
  const visible = workbuddyFilteredPool(sorted, snapshot.filter);
  return {
    header: headerFor(snapshot, snapshot.pool.filter((account) => !account.discovered_from).length),
    // 旧页面无摘要指标行：计数走骨架 section-caption（旧 L539），诚实留 null。
    stats: null,
    filters: filtersFor(snapshot),
    rows: visible.map((account) => poolRow(account, snapshot)),
    // FIX-10 计数口径 = 过滤后数量（选中档的可见行数），不是池总数。
    totalCount: visible.length,
    // 批量动作全在页头（旧布局），列表层无独立动作行。
    listActions: [],
    // 空态三选一：池里本来就没有账号 → 引导添加；本档没命中 → 只报本档为空。
    empty: snapshot.pool.length > 0 && visible.length === 0 && snapshot.filter !== "all"
      ? FILTERED_EMPTY[snapshot.filter] : EMPTY,
    // 详情分区（旧 WorkBuddyAccountDetail 六区）归 P4c-7，本 builder 不臆造。
    detail: [],
    // FIX-POOL-BAD：池容器里读不出来的记录如实提示（坏记录不是账号，不进 rows）。
    skippedRecords: skippedRecordsFor(snapshot),
  };
}