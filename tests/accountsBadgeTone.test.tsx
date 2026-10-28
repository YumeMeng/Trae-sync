import { readFileSync } from "node:fs";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Badge, type BadgeTone } from "../src/ui/Badge";
import type { CheckinOverviewEntryDto } from "../src/types/account_switch";
import type { TraeCnAccountDto, WorkBuddyAccountEntryDto } from "../src/types/product";
import { buildTraeAccountsView, type TraeAccountsSnapshot } from "../src/features/accounts/traeAccounts";
import { buildWorkBuddyAccountsView, type WorkBuddyAccountsSnapshot } from "../src/features/accounts/workbuddyAccounts";

// ============================================================================
// FIX-19：账号页徽章恢复语义色（绿 / 琥珀 / 红 / 中性）
//
// 背景：此前 TONE_CLASS 只有 neutral/warn/danger/accent，且 builder 把
// 「正常(ok)」「已签(checked_in)」都映射成 neutral → 用户看到一片灰，无法一眼
// 分辨好坏。本文件守住三件事：
//   1) Badge 的 ok 档输出类名 status-badge--ok，且该规则在 components.css 里
//      真实存在并使用绿色系 token（jsdom 不应用外部 CSS，故读样式表断言）；
//   2) TRAE builder 的两槽位（签到槽 / 登录槽）色档映射；
//   3) WorkBuddy builder 的单槽凭据色档映射。
// 原则：能一眼看出好坏的才上色，不确定态（未刷新 / 不可领取 / 未登录 /
// 状态待验证 / 已归档）保持中性。
// ============================================================================

const NOW = 1_700_000_000; // 判定时刻由快照注入，纯函数不读时钟
const TRAE_BUSY = { login: false, credits: false, credentialRefresh: false, health: false, localRefresh: false, switching: false, toolSelection: false } as const;
const WB_BUSY = { loading: false, refreshing: false, renewing: false, health: false, capturing: false, switching: false, preview: false, login: false, credits: false, transfer: false } as const;

/** 判定时刻的本地日期串（YYYY-MM-DD），与 StatusBadges 的「今日尝试」口径一致。 */
function localToday(): string {
  const at = new Date(NOW * 1000);
  const month = String(at.getMonth() + 1).padStart(2, "0");
  const day = String(at.getDate()).padStart(2, "0");
  return `${at.getFullYear()}-${month}-${day}`;
}

function traeEntry(overrides: Partial<CheckinOverviewEntryDto> = {}): CheckinOverviewEntryDto {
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
    overview: [traeEntry()], loginStates: { p1: { profile_id: "p1", login_state: "logged_in", archive_available: true } },
    observedProfileId: null, traePool: null, poolStatusLabel: null,
    savedAccounts: [], savedCurrentProfileId: null, filter: "all", sort: "added", busy: TRAE_BUSY, nowUnixSeconds: NOW,
    ...overrides,
  };
}

