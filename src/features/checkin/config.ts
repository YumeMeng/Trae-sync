import type { CheckinSlotState } from "../../components/StatusBadges";
import type { CheckinSnapshot } from "../../platform/checkin";
import { CURRENT_PRODUCT_ID } from "../../types/product";
import { traeCheckinView } from "./traeCheckin";
import { workbuddyCheckinView } from "./workbuddyCheckin";

/**
 * 签到页的产品差异（P4b-2）：**全部**收敛为 features/checkin 下的声明式配置。
 *
 * 页面（CheckinPage.tsx）只渲染本文件导出的视图模型，不做任何产品判断——
 * 每产品「显示哪些状态行 / 哪些列 / 哪些按钮 / 状态文案怎么说」都是登记表里
 * 的一行。新增产品 = 加一条登记 + 一个 builder，页面一行不改。
 */

// ===== 视图模型 =====

/** 行内状态徽章：slot = 复用 G10 签到槽六态；text = 行级故障的诚实文案。 */
export type CheckinRowBadge =
  | { readonly kind: "slot"; readonly state: CheckinSlotState }
  | { readonly kind: "text"; readonly word: string; readonly hint: string };

/** 单个账号行：两产品数据面归一后的展示输入。 */
export interface CheckinRowView {
  readonly profileId: string;
  readonly displayName: string;
  /** null = 该产品此形态不显示徽章列。 */
  readonly badge: CheckinRowBadge | null;
  /** 行内元信息（额度/连签等）；空串 = 不显示。 */
  readonly meta: string;
  /** 今日是否已签（null = 状态未知）。 */
  readonly checkedIn: boolean | null;
  /** 行级错误（fail-soft 产品）：非空 = 该行状态不可信、不可单签。 */
  readonly error: string | null;
}

/** 列开关：哪些列显示（产品差异只体现在「有没有这个数据」）。 */
export interface CheckinColumns {
  readonly selection: boolean;
  readonly badge: boolean;
  readonly meta: boolean;
  readonly inlineAction: boolean;
}

/** 动作键：页面按此映射到执行通道（不是产品判断）。 */
export type CheckinActionKey = "run-all" | "run-pending" | "run-selected" | "cancel";

export interface CheckinActionView {
  readonly key: CheckinActionKey;
  readonly label: string;
  readonly tone: "primary" | "secondary" | "quiet";
  readonly enabled: boolean;
  readonly testId: string;
}

/** 状态行：一句话说清当前状态（长说明改状态，不堆段落）。 */
export interface CheckinStatusView {
  readonly testId: string;
  readonly text: string;
  /** warn = 需要处理（琥珀/红），info = 中性说明。 */
  readonly tone: "info" | "warn";
}

/** 通知文案（操作结果一律经 notify 发出；前缀取产品展示名）。 */
export interface CheckinTexts {
  readonly notificationPrefix: string;
  readonly runSuccess: string;
  readonly runPartial: string;
  readonly runFailure: string;
}

/** 今日自动批次台账（两产品字段同构）。 */
export interface CheckinLedgerView {
  readonly running: boolean;
  readonly total: number;
  readonly completed: number;
  readonly failed: number;
  readonly skipped: number;
}

/** 自动签到状态（两产品 DTO 的共同子集）。 */
export interface CheckinAutoStatusView {
  readonly enabled: boolean;
  readonly daily_time_hhmm: string;
  readonly ledger: CheckinLedgerView | null;
}

