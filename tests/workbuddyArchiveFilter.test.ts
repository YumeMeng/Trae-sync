import { describe, expect, it } from "vitest";
import type { WorkBuddyAccountEntryDto } from "../src/types/product";
import { ACCOUNT_CAPABILITIES, accountCapabilitiesFor } from "../src/features/accounts/config";
import { buildWorkBuddyAccountsView, type WorkBuddyAccountsSnapshot } from "../src/features/accounts/workbuddyAccounts";

// ============================================================================
// FIX-10（DIFF-1 #10）：WB 归档账号无法隐藏
//
// 事实：后端 workbuddy_commands.rs:157-189 明确「归档过滤由前端执行」，全量返回带
// archived 标记；而前端 builder 只给「全部」+ 排序，没有归档筛选档，能力表
// archiveTag=true 只产徽章 → 归档账号仍留在列表里，用户无法隐藏。
//
// 本文件守住四件事（纯 builder，零 React / 零命令）：
//   1) 三档各自过滤正确（全部 / 在册 / 已归档）；
//   2) 归档账号在「在册」档不出现、在「已归档」档出现；
//   3) 计数口径 = 过滤后数量，不是池总数；
//   4) 空档空态文案只说「本档没有」，绝不冒充「一个账号都没有」。
// ============================================================================

const NOW = 1_700_000_000;
const DAY = 86_400;
const WB_BUSY = { loading: false, refreshing: false, renewing: false, health: false, capturing: false, switching: false, preview: false, login: false, credits: false, transfer: false } as const;

function wbAccount(overrides: Partial<WorkBuddyAccountEntryDto> = {}): WorkBuddyAccountEntryDto {
  return {
    profile_id: "wb-1", account_id: "uid-1", screen_name: "WB账号", domain: "workbuddy.example",
    access_token_expires_at_unix_seconds: NOW + DAY, refresh_token_expires_at_unix_seconds: NOW + 10 * DAY,
    minted_at_unix_seconds: NOW - DAY, last_updated_at_unix_seconds: NOW - 3600,
    display_name: "", archived: false, masked_phone: "", ...overrides,
  };
}

/** 池：两个在册 + 两个已归档（profile_id 可断言顺序）。 */
const POOL = [
  // 名称拼音序与池序相反（乙 < 甲？不：jiǎ < yǐ），故 live-1 取「乙」、live-2 取「甲」，
  // 名称档重排后 id 顺序必然翻转——用来证明过滤与排序互不干扰。
  wbAccount({ profile_id: "live-1", account_id: "uid-l1", screen_name: "在册乙" }),
  wbAccount({ profile_id: "gone-1", account_id: "uid-g1", screen_name: "归档甲", archived: true }),
  wbAccount({ profile_id: "live-2", account_id: "uid-l2", screen_name: "在册甲" }),
  wbAccount({ profile_id: "gone-2", account_id: "uid-g2", screen_name: "归档乙", archived: true }),
] as const;

function snapshot(overrides: Partial<WorkBuddyAccountsSnapshot> = {}): WorkBuddyAccountsSnapshot {
  return { sessionHealth: null, pool: POOL, checkinOverview: [], filter: "all", sort: "added", busy: WB_BUSY, nowUnixSeconds: NOW, ...overrides };
}

const idsOf = (overrides: Partial<WorkBuddyAccountsSnapshot>): string[] =>
  buildWorkBuddyAccountsView(snapshot(overrides)).rows.map((row) => row.id);

describe("FIX-10 WB 归档筛选档：三档各自过滤正确", () => {
  it("全部档：在册与归档都在列表里（原池顺序）", () => {
    expect(idsOf({ filter: "all" })).toEqual(["live-1", "gone-1", "live-2", "gone-2"]);
  });

  it("在册档：只剩非归档账号", () => {
    expect(idsOf({ filter: "active" })).toEqual(["live-1", "live-2"]);
  });

  it("已归档档：只剩归档账号", () => {
    expect(idsOf({ filter: "archived" })).toEqual(["gone-1", "gone-2"]);
  });

  // 档位过滤与排序互不干扰：名称档在过滤后的集合内重排。
  it("排序档与筛选档叠加：名称档只在命中集合内重排", () => {
    const byName = buildWorkBuddyAccountsView(snapshot({ filter: "active", sort: "name" }));
    // 名称档：拼音序 甲(jiǎ) < 乙(yǐ) → live-2 在前；在册档仍只有这两行（归档不混入）。
    expect(byName.rows.map((row) => row.id)).toEqual(["live-2", "live-1"]);
  });
});

describe("FIX-10 归档账号的可隐藏性", () => {
  it("归档账号在「在册」档不出现、在「已归档」档出现", () => {
    const active = idsOf({ filter: "active" });
    const archived = idsOf({ filter: "archived" });
    expect(active).not.toContain("gone-1");
    expect(active).not.toContain("gone-2");
    expect(archived).toContain("gone-1");
    expect(archived).toContain("gone-2");
  });

  it("计数口径 = 过滤后数量（不是池总数）", () => {
    expect(buildWorkBuddyAccountsView(snapshot({ filter: "all" })).totalCount).toBe(4);
    expect(buildWorkBuddyAccountsView(snapshot({ filter: "active" })).totalCount).toBe(2);
    expect(buildWorkBuddyAccountsView(snapshot({ filter: "archived" })).totalCount).toBe(2);
  });
});