/** 真实面首行（不渲染「使用中」）：返回 [签到槽徽章, 登录槽徽章]。 */
function traeBadges(
  entry: Partial<CheckinOverviewEntryDto>,
  loginState: "logged_in" | "logged_out" | "stale" | "uninitialized" = "logged_in",
): readonly { readonly text: string; readonly tone: string }[] {
  const view = buildTraeAccountsView(traeSnapshot({
    overview: [traeEntry(entry)],
    loginStates: { p1: { profile_id: "p1", login_state: loginState, archive_available: true } },
  }));
  return view.rows[0].badges;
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

describe("FIX-19 Badge 语义色类名", () => {
  // 契约：五档 tone → status-badge 家族类名；ok 必须落到 status-badge--ok。
  const CASES: ReadonlyArray<readonly [BadgeTone, string]> = [
    ["neutral", "status-badge--neutral"],
    ["ok", "status-badge--ok"],
    ["warn", "status-badge--warning"],
    ["danger", "status-badge--danger"],
    ["accent", "status-badge--safe"],
  ];

  it("每档 tone 输出对应 status-badge 类名（ok = status-badge--ok）", () => {
    for (const [tone, expected] of CASES) {
      const { unmount } = render(<Badge tone={tone} testId={`badge-${tone}`}>状态</Badge>);
      expect(screen.getByTestId(`badge-${tone}`)).toHaveClass("status-badge", expected);
      unmount();
    }
  });

  it("status-badge--ok 在 components.css 里真实存在且用绿色系 token", () => {
    const css = readFileSync("src/styles/components.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    // 规则块存在
    expect(css).toMatch(/\.status-badge--ok\s*\{/);
    // 取该规则块正文（到下一个闭合花括号）
    const block = css.slice(css.indexOf(".status-badge--ok"));
    const body = block.slice(0, block.indexOf("}"));
    expect(body).toContain("var(--ok)");
    expect(body).toContain("var(--ok-soft-bg)");
    expect(body).toContain("var(--ok-line)");
    // 圆点（::before）用 --ok-dot
    expect(css).toMatch(/\.status-badge--ok::before\s*\{[^}]*var\(--ok-dot\)/);
  });

  it("warn / danger 仍映射既有琥珀与红色规则", () => {
    const css = readFileSync("src/styles/components.css", "utf8");
    expect(css).toMatch(/\.status-badge--warning\s*\{[^}]*var\(--warn\)/);
    expect(css).toMatch(/\.status-badge--danger\s*\{[^}]*var\(--danger\)/);
  });
});

describe("FIX-19 TRAE 账号徽章映射（签到槽）", () => {
  const today = localToday();

  it("已签 / 正常 → ok（绿）", () => {
    const badges = traeBadges({ checked_in: true });
    expect(badges[0]).toEqual({ text: "已签", tone: "ok" });
    expect(badges[1]).toEqual({ text: "正常", tone: "ok" });
  });

  it("未签 / 待重试 / 已过期 / 待登录 → warn（琥珀）", () => {
    expect(traeBadges({ checked_in: false })[0]).toEqual({ text: "未签", tone: "warn" });
    expect(traeBadges({ checked_in: false, last_attempt_outcome: "transport:timeout", last_attempt_date: today })[0])
      .toEqual({ text: "待重试", tone: "warn" });
    // stale 且非 relogin_only、access 未过期 → 已过期（可自动恢复）
    expect(traeBadges({ checked_in: true }, "stale")[1]).toEqual({ text: "已过期", tone: "warn" });
    expect(traeBadges({ checked_in: true }, "logged_out")[1]).toEqual({ text: "待登录", tone: "warn" });
  });

  it("签到失败 / 需重登 → danger（红）", () => {
    expect(traeBadges({ checked_in: false, last_attempt_outcome: "business:rejected", last_attempt_date: today })[0])
      .toEqual({ text: "签到失败", tone: "danger" });
    // 旧通道凭据（credential_legacy）→ relogin_only → 需重登
    expect(traeBadges({ checked_in: true, credential_legacy: true }, "stale")[1]).toEqual({ text: "需重登", tone: "danger" });
  });

  it("不可领取 / 未刷新 / 未登录 → neutral（灰，不确定态保持中性）", () => {
    expect(traeBadges({ checked_in: false, last_attempt_outcome: "not_eligible", last_attempt_date: today })[0])
      .toEqual({ text: "不可领取", tone: "neutral" });
    expect(traeBadges({ checked_in: null })[0]).toEqual({ text: "未刷新", tone: "neutral" });
    expect(traeBadges({ checked_in: true }, "uninitialized")[1]).toEqual({ text: "未登录", tone: "neutral" });
  });
});

describe("FIX-19 TRAE 工具账号池徽章映射", () => {
  const poolSnapshot = (status: TraeCnAccountDto["status"]): TraeAccountsSnapshot => traeSnapshot({
    traePool: [{ profile_id: "cn-1", display_name: "池账号", avatar_url: "", last_verified_at: null, status, is_current: false }],
  });

  it("active → 登录有效（绿）；expired → 登录已过期（琥珀）；未知 → 状态待验证（灰）", () => {
    expect(buildTraeAccountsView(poolSnapshot("active")).rows[0].badges[0]).toEqual({ text: "登录有效", tone: "ok" });
    expect(buildTraeAccountsView(poolSnapshot("expired")).rows[0].badges[0]).toEqual({ text: "登录已过期", tone: "warn" });
    expect(buildTraeAccountsView(poolSnapshot("unknown")).rows[0].badges[0]).toEqual({ text: "状态待验证", tone: "neutral" });
  });
});

describe("FIX-19 WorkBuddy 账号徽章映射（凭据槽）", () => {
  const badgeOf = (overrides: Partial<WorkBuddyAccountEntryDto>): { readonly text: string; readonly tone: string } =>
    buildWorkBuddyAccountsView(wbSnapshot({ pool: [wbAccount(overrides)] })).rows[0].badges[0];

  it("正常 → ok（绿）", () => {
    expect(badgeOf({})).toEqual({ text: "正常", tone: "ok" });
  });

  it("已过期 / 待确认 → warn（琥珀）", () => {
    expect(badgeOf({ access_token_expires_at_unix_seconds: NOW - 10 })).toEqual({ text: "已过期", tone: "warn" });
    expect(badgeOf({ access_token_expires_at_unix_seconds: 0, refresh_token_expires_at_unix_seconds: 0 }))
      .toEqual({ text: "待确认", tone: "warn" });
  });

  it("需重登 → danger（红）", () => {
    expect(badgeOf({ refresh_token_expires_at_unix_seconds: NOW - 10 })).toEqual({ text: "需重登", tone: "danger" });
  });

  it("已归档 → neutral（灰，保持中性）", () => {
    const badges = buildWorkBuddyAccountsView(wbSnapshot({ pool: [wbAccount({ archived: true })] })).rows[0].badges;
    expect(badges[0]).toEqual({ text: "已归档", tone: "neutral" });
  });
});