/** 签到页视图模型：页面唯一渲染输入。 */
export interface CheckinView {
  readonly productId: string;
  /** 页面标题（≤8 字）。 */
  readonly title: string;
  readonly statuses: readonly CheckinStatusView[];
  /** 读取失败态（失败才展开：一句结论 + 重试动作）。 */
  readonly error: {
    readonly description: string;
    readonly retryLabel: string;
    readonly testId: string;
  } | null;
  readonly rows: readonly CheckinRowView[];
  readonly columns: CheckinColumns;
  readonly listVariant: "flow" | "plain";
  readonly actions: readonly CheckinActionView[];
  /** 默认勾选集（真实=全量；参与制产品=有效参与集）。 */
  readonly defaultSelection: readonly string[];
  /** 今日未签集（补签按钮的数据口径）。 */
  readonly pendingIds: readonly string[];
  readonly empty: {
    readonly description: string;
    readonly actionLabel: string;
    readonly actionPage: "accounts";
    readonly testId: string;
  } | null;
  readonly refresh: {
    readonly label: string;
    readonly enabled: boolean;
    readonly hint: string;
    readonly testId: string;
  } | null;
  readonly texts: CheckinTexts;
  /** true = 产品未登记（FIX-13 / M-7）：页面渲染「该产品暂不支持」占位，不套用任一产品能力。 */
  readonly unsupportedProduct?: true;
}

/** 空视图：数据未到位时的中性形态（标题保留，主体不出）。 */
export const EMPTY_VIEW: CheckinView = {
  productId: CURRENT_PRODUCT_ID,
  title: "签到",
  statuses: [],
  error: null,
  rows: [],
  columns: { selection: true, badge: false, meta: false, inlineAction: false },
  listVariant: "flow",
  actions: [],
  defaultSelection: [],
  pendingIds: [],
  empty: null,
  refresh: null,
  texts: {
    notificationPrefix: "TRAE",
    runSuccess: "签到流程已完成。",
    runPartial: "部分签到未完成，请查看逐账号结果。",
    runFailure: "签到未完成，请稍后重试。",
  },
};

/**
 * 通知文案登记表（P4b-3）：页面持有执行状态（勾选/批次/事件）时需要
 * 在产品差异之外独立取文案——builder 与页面共用同一份事实，不各写一遍。
 */
const VIEW_TEXTS: Record<string, CheckinTexts> = {
  [CURRENT_PRODUCT_ID]: {
    notificationPrefix: "TRAE",
    runSuccess: "签到流程已完成。",
    runPartial: "部分签到未完成，请查看逐账号结果。",
    runFailure: "签到未完成，请稍后重试。",
  },
  workbuddy: {
    notificationPrefix: "WorkBuddy",
    runSuccess: "签到批次完成（已签账号幂等跳过，结果见各行）。",
    runPartial: "部分签到未完成，详见各行结果与通知。",
    runFailure: "签到未完成，请稍后重试。",
  },
};

/** 未登记产品的页面占位句（FIX-13 / M-7）：一句说清「暂不支持」，不暗示任一产品能力。 */
export const UNSUPPORTED_CHECKIN_TITLE = "该产品暂不支持签到。";
/** 未登记产品的通知文案（FIX-13 / M-7 fail-closed）：无产品前缀，不冒充 TRAE / WB 任一展示名。 */
export const UNSUPPORTED_CHECKIN_TEXTS: CheckinTexts = {
  notificationPrefix: "", runSuccess: "操作已完成。",
  runPartial: "部分操作未完成，请稍后重试。", runFailure: "操作未完成，请稍后重试。",
};

/** 按产品取通知文案（未登记产品给中性文案，不借任一产品的展示名）。 */
export function checkinTextsFor(productId: string): CheckinTexts {
  return VIEW_TEXTS[productId] ?? UNSUPPORTED_CHECKIN_TEXTS;
}

/** 页面渲染输入：勾选集与执行中由页面持有，视图由此求得（纯映射）。 */
export interface CheckinViewInput {
  readonly selection: readonly string[];
  readonly busy: boolean;
  /**
   * 自动签到状态覆盖（P4b-3）：事件回填后的台账优先于快照值。
   * undefined = 尚未接管（用快照），null = 本产品无自动签到数据。
   */
  readonly autoOverride?: CheckinAutoStatusView | null;
}

