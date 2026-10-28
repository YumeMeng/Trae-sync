import { describe, expect, it } from "vitest";
import type { WorkBuddyAccountEntryDto } from "../src/types/product";
import { buildWorkBuddyAccountsView, type WorkBuddyAccountsSnapshot } from "../src/features/accounts/workbuddyAccounts";

// ============================================================================
// P2-2：多份 .info 副本发现 → 账号页展示
//
// 背景：客户端在登录目录留下 `workbuddy-desktop.<stamp>.info` 历史副本，各自可能
// 是**不同账号**。后端把副本发现合并进 list_workbuddy_accounts，并用
// discovered_from 标记「池里还没有这个号」。
//
// 本文件守住两件事（纯 builder，零 React / 零命令）：
//   1) 已入池账号行为完全不变（无「待保存」徽章、切号可点）；
//   2) 副本发现的账号带「待保存」徽章、切号禁用并给出可执行原因——它没有可用
//      令牌，切过去必然失败，UI 不能把它伪装成能用的号。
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

function view(account: WorkBuddyAccountEntryDto): ReturnType<typeof buildWorkBuddyAccountsView>["rows"][number] {
  const snapshot: WorkBuddyAccountsSnapshot = {
    sessionHealth: null, pool: [account], checkinOverview: [], filter: "all", sort: "added", busy: WB_BUSY, nowUnixSeconds: NOW,
  };
  return buildWorkBuddyAccountsView(snapshot).rows[0];
}

describe("P2-2 副本发现账号的展示语义", () => {
  it("已入池账号：无「待保存」徽章，切号动作可用", () => {
    const row = view(wbAccount());
    expect(row.badges.some((badge) => badge.text === "待保存")).toBe(false);
    expect(row.actions).toHaveLength(1);
    expect(row.actions[0].disabled).toBeUndefined();
  });

  it("副本发现账号：带「待保存」徽章，切号禁用且原因可执行", () => {
    const row = view(wbAccount({ profile_id: "wb-2", account_id: "uid-2", discovered_from: "workbuddy-desktop.1758000000.info" }));
    const badge = row.badges.find((entry) => entry.text === "待保存");
    expect(badge?.tone).toBe("warn");
    expect(row.actions).toHaveLength(1);
    expect(row.actions[0].disabled?.reason).toContain("保存当前登录账号");
  });

  it("副本发现账号没有可用昵称：展示可理解的兜底名，不露文件名/uid", () => {
    const row = view(wbAccount({ profile_id: "wb-3", account_id: "uid-3", screen_name: "", discovered_from: "workbuddy-desktop.1758000000.info" }));
    expect(row.displayName).toBe("未保存的账号");
    expect(row.displayName).not.toContain("uid-3");
    expect(row.displayName).not.toContain(".info");
  });
});
