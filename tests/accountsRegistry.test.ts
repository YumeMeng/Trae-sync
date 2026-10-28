// 登记表契约（P4c-8a）：productId → builder 查表分发；未登记产品 fail-closed 到空视图；
// 能力表是页面与 builder 的唯一产品差异入口，未知产品回退最保守一档。
// FIX-15b：`payloadOf` 双强转删除后，分发按判别字段穷举收窄——跨支载荷在类型层即被拒（@ts-expect-error 断言）。
import { describe, expect, it } from "vitest";
import type { CheckinOverviewEntryDto } from "../src/types/account_switch";
import type { WorkBuddyAccountEntryDto } from "../src/types/product";
import { ACCOUNT_CAPABILITIES, UNSUPPORTED_ACCOUNT_CAPABILITIES, accountCapabilitiesFor } from "../src/features/accounts/config";
import { EMPTY_ACCOUNTS_VIEW, accountsViewFor, type AccountsSnapshot } from "../src/features/accounts/registry";
import type { TraeAccountsSnapshot } from "../src/features/accounts/traeAccounts";
import type { WorkBuddyAccountsSnapshot } from "../src/features/accounts/workbuddyAccounts";

const NOW = 1_700_000_000; // 判定时刻由快照注入，纯函数不读时钟
const TRAE_BUSY = { login: false, credits: false, credentialRefresh: false, health: false, localRefresh: false, switching: false, toolSelection: false } as const;
const WB_BUSY = { loading: false, refreshing: false, renewing: false, health: false, capturing: false, switching: false, preview: false, login: false, credits: false, transfer: false } as const;

function overviewEntry(overrides: Partial<CheckinOverviewEntryDto> = {}): CheckinOverviewEntryDto {
  return {
    profile_id: "p1", screen_name: "账号甲", account_id: "acc-1", created_at: null, last_verified_at: null,
    credits: null, credits_cached_at: null, usage_remaining_credits: null, usage_cached_at: null,
    checked_in: true, access_token_expires_at_unix_seconds: NOW + 86400, refresh_token_expires_at_unix_seconds: NOW + 864000,
    device_tail: null, device_id: null, display_name: null, masked_mobile: "138****0000", mobile_full: null,
    auto_checkin_enabled: true, refresh_error_code: null, credential_legacy: false,
    last_attempt_outcome: null, last_attempt_date: null, ...overrides,
  };
}

function traeSnapshot(overrides: Partial<TraeAccountsSnapshot> = {}): TraeAccountsSnapshot {
  return {
    capability: { enabled: true, transport: "http", real_http_enabled: true, message: "" },
    overview: [overviewEntry()], loginStates: {}, observedProfileId: null, traePool: null, poolStatusLabel: null,
    savedAccounts: [], savedCurrentProfileId: null, filter: "all", sort: "added", busy: TRAE_BUSY, nowUnixSeconds: NOW,
    ...overrides,
  };
}

function wbAccount(overrides: Partial<WorkBuddyAccountEntryDto> = {}): WorkBuddyAccountEntryDto {
  return {
    profile_id: "wb-1", account_id: "acc-wb-1", screen_name: "WB账号", domain: "workbuddy.example",
    access_token_expires_at_unix_seconds: NOW + 86400, refresh_token_expires_at_unix_seconds: NOW + 864000,
    minted_at_unix_seconds: NOW - 86400, last_updated_at_unix_seconds: NOW - 3600,
    display_name: "", archived: false, masked_phone: "", ...overrides,
  };
}

function wbSnapshot(overrides: Partial<WorkBuddyAccountsSnapshot> = {}): WorkBuddyAccountsSnapshot {
  return { sessionHealth: null, pool: [wbAccount()], checkinOverview: [], filter: "all", sort: "added", busy: WB_BUSY, nowUnixSeconds: NOW, ...overrides };
}

