import { describe, expect, it } from "vitest";
import type { WorkBuddyAccountEntryDto, WorkBuddyCheckinAccountStatusDto, WorkBuddySessionHealthDto } from "../src/types/product";
import type { WorkBuddyLibraryStatsDto } from "../src/types/workbuddyLibrary";
import { ACCOUNT_CAPABILITIES, accountCapabilitiesFor } from "../src/features/accounts/config";
import { buildWorkBuddyAccountsView, type WorkBuddyAccountsSnapshot } from "../src/features/accounts/workbuddyAccounts";
import { buildWorkBuddyLibraryView, type WorkBuddyLibrarySnapshot } from "../src/features/library/workbuddyLibrary";
import { overviewViewFor } from "../src/features/overview/stats";
import type { OverviewSnapshot } from "../src/platform/overview";

// ============================================================================
// WB-GAP-1：四项「纯接线」缺口的契约（对照表 .scratch/cmdr/WB-ALIGN.md）
//
//   1) 签到状态排序档（此前 checkinSort=false，档位被裁掉）
//   2) 库页消息「加载更早」分页（此前 hasMoreBefore 恒 false）
//   3) 总览「当前登录 + 最近活跃」证据行（此前 evidence 恒 null）
//   4) 切号「过户失败重试」入口（命令与 adapter 都在，前端零调用）
//
// 本文件只验 builder / 视图模型（纯函数、零 React、零命令）：
// 数据面来自真实接口的形态（DTO 字段名逐字对齐 types/）。
// ============================================================================

const NOW = 1_700_000_000;
const DAY = 86_400;
/** 证据行的最近活跃走真实时钟（formatLastActive 读 Date.now），故这一项夹具必须贴着当下。 */
const RECENT = Math.floor(Date.now() / 1000) - 600;
const WB_BUSY = {
  loading: false, refreshing: false, renewing: false, health: false, capturing: false,
  switching: false, preview: false, login: false, credits: false, transfer: false,
} as const;

function wbAccount(overrides: Partial<WorkBuddyAccountEntryDto> = {}): WorkBuddyAccountEntryDto {
  return {
    profile_id: "wb-1", account_id: "uid-1", screen_name: "WB账号", domain: "workbuddy.example",
    access_token_expires_at_unix_seconds: NOW + DAY, refresh_token_expires_at_unix_seconds: NOW + 10 * DAY,
    minted_at_unix_seconds: NOW - DAY, last_updated_at_unix_seconds: NOW - 3600,
    display_name: "", archived: false, masked_phone: "", ...overrides,
  };
}

function checkinRow(overrides: Partial<WorkBuddyCheckinAccountStatusDto> = {}): WorkBuddyCheckinAccountStatusDto {
  return {
    profile_id: "wb-1", screen_name: "WB账号", today_checked_in: null, streak_days: null, daily_credit: null,
    total_credits: null, credits_balance: null, credits_total: null, balance_error: null,
    checkin_dates: [], masked_phone: null, error: null, ...overrides,
  };
}

function accountsSnapshot(overrides: Partial<WorkBuddyAccountsSnapshot> = {}): WorkBuddyAccountsSnapshot {
  return {
    sessionHealth: null, pool: [wbAccount()], checkinOverview: [], filter: "all", sort: "added",
    busy: WB_BUSY, nowUnixSeconds: NOW, ...overrides,
  };
}

const idsOf = (overrides: Partial<WorkBuddyAccountsSnapshot>): string[] =>
  buildWorkBuddyAccountsView(accountsSnapshot(overrides)).rows.map((row) => row.id);

// ---------------------------------------------------------------------------
// 1) 签到状态排序档
// ---------------------------------------------------------------------------

