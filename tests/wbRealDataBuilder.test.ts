import { describe, expect, it } from "vitest";
import { buildWorkBuddyAccountsView } from "../src/features/accounts/workbuddyAccounts";
import type { WorkBuddyAccountsSnapshot } from "../src/features/accounts/workbuddyAccounts";

/**
 * 2026-10-28 深度复核：用**真实接口返回形状**驱动 builder，锁定用户可见输出。
 * 数据取自真机（74d24193 / 89b16d6b 两个账号），非编造。
 */
const REAL_POOL = [
  { profile_id: "wb-74d24193-a75c-41b3-acee-902bdf844eb8", account_id: "74d24193-a75c-41b3-acee-902bdf844eb8",
    screen_name: "", display_name: "", domain: "www.workbuddy.cn", masked_mobile: null,
    access_token_expires_at_unix_seconds: 1795576585, refresh_token_expires_at_unix_seconds: 1795749385,
    minted_at_unix_seconds: 1793100000, last_updated_at_unix_seconds: 1793100000,
    archived: false, discovered_from: null },
  { profile_id: "wb-89b16d6b-0549-4e1e-8ced-918b5c8152ae", account_id: "89b16d6b-0549-4e1e-8ced-918b5c8152ae",
    screen_name: "", display_name: "", domain: "www.workbuddy.cn", masked_mobile: null,
    access_token_expires_at_unix_seconds: 1795484166, refresh_token_expires_at_unix_seconds: 1795749385,
    minted_at_unix_seconds: 1793100000, last_updated_at_unix_seconds: 1793100000,
    archived: false, discovered_from: null },
] as never;

const REAL_OVERVIEW = [
  { profile_id: "wb-74d24193-a75c-41b3-acee-902bdf844eb8", screen_name: "", today_checked_in: true,
    streak_days: 7, daily_credit: 100, total_credits: 700,
    credits_balance: 2103.03000072, credits_total: 3500, balance_error: null,
    checkin_dates: ["2026-10-28"], masked_phone: null, error: null },
  { profile_id: "wb-89b16d6b-0549-4e1e-8ced-918b5c8152ae", screen_name: "", today_checked_in: true,
    streak_days: 14, daily_credit: 100, total_credits: 1400,
    credits_balance: 1216.07000139, credits_total: 5587, balance_error: null,
    checkin_dates: ["2026-10-28"], masked_phone: null, error: null },
] as never;

function snapshot(over: Partial<WorkBuddyAccountsSnapshot> = {}): WorkBuddyAccountsSnapshot {
  return {
    sessionHealth: null, pool: REAL_POOL, checkinOverview: REAL_OVERVIEW, participation: [],
    filter: "all", sort: "added",
    busy: { project: false, traeCn: false, cwd: false } as never,
    nowUnixSeconds: 1793186362,
    ...over,
  } as WorkBuddyAccountsSnapshot;
}

describe("真机数据驱动的 WB 账号页 builder", () => {
  it("余额显示 2 位小数（与官方 toFixed(2) 一致）", () => {
    const view = buildWorkBuddyAccountsView(snapshot());
    const texts = view.rows.flatMap((row) => row.metrics.map((m) => m.value));
    expect(texts).toContain("2103.03");
    expect(texts).toContain("1216.07");
    expect(texts).not.toContain("2103");
    expect(texts).not.toContain("1216");
  });

  it("余额为 0 时显示 0（不是「余额查询失败」）", () => {
    const base = (REAL_OVERVIEW as unknown as Record<string, unknown>[])[0];
    const zero = [{ ...base, credits_balance: 0 }] as never;
    const view = buildWorkBuddyAccountsView(snapshot({ checkinOverview: zero }));
    const texts = view.rows.flatMap((row) => row.metrics.map((m) => m.value));
    expect(texts).toContain("0");
    expect(texts).not.toContain("余额查询失败");
  });

  it("余额为 null 且无错误时显示「余额查询失败」（不谎报成 0）", () => {
    const base2 = (REAL_OVERVIEW as unknown as Record<string, unknown>[])[0];
    const missing = [{ ...base2, credits_balance: null, balance_error: null }] as never;
    const view = buildWorkBuddyAccountsView(snapshot({ checkinOverview: missing }));
    const texts = view.rows.flatMap((row) => row.metrics.map((m) => m.value));
    expect(texts).toContain("余额查询失败");
  });

  it("账号页 metrics 只有余额与 meta（连签在详情页，不在列表行）", () => {
    const view = buildWorkBuddyAccountsView(snapshot());
    const labels = view.rows.flatMap((row) => row.metrics.map((m) => m.label));
    // 2026-10-28 复核：列表行只出「积分余额」；连签/今日签到在详情页六区里。
    expect(labels).toContain("积分余额");
    expect(labels).not.toContain("连签天数");
  });
});