describe("accountsViewFor 产品登记表", () => {
  // 契约：trae_cn 登记项产出真实签到面视图——页头动作集、行锚点、徽章词逐字固定。
  it("trae_cn 产出非空视图：一行 + 真实面页头动作集", () => {
    const view = accountsViewFor({ productId: "trae_cn", trae: traeSnapshot() });
    expect(view.header.title).toBe("账号");
    expect(view.header.actions.map((action) => action.id)).toEqual([
      "account-refresh-local", "account-health-check", "account-refresh-credits", "account-refresh-credentials", "account-add-primary",
    ]);
    expect(view.totalCount).toBe(1);
    expect(view.rows.map((row) => row.id)).toEqual(["p1"]);
    expect(view.rows[0].badges.map((badge) => badge.text)).toEqual(["已签", "未登录"]);
    expect(view.rows[0].actions.map((action) => action.id)).toEqual(["account-switch-p1"]);
    expect(view.detail).toEqual([]); // 详情分区归 detailView.ts，列表 builder 不臆造
  });

  // 契约：workbuddy 登记项产出池面视图——归档标记进徽章组（archiveTag=true）、单槽凭据、余额指标；
  // FIX-10：归档筛选三档（archiveFilter=true）——归档账号此前无法隐藏，正是 DIFF-1 #10。
  it("workbuddy 产出非空视图：归档行徽章 + 单槽凭据 + 余额指标", () => {
    const view = accountsViewFor({ productId: "workbuddy", workbuddy: wbSnapshot({ pool: [wbAccount({ archived: true })] }) });
    expect(view.totalCount).toBe(1);
    expect(view.rows[0].id).toBe("wb-1");
    expect(view.rows[0].badges.map((badge) => badge.text)).toEqual(["已归档", "正常"]);
    expect(view.rows[0].metrics.map((metric) => `${metric.label}=${metric.value}`)).toEqual(["积分余额=未获取"]);
    expect(view.rows[0].actions.map((action) => action.id)).toEqual(["workbuddy-switch-wb-1"]);
    // FIX-10：三档归档筛选（全部 / 在册 / 已归档），不再是无过滤行；无 TRAE 的「需处理」档。
    expect(view.filters?.options.map((option) => option.key)).toEqual(["all", "active", "archived"]);
    expect(view.filters?.options.map((option) => option.label)).toEqual(["全部", "在册", "已归档"]);
    // WB-ALIGN / WB-GAP-1：签到状态排序档已补齐（能力表 checkinSort=true），与 TRAE 同三档。
    expect(view.filters?.sortOptions.map((option) => option.key)).toEqual(["added", "name", "checkin"]);
  });

  /**
   * WB-ALIGN：页头「刷新额度」入口（TRAE 有 account-refresh-credits，WB 此前命令接好但没有按钮）。
   * 池为空时禁用并给原因——不给点了必然空跑的按钮。
   */
  it("workbuddy 页头含刷新额度入口，池空时禁用给原因", () => {
    const view = accountsViewFor({ productId: "workbuddy", workbuddy: wbSnapshot() });
    const credits = view.header.actions.find((action) => action.id === "workbuddy-refresh-credits");
    expect(credits?.label).toBe("刷新额度");
    expect(credits?.disabled).toBeUndefined();
    // 池里只有副本发现账号（不算已保存）：入口仍在但禁用。
    const empty = accountsViewFor({ productId: "workbuddy", workbuddy: wbSnapshot({ pool: [wbAccount({ discovered_from: "copy" })] }) });
    const blocked = empty.header.actions.find((action) => action.id === "workbuddy-refresh-credits");
    expect(blocked?.disabled?.reason).toBe("还没有已保存的账号");
  });

  // 契约（FIX-15b / 类型层）：判别字段与载荷键必须同名同值——trae_cn 支带 workbuddy 载荷在编译期即被拒。
  // 旧 payloadOf(snapshot, key) 用字符串键 + 双强转绕过这条约束；改为 switch 穷举收窄后写错载荷键 tsc 直接报错。
  it("跨支载荷在类型层被拒（判别字段与载荷键绑定）", () => {
    const mislabeled = { productId: "trae_cn", workbuddy: wbSnapshot() } as const;
    // @ts-expect-error trae_cn 支只认 trae 载荷，不认 workbuddy
    const rejected: AccountsSnapshot = mislabeled;
    expect(rejected.productId).toBe("trae_cn");
  });

  // 契约：未登记产品 fail-closed——空视图、不抛错、空态文案不冒充任一产品，并标记 unsupportedProduct。
  // 快照在类型层不可构造（判别字段不在取值集合内），故用 @ts-expect-error 造非法快照，只验运行期兜底。
  it("未知产品返回空视图且不抛错", () => {
    const unknown: AccountsSnapshot = {
      // @ts-expect-error future_product 不在判别字段取值集合内（类型层不可构造，仅运行期兜底）
      productId: "future_product",
      trae: traeSnapshot(),
    };
    expect(() => accountsViewFor(unknown)).not.toThrow();
    expect(accountsViewFor(unknown)).toEqual(EMPTY_ACCOUNTS_VIEW);
    expect(accountsViewFor(unknown)).toEqual({
      header: { title: "账号", badges: [], actions: [] },
      stats: null, filters: null, rows: [], totalCount: 0, listActions: [], detail: [], skippedRecords: null,
      empty: { description: "该产品暂不支持账号管理。", actionLabel: null, testId: "account-center__empty" },
      unsupportedProduct: true,
    });
  });
});

describe("accountCapabilitiesFor 能力表", () => {
  // 契约：两产品能力档逐字固定（能力表是唯一产品差异入口，页面禁止再写 productId 分支）。
  it("已登记产品返回各自能力档", () => {
    expect(accountCapabilitiesFor("trae_cn")).toBe(ACCOUNT_CAPABILITIES.trae_cn);
    expect(accountCapabilitiesFor("trae_cn")).toMatchObject({
      badgeSlots: 2, mobileBackfill: true, devices: true, resetDevice: true, attentionFilter: true,
      credentialRefresh: "batch-with-confirm", loginBrowser: "isolated-or-system",
    });
    expect(accountCapabilitiesFor("workbuddy")).toMatchObject({
      badgeSlots: 1, mobileBackfill: false, archiveTag: true, archiveFilter: true, devices: false, toolSelection: false,
      credentialRefresh: "pool-renew", loginBrowser: "system-only",
    });
  });

  // 契约（FIX-13 / M-7）：未知产品拿到的是空能力档——不套用 TRAE 也不套用 WB 任一份能力。
  it("未知产品拿到空能力档（不获得 TRAE/WB 能力）", () => {
    expect(accountCapabilitiesFor("future_product")).toBe(UNSUPPORTED_ACCOUNT_CAPABILITIES);
    expect(accountCapabilitiesFor("future_product")).toMatchObject({
      supported: false, badgeSlots: 0, creditsColumn: false,
      mobileBackfill: false, archiveTag: false, archiveFilter: false, attentionFilter: false,
      toolSelection: false, devices: false, resetDevice: false, inlineCheckin: false,
      credentialRefresh: "none", loginBrowser: "none",
    });
    // 关键断言：不得与任一已登记产品的能力档同源（旧行为是回退 WB 那一份）。
    expect(accountCapabilitiesFor("future_product")).not.toBe(ACCOUNT_CAPABILITIES.trae_cn);
    expect(accountCapabilitiesFor("future_product")).not.toBe(ACCOUNT_CAPABILITIES.workbuddy);
  });
});
