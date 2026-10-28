import type { OverviewSnapshot } from "../../platform/overview";
import { workbuddyDisplayName } from "../../utils/accountDisplay";
import { formatCredits, formatCreditsPrecise } from "../../utils/format";
import {
  EMPTY_VIEW,
  formatLastActive,
  type OverviewAction,
  type OverviewEvidence,
  type OverviewStat,
  type OverviewStatGroup,
  type OverviewView,
} from "./stats";

/**
 * WorkBuddy 总览的数据面配置：签到与账号（4 指标）+ 对话库（3 指标）。
 *
 * 积分沿用 P19.2③ 双行语义：credits_balance 是余额（随消耗减少），
 * total_credits 是本期签到累计（只增不减）；两行各自独立占位化——
 * 全部未获取 → 占位 + 刷新入口，部分获取 → 合计 known 账号并注明 N/M
 * （假 0 纪律：读不到就写读不到，禁止静默 0）。
 */
/** WB 总览载荷（从 OverviewSnapshot 判别支取出的字段集合）。 */
type WorkBuddyOverviewData = Extract<OverviewSnapshot, { kind: "workbuddy" }>["workbuddy"];

/**
 * 当前登录账号名（WB-GAP-1）：把会话健康的 uid 翻成用户能读的名字。
 * 读不到健康 → 「登录状态未知」（不写「未登录」冒充已登出）；uid 为空 → 「未登录」；
 * 池里没有该 uid（客户端换了号但还没保存）→ 「未保存的账号」。uid 原文一律不上屏。
 */
function loginNameOf(data: WorkBuddyOverviewData): string {
  const { sessionHealth, pool } = data;
  if (sessionHealth === null) return "登录状态未知";
  const uid = sessionHealth.uid.trim();
  if (uid === "") return "未登录";
  const account = pool?.find((row) => row.account_id === uid);
  return account === undefined ? "未保存的账号" : workbuddyDisplayName(account);
}

/**
 * 证据行（WB-GAP-1）：当前登录 + 库内最近活跃，一行事实。
 * 最近活跃取对话库统计的 last_active（WB 侧唯一的全库活跃时刻），读不到即 null（不写假时间）。
 */
function evidenceOf(data: WorkBuddyOverviewData): OverviewEvidence {
  const lastActive = data.libraryStats?.last_active_unix_seconds ?? null;
  return { accountName: loginNameOf(data), lastActive: lastActive === null ? null : formatLastActive(lastActive) };
}

/** 读不到余额时的刷新入口（TRAE 侧无此入口，WB 独有）。 */
function refreshOf(rows: readonly { readonly credits_balance: number | null }[], accountCount: number): OverviewView["refresh"] {
  return balanceStat(rows, accountCount).tone === "warn"
    ? { label: "点击刷新", testId: "wb-overview-credits-refresh" }
    : null;
}

export function workbuddyView(snapshot: OverviewSnapshot): OverviewView {
  if (snapshot.kind !== "workbuddy") return EMPTY_VIEW;
  const data = snapshot.workbuddy;
  const { participation, checkinRows, libraryStats } = data;
  const accountCount = participation?.length ?? 0;
  const knownRows = checkinRows?.filter((row) => row.error === null) ?? [];
  const checkedCount = knownRows.filter((row) => row.today_checked_in === true).length;

  const checkinGroup: OverviewStatGroup | null =
    participation === null || checkinRows === null
      ? null
      : {
          testId: "wb-overview-checkin",
          title: "签到与账号",
          stripClass: "overview-checkin__stats",
          stats: [
            { key: "accounts", label: "账号", value: String(accountCount) },
            { key: "checked", label: "今日签到", value: `${checkedCount}/${accountCount}` },
            balanceStat(knownRows, accountCount),
            accumStat(knownRows, accountCount),
          ],
        };

  const libraryGroup: OverviewStatGroup | null =
    libraryStats === null
      ? null
      : {
          testId: "wb-overview-stats-library",
          title: "对话库",
          stripClass: "overview-page__stats",
          stats: [
            { key: "sessions", label: "库内会话", value: String(libraryStats.session_count) },
            { key: "projects", label: "项目", value: String(libraryStats.project_count) },
            { key: "accounts", label: "库内账号", value: String(libraryStats.account_count) },
          ],
        };

  const pending: OverviewAction | null =
    checkedCount < accountCount
      ? {
          label: `去签到（余 ${accountCount - checkedCount}）`,
          page: "checkin",
          testId: "wb-overview-checkin-cta",
        }
      : null;

  return {
    ...EMPTY_VIEW,
    evidence: evidenceOf(data),
    groups: [checkinGroup, libraryGroup].filter(
      (group): group is OverviewStatGroup => group !== null,
    ),
    pending,
    empty:
      libraryStats === null
        ? { title: "对话库暂不可读取。", icon: "database", testId: "wb-overview-library-hint" }
        : null,
    primary: { label: "查看对话库", page: "master-library", testId: "wb-overview-library-cta" },
    secondary: { label: "管理账号", page: "accounts", testId: "wb-overview-accounts-cta" },
    refresh: refreshOf(knownRows, accountCount),
  };
}

/** 余额指标：全部未获取 → 占位（warn）；部分获取 → 合计 + N/M 注。 */
function balanceStat(
  rows: readonly { readonly credits_balance: number | null }[],
  accountCount: number,
): OverviewStat {
  const known = rows.filter((row) => row.credits_balance !== null);
  const total = known.reduce((sum, row) => sum + (row.credits_balance ?? 0), 0);
  if (accountCount > 0 && known.length === 0) {
    return {
      key: "balance",
      label: "积分余额",
      value: "余额查询失败",
      note: `${accountCount} 个账号均未获取到余额`,
      tone: "warn",
      testId: "wb-overview-credits-unknown",
    };
  }
  return {
    key: "balance",
    label: "积分余额",
    // 余额合计是 WB 口径（2 位小数），与账号页/详情页一致；签到累计仍用 1 位。
      value: accountCount > 0 ? formatCreditsPrecise(total) : "—",
    note: known.length > 0 && known.length < accountCount
      ? `${known.length}/${accountCount} 账号已获取`
      : undefined,
    hint: "各账号积分余额合计（随对话消耗减少）",
  };
}

/** 本期签到累计指标：全部未获取 → 占位（warn）；部分获取 → 合计 + N/M 注。 */
function accumStat(
  rows: readonly { readonly total_credits: number | null }[],
  accountCount: number,
): OverviewStat {
  const known = rows.filter((row) => row.total_credits !== null);
  const total = known.reduce((sum, row) => sum + (row.total_credits ?? 0), 0);
  if (accountCount > 0 && known.length === 0) {
    return {
      key: "accum",
      label: "本期签到累计",
      value: "未获取",
      tone: "warn",
      testId: "wb-overview-accum-unknown",
    };
  }
  return {
    key: "accum",
    label: "本期签到累计",
    value: accountCount > 0 ? formatCredits(total) : "—",
    note: known.length > 0 && known.length < accountCount
      ? `${known.length}/${accountCount} 账号已获取`
      : undefined,
    hint: "本期签到活动累计获得（只增不减，非余额）",
  };
}