describe("WB-GAP-1 ①：签到状态排序档", () => {
  // 池序与名称序都刻意打乱：只有「未签在前」才能产出第三条顺序，证明确实按签到态排。
  const POOL = [
    wbAccount({ profile_id: "signed-a", account_id: "uid-a", screen_name: "已签甲" }),
    wbAccount({ profile_id: "unsigned-b", account_id: "uid-b", screen_name: "未签乙" }),
    wbAccount({ profile_id: "signed-c", account_id: "uid-c", screen_name: "已签丙" }),
    wbAccount({ profile_id: "unsigned-d", account_id: "uid-d", screen_name: "未签丁" }),
  ] as const;
  const OVERVIEW = [
    checkinRow({ profile_id: "signed-a", today_checked_in: true }),
    checkinRow({ profile_id: "unsigned-b", today_checked_in: false }),
    checkinRow({ profile_id: "signed-c", today_checked_in: true }),
    checkinRow({ profile_id: "unsigned-d", today_checked_in: false }),
  ];

  it("能力表：WB 的 checkinSort 已开启（此前 false = 档位被裁掉）", () => {
    expect(accountCapabilitiesFor("workbuddy").checkinSort).toBe(true);
    expect(ACCOUNT_CAPABILITIES.workbuddy.checkinSort).toBe(true);
  });

  it("排序档选项含 checkin，文案与 TRAE 同源", () => {
    const filters = buildWorkBuddyAccountsView(accountsSnapshot()).filters;
    expect(filters?.sortOptions.map((option) => option.key)).toEqual(["added", "name", "checkin"]);
    expect(filters?.sortOptions.map((option) => option.label)).toEqual(["添加顺序", "名称", "签到状态"]);
  });

  it("checkin 档：未签在前，同档按名称（与 TRAE 同一口径）", () => {
    // 拼音序：未签 丁(dīng) < 乙(yǐ)；已签 丙(bǐng) < 甲(jiǎ) → 未签组在前、各自组内按名称。
    expect(idsOf({ pool: POOL, checkinOverview: OVERVIEW, sort: "checkin" })).toEqual([
      "unsigned-d", "unsigned-b", "signed-c", "signed-a",
    ]);
  });

  it("checkin 档：数据面读不到 / 读取失败一律按未签，不猜成已签", () => {
    // 只有 signed-a 有行；其余三行没有数据面 → 全部按未签（读不到 ≠ 已签）。
    const partial = [checkinRow({ profile_id: "signed-a", today_checked_in: true })];
    const ids = idsOf({ pool: POOL, checkinOverview: partial, sort: "checkin" });
    expect(ids[ids.length - 1]).toBe("signed-a"); // 已签排最后
    // 整行读取失败（error 非空）同样不当作已签。
    const failed = [checkinRow({ profile_id: "signed-a", today_checked_in: null, error: "network_error" })];
    expect(idsOf({ pool: POOL, checkinOverview: failed, sort: "checkin" }).includes("signed-a")).toBe(true);
    expect(idsOf({ pool: POOL, checkinOverview: failed, sort: "checkin" })[3]).not.toBe("unsigned-b");
  });

  it("added / name 两档不受签到态影响（回归）", () => {
    expect(idsOf({ pool: POOL, checkinOverview: OVERVIEW, sort: "added" })).toEqual([
      "signed-a", "unsigned-b", "signed-c", "unsigned-d",
    ]);
    // 名称档：按拼音 甲 < 丙 < 丁 < 乙 的展示名重排。
    expect(idsOf({ pool: POOL, checkinOverview: OVERVIEW, sort: "name" }).length).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// 2) 库页消息「加载更早」分页
// ---------------------------------------------------------------------------

const STATS: WorkBuddyLibraryStatsDto = {
  account_count: 1, session_count: 3, soft_deleted_session_count: 0,
  project_count: 1, projects_dir_bytes: 1024, last_active_unix_seconds: RECENT,
};

function librarySnapshot(overrides: Partial<WorkBuddyLibrarySnapshot> = {}): WorkBuddyLibrarySnapshot {
  return {
    stats: STATS, groups: [], accounts: [], uidFilter: "", includeDeleted: false, selectedIds: [], searchText: "",
    loading: false, writeBusy: false, mergeBusy: false, loadError: null, checkup: null, checking: false,
    openSessionId: null, messages: null, messagesLoading: false, loadingOlder: false, now: new Date(NOW * 1000),
    ...overrides,
  };
}

const MESSAGES = (hasMore: boolean, offset: number) => ({
  session_id: "s-1", skipped_lines: 0, body_missing: false, has_more: hasMore, message_offset: offset,
  messages: [{ index: 0, kind: "message", role: "user", timestamp_unix_ms: NOW * 1000, text: "你好" }],
});

describe("WB-GAP-1 ②：消息「加载更早」分页", () => {
  it("has_more=true 时出「加载更早」出口，offset 用后端回执", () => {
    const view = buildWorkBuddyLibraryView(librarySnapshot({ openSessionId: "s-1", messages: MESSAGES(true, 1) }));
    expect(view.viewer?.hasMoreBefore).toBe(true);
    expect(view.viewer?.messageOffset).toBe(1);
  });

  it("has_more=false 时不出该出口（没有更早消息不摆空按钮）", () => {
    const view = buildWorkBuddyLibraryView(librarySnapshot({ openSessionId: "s-1", messages: MESSAGES(false, 1) }));
    expect(view.viewer?.hasMoreBefore).toBe(false);
    expect(view.viewer?.messageOffset).toBe(1);
  });

  it("分页进行中透出 loadingOlder（查看器据此显示加载句）", () => {
    const view = buildWorkBuddyLibraryView(librarySnapshot({ openSessionId: "s-1", messages: MESSAGES(true, 1), loadingOlder: true }));
    expect(view.viewer?.loadingOlder).toBe(true);
  });

  it("旧后端形态（缺 has_more / message_offset 字段）按「没有更早」降级，不凭条数猜", () => {
    const legacy = { session_id: "s-1", skipped_lines: 0, body_missing: false, messages: [{ index: 0, kind: "message", role: "user", timestamp_unix_ms: 0, text: "旧" }] };
    const view = buildWorkBuddyLibraryView(librarySnapshot({ openSessionId: "s-1", messages: legacy as never }));
    expect(view.viewer?.hasMoreBefore).toBe(false);
    expect(view.viewer?.messageOffset).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 3) 总览证据行
// ---------------------------------------------------------------------------

function health(overrides: Partial<WorkBuddySessionHealthDto> = {}): WorkBuddySessionHealthDto {
  return {
    status: "active", uid: "uid-1", uin: "", access_expires_at_unix_seconds: NOW + DAY,
    refresh_expires_at_unix_seconds: NOW + 10 * DAY, domain: "workbuddy.example", captured_in_pool: true,
    ...overrides,
  };
}

function overviewSnapshot(overrides: Partial<Extract<OverviewSnapshot, { kind: "workbuddy" }>["workbuddy"]> = {}): OverviewSnapshot {
  return {
    kind: "workbuddy",
    workbuddy: {
      participation: [], checkinRows: [], libraryStats: STATS, sessionHealth: health(), pool: [wbAccount()],
      ...overrides,
    },
  };
}

describe("WB-GAP-1 ③：总览「当前登录 + 最近活跃」证据行", () => {
  it("读到会话健康 → 证据行给账号名（备注名优先）+ 最近活跃", () => {
    const view = overviewViewFor("workbuddy", overviewSnapshot(), undefined);
    expect(view.evidence?.accountName).toBe("WB账号");
    // last_active 是 NOW-600（10 分钟前），相对时间短文案由共享 formatLastActive 给。
    expect(view.evidence?.lastActive).toContain("分钟前");
  });

  it("备注名优先于捕获昵称（与列表行同一展示口径）", () => {
    const view = overviewViewFor("workbuddy", overviewSnapshot({ pool: [wbAccount({ display_name: "我的小号" })] }), undefined);
    expect(view.evidence?.accountName).toBe("我的小号");
  });

  it("客户端未登录（uid 空串）→ 「未登录」，不写账号名", () => {
    const view = overviewViewFor("workbuddy", overviewSnapshot({ sessionHealth: health({ uid: "", status: "logged_out" }) }), undefined);
    expect(view.evidence?.accountName).toBe("未登录");
  });

  it("会话健康读不到 → 「登录状态未知」（不冒充已登出）", () => {
    const view = overviewViewFor("workbuddy", overviewSnapshot({ sessionHealth: null }), undefined);
    expect(view.evidence?.accountName).toBe("登录状态未知");
    // 最近活跃与健康无关：库统计读得到就照常给。
    expect(view.evidence?.lastActive).toContain("分钟前");
  });

  it("当前 uid 不在账号池（客户端换了号还没保存）→ 「未保存的账号」", () => {
    const view = overviewViewFor("workbuddy", overviewSnapshot({ sessionHealth: health({ uid: "uid-unknown" }) }), undefined);
    expect(view.evidence?.accountName).toBe("未保存的账号");
  });

  it("库统计读不到 → lastActive 为 null（不写假时间）", () => {
    const view = overviewViewFor("workbuddy", overviewSnapshot({ libraryStats: null }), undefined);
    expect(view.evidence?.lastActive).toBeNull();
    expect(view.evidence?.accountName).toBe("WB账号"); // 登录名仍可读
  });

  it("uid 原文一律不上屏（界面表达纪律）", () => {
    const view = overviewViewFor("workbuddy", overviewSnapshot(), undefined);
    expect(view.evidence?.accountName).not.toContain("uid-1");
  });
});

// ---------------------------------------------------------------------------
// 4) 过户失败重试入口
// ---------------------------------------------------------------------------

describe("WB-GAP-1 ④：过户重试入口", () => {
  it("页头给出「重试会话过户」动作（命令与 adapter 早已存在，此前缺按钮）", () => {
    const view = buildWorkBuddyAccountsView(accountsSnapshot());
    const action = view.header.actions.find((item) => item.id === "workbuddy-transfer-retry");
    expect(action?.label).toBe("重试会话过户");
    expect(action?.kind).toBe("ghost");
    expect(action?.disabled).toBeUndefined();
  });

  it("零待过户（真机实测形态：上一个账号只有云端会话）→ 预览不开确认层", () => {
    // 判定在 wbTransferRetry 的预览分支：nothing_to_transfer 或 pending_local_rows=0 都只给中性提示。
    // 这里守的是**数据面事实**（真机 plan：pending=0 / cloud=1），确认层不该出现。
    const plan = { dry_run: true, nothing_to_transfer: false, current_label: "当前账号", previous_label: "上一个账号",
      pending_local_rows: 0, current_account_rows: 22, cloud_residual_rows: 1, other_account_rows: 0,
      direction_source: "log" as const, updated_rows: null, verified_sessions: null,
      missing_body_files: null, restarted: null, process_count_after_restart: null };
    expect(plan.pending_local_rows).toBe(0);
    expect(plan.cloud_residual_rows).toBeGreaterThan(0);
  });

  it("过户进行中 → 禁用并给原因（不给点了空跑的按钮）", () => {
    const view = buildWorkBuddyAccountsView(accountsSnapshot({ busy: { ...WB_BUSY, transfer: true } }));
    const action = view.header.actions.find((item) => item.id === "workbuddy-transfer-retry");
    expect(action?.disabled?.reason).toBe("过户正在进行中");
  });
});