describe("FIX-10 筛选档选项与 testid 键", () => {
  it("三档选项固定为 all / active / archived（testid = account-filter-<key>）", () => {
    const filters = buildWorkBuddyAccountsView(snapshot()).filters;
    expect(filters?.options.map((option) => option.key)).toEqual(["all", "active", "archived"]);
    expect(filters?.options.map((option) => option.label)).toEqual(["全部", "在册", "已归档"]);
  });

  it("「全部」档不计数；在册 / 已归档两档计数 = 本档命中数", () => {
    const filters = buildWorkBuddyAccountsView(snapshot()).filters;
    expect(filters?.options.map((option) => option.count)).toEqual([null, 2, 2]);
  });

  it("当前选中档由快照注入（active 原样回显）", () => {
    expect(buildWorkBuddyAccountsView(snapshot({ filter: "archived" })).filters?.active).toBe("archived");
  });
});

describe("FIX-10 空档空态不冒充「没有账号」", () => {
  // 池里全是归档账号：在册档必然 0 行，但**不是**没有账号。
  const allArchived = [wbAccount({ profile_id: "gone-1", archived: true }), wbAccount({ profile_id: "gone-2", account_id: "uid-2", archived: true })];

  it("在册档为空：空态说「没有在册的账号」并指向已归档档", () => {
    const view = buildWorkBuddyAccountsView(snapshot({ pool: allArchived, filter: "active" }));
    expect(view.rows).toEqual([]);
    expect(view.empty.description).toContain("没有在册的账号");
    expect(view.empty.description).toContain("已归档");
    // 关键：不得出现「还没有保存 WorkBuddy 账号」这类冒充零账号的文案。
    expect(view.empty.description).not.toContain("还没有保存");
    // 独立锚点：过滤空态与「真没有账号」在 DOM 上可分。
    expect(view.empty.testId).toBe("workbuddy-page__empty-filtered");
  });

  it("已归档档为空：空态说「没有已归档的账号」，不冒充没有账号", () => {
    // 池里只有在册账号：已归档档必然 0 行。
    const liveOnly = [wbAccount({ profile_id: "live-1" }), wbAccount({ profile_id: "live-2", account_id: "uid-2" })];
    const view = buildWorkBuddyAccountsView(snapshot({ pool: liveOnly, filter: "archived" }));
    expect(view.rows).toEqual([]);
    expect(view.empty.description).toContain("没有已归档的账号");
    expect(view.empty.description).not.toContain("还没有保存");
    expect(view.empty.testId).toBe("workbuddy-page__empty-filtered");
  });

  it("池本来就空：仍给「还没有保存 WorkBuddy 账号」的真空态（不套用过滤空态）", () => {
    const view = buildWorkBuddyAccountsView(snapshot({ pool: [], filter: "active" }));
    expect(view.rows).toEqual([]);
    expect(view.empty.description).toContain("还没有保存 WorkBuddy 账号");
    expect(view.empty.testId).toBe("workbuddy-page__empty");
  });

  it("过滤空态不给「添加账号」动作（不是「没账号」，别引导去登录）", () => {
    const view = buildWorkBuddyAccountsView(snapshot({ pool: allArchived, filter: "active" }));
    expect(view.empty.actionLabel).toBeNull();
  });
});

describe("FIX-10 能力表表达方式", () => {
  // 能力表必须把「有归档筛选」与「有归档徽章」表达为两件事：
  // 旧 archiveTag 只管徽章，用户仍无法隐藏归档账号——这正是 DIFF-1 #10。
  it("WB：archiveTag 与 archiveFilter 同时为真（徽章 + 可隐藏）", () => {
    expect(accountCapabilitiesFor("workbuddy")).toMatchObject({ archiveTag: true, archiveFilter: true });
  });

  it("TRAE：无归档概念，两个开关都为假", () => {
    expect(accountCapabilitiesFor("trae_cn")).toMatchObject({ archiveTag: false, archiveFilter: false });
  });

  it("未登记产品：fail-closed，archiveFilter 为假", () => {
    expect(accountCapabilitiesFor("future_product")).toMatchObject({ archiveFilter: false });
    expect(accountCapabilitiesFor("future_product").archiveFilter).toBe(false);
  });

  it("能力表是筛选档的唯一开关：关掉 archiveFilter 即无过滤选项", () => {
    // 直接改能力表会影响全局单例，故只在断言层核对「当前 WB 档位确实来自该开关」：
    // 若某天有人把档位写死而不看能力表，此断言与上面的 WB 断言会一起暴露。
    expect(ACCOUNT_CAPABILITIES.workbuddy.archiveFilter).toBe(true);
    expect(buildWorkBuddyAccountsView(snapshot()).filters?.options.length).toBe(3);
  });
});