/** 快照 → 自动签到状态（页面首帧基线；无数据产品返回 null）。 */
export function autoStatusOf(snapshot: CheckinSnapshot): CheckinAutoStatusView | null {
  // FIX-20：未登记产品的空快照没有任何台账（读取器已 fail-closed，零 IPC）。
  if (snapshot.kind === "unsupported") return null;
  if (snapshot.kind === "trae") {
    const auto = snapshot.trae.auto;
    return auto === null
      ? null
      : { enabled: auto.enabled, daily_time_hhmm: auto.daily_time_hhmm, ledger: auto.ledger };
  }
  const auto = snapshot.workbuddy.auto;
  return auto === null
    ? null
    : { enabled: auto.enabled, daily_time_hhmm: auto.daily_time_hhmm, ledger: auto.ledger };
}

// ===== 状态文案映射（两产品同一套词，差异只在测试锚点） =====

/** 今日自动批次台账文案；与设置页同一口径。 */
function autoLedgerLabel(ledger: CheckinLedgerView | null): string {
  if (ledger === null) return "今日尚未发起";
  const parts = [`成功 ${ledger.completed}/${ledger.total}`];
  if (ledger.failed > 0) parts.push(`失败 ${ledger.failed}`);
  if (ledger.skipped > 0) parts.push(`跳过 ${ledger.skipped}`);
  return ledger.running ? `今日执行中（${parts.join("，")}）` : `今日已完成（${parts.join("，")}）`;
}

/** 自动签到状态行（关闭时只说关闭；开启时附今日台账）。 */
export function autoStatusLine(
  auto: CheckinAutoStatusView | null,
  testId: string,
): CheckinStatusView | null {
  if (auto === null) return null;
  const head = auto.enabled ? `每日 ${auto.daily_time_hhmm} 触发` : "已关闭";
  const tail = auto.enabled ? ` · ${autoLedgerLabel(auto.ledger)}` : "";
  return { testId, text: `自动签到：${head}${tail}`, tone: "info" };
}

/** 短日期（月-日 时:分）；无法解析给「时间不可用」，不给假时间。 */
export function formatShortDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间不可用";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

/** 额度数值格式化：保留 1 位小数（与账号页同口径）。 */
export function formatCreditsValue(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

// ===== 产品登记表（声明式：键是产品协议值，值是视图 builder） =====

type ViewBuilder = (
  snapshot: CheckinSnapshot,
  input: CheckinViewInput,
  productId: string,
) => CheckinView;

const VIEW_BUILDERS: Record<string, ViewBuilder> = {
  [CURRENT_PRODUCT_ID]: traeCheckinView,
  workbuddy: workbuddyCheckinView,
};
/**
 * 状态行取值（P4b-3）：事件回填值优先（autoOverride 已接管时），
 * 否则用快照里的自动签到状态。builder 各自调用，页面不重复判断。
 */
export function autoFor(
  input: CheckinViewInput,
  snapshotAuto: CheckinAutoStatusView | null,
): CheckinAutoStatusView | null {
  return input.autoOverride === undefined ? snapshotAuto : input.autoOverride;
}

/** 未登记产品的占位视图（FIX-13 / M-7 fail-closed）：无行、无动作、无默认勾选，只留一句「暂不支持」。 */
export const UNSUPPORTED_VIEW: CheckinView = {
  productId: "", title: "签到", statuses: [], error: null, rows: [],
  columns: { selection: false, badge: false, meta: false, inlineAction: false }, listVariant: "plain",
  actions: [], defaultSelection: [], pendingIds: [], empty: null, refresh: null,
  texts: UNSUPPORTED_CHECKIN_TEXTS, unsupportedProduct: true,
};

/**
 * 按产品解析签到视图模型（页面唯一的产品差异入口；快照未到位返回空视图）。
 * FIX-13 / M-7 fail-closed：未登记产品一律占位视图——不再回退 TRAE builder
 * （旧行为会把 TRAE 的签到行与批次动作套到未知产品上）。
 */
export function checkinViewFor(
  productId: string,
  snapshot: CheckinSnapshot | null,
  input: CheckinViewInput,
): CheckinView {
  if (snapshot === null) return { ...EMPTY_VIEW, productId };
  const builder = VIEW_BUILDERS[productId];
  if (builder === undefined) return { ...UNSUPPORTED_VIEW, productId };
  // 产品标识由登记表注入：builder 只描述差异，不自带第二份产品事实。
  return builder(snapshot, input, productId);
}
