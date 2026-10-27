import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeInvoke, mockRoute, resetRoutes } from "./helpers/fakeInvoke";
import type { WorkBuddyAccountEntryDto } from "../src/types/product";

vi.mock("@tauri-apps/api/core", async () => {
  const fake = await import("./helpers/fakeInvoke");
  return { invoke: fake.mockCoreInvoke };
});
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => undefined) }));
vi.mock("../src/platform/notify", () => ({
  notify: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), summary: vi.fn() },
}));

import { notify } from "../src/platform/notify";
import { AccountsPage } from "../src/features/accounts/AccountsPage";

/**
 * FIX-7（Standards M-9 第三处）：WB 两路旁路读取（参与集 / 逐账号余额）失败不再用
 * `.catch(() => null / [])` 伪装成「没有」——失败时已有数据不清空，且 error 可见（保留位通知）。
 */
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;

function wbAccount(profileId: string, name: string): WorkBuddyAccountEntryDto {
  return {
    profile_id: profileId, account_id: `acct-${profileId}`, screen_name: name, domain: "workbuddy.example",
    access_token_expires_at_unix_seconds: NOW + 5 * DAY, refresh_token_expires_at_unix_seconds: NOW + 50 * DAY,
    minted_at_unix_seconds: NOW - DAY, last_updated_at_unix_seconds: NOW - 3600, display_name: "",
    archived: false, masked_phone: "",
  };
}

beforeEach(() => {
  resetRoutes();
  installFakeInvoke();
  vi.clearAllMocks();
});

describe("WB 账号页旁路读取失败（FIX-7 / M-9 第三处）", () => {
  it("参与集读取失败：保留上次数据并 notify.error，不静默成「全部未参与」", async () => {
    let failParticipation = false;
    mockRoute("get_workbuddy_session_health", () => ({
      status: "active", uid: "acct-wb1", uin: "10001", domain: "workbuddy.example", captured_in_pool: true,
      access_expires_at_unix_seconds: NOW + 10 * DAY, refresh_expires_at_unix_seconds: NOW + 100 * DAY,
    }));
    mockRoute("list_workbuddy_accounts", () => ({ accounts: [wbAccount("wb1", "WB 账号甲"), wbAccount("wb2", "备用号")], skipped_records: [] }));
    mockRoute("get_workbuddy_checkin_overview", () => []);
    mockRoute("list_workbuddy_checkin_accounts", () => {
      if (failParticipation) return Promise.reject(new Error("boom"));
      return [{ profile_id: "wb1", screen_name: "WB 账号甲", enabled: true }];
    });

    render(<AccountsPage active={true} productId="workbuddy" />);
    await screen.findByTestId("workbuddy-pool-card-wb1");

    // 刷新时两路旁路失败：数据面不清空（行仍在），失败原因经保留位 notify.error 上屏。
    failParticipation = true;
    fireEvent.click(screen.getByTestId("workbuddy-refresh"));
    await waitFor(() => expect(vi.mocked(notify.error)).toHaveBeenCalledWith(
      expect.stringContaining("自动签到参与状态暂时不可读取"), expect.any(String),
    ));
    // 失败不清空：两个账号行仍在，不退回空态/错误卡。
    expect(screen.getByTestId("workbuddy-pool-card-wb1")).toBeInTheDocument();
    expect(screen.getByTestId("workbuddy-pool-card-wb2")).toBeInTheDocument();
    expect(screen.queryByTestId("workbuddy-page__empty")).not.toBeInTheDocument();
  });
});
