import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { installFakeInvoke, mockRoute, resetRoutes } from "./helpers/fakeInvoke";
import type { CheckinOverviewEntryDto } from "../src/types/account_switch";
import type { WorkBuddyAccountEntryDto } from "../src/types/product";

/**
 * FIX-18：账号页快照缓存 / 新鲜度门禁回归。
 *
 * 背景：页面用 hidden 保持挂载，active 由 false 变 true 时旧 effect 重跑，每次都全量
 * load(full)——能力/总览/环境/账号池/签到/参与集整轮 IPC，且一开始就 setLoading(true)
 * 把已有数据切成骨架，于是每次进入账号页都卡一下。
 *
 * 本文件用假时钟（Date.now 一并伪造）断言四件事：
 * 1. 60 秒内重新进入：读取次数不增加，数据直接可见（不闪骨架）；
 * 2. 超过 60 秒重新进入：恰好触发一次后台重拉，且首帧仍有旧数据；
 * 3. 切产品：重新读取，且旧产品数据不得出现在新产品的首帧；
 * 4. 无缓存首次进入：骨架 + 读取一次。
 */
vi.mock("@tauri-apps/api/core", async () => {
  const fake = await import("./helpers/fakeInvoke");
  return { invoke: fake.mockCoreInvoke };
});
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => undefined) }));
vi.mock("../src/platform/notify", () => ({
  notify: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), summary: vi.fn() },
}));

import { AccountsPage } from "../src/features/accounts/AccountsPage";

const mockInvoke = vi.mocked(invoke);
/** 判定时刻基准：令牌过期与登录槽求态都按 Unix 秒。 */
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;
/** 真实签到能力（transport 非 fixture → 页头给「添加账号」主行动）。 */
const REAL_CAPABILITY = { enabled: true, transport: "real_http", real_http_enabled: true, message: "真实签到已启用。" };
const MANAGED_EMPTY = {
  saved_accounts: [], switch_state: null, handoff_intent: null, history_is_separate: true,
  current_account: { profile_id: null, display_name: null, region: null, data_location_id: null, verification_state: "unknown", observed_at: null, reason: null },
  recent_verification: { verification_state: "unknown", checked_at: null, reason: null },
};

/** TRAE 总览条目（只需展示名与判定时刻字段）。 */
function traeEntry(profileId: string, name: string): CheckinOverviewEntryDto {
  return {
    profile_id: profileId, screen_name: name, account_id: "acct-" + profileId,
    created_at: "2026-08-01T00:00:00.000Z", last_verified_at: "2026-08-22T00:00:00.000Z",
    credits: 200, credits_cached_at: "2026-08-22T01:00:00.000Z", usage_remaining_credits: 1600,
    usage_cached_at: "2026-08-22T01:00:00.000Z", checked_in: true, device_tail: "8502",
    access_token_expires_at_unix_seconds: NOW + 10 * DAY, refresh_token_expires_at_unix_seconds: NOW + 170 * DAY,
    device_id: "249085123408502", display_name: null, masked_mobile: "138****0000", mobile_full: null,
    auto_checkin_enabled: true, refresh_error_code: null, credential_legacy: false,
    last_attempt_outcome: null, last_attempt_date: null,
  };
}

/** WB 池条目。 */
function wbAccount(profileId: string, name: string): WorkBuddyAccountEntryDto {
  return {
    profile_id: profileId, account_id: "acct-" + profileId, screen_name: name, domain: "workbuddy.example",
    access_token_expires_at_unix_seconds: NOW + 5 * DAY, refresh_token_expires_at_unix_seconds: NOW + 50 * DAY,
    minted_at_unix_seconds: NOW - DAY, last_updated_at_unix_seconds: NOW - 3600, display_name: "",
    archived: false, masked_phone: "",
  };
}

function installTraeRoutes(): void {
  mockRoute("get_checkin_capability", () => REAL_CAPABILITY);
  mockRoute("get_checkin_overview", () => [traeEntry("p1", "Beta 账号"), traeEntry("p2", "Alpha 账号")]);
  mockRoute("get_environment_state", () => ({
    env_id: "master", current_profile_id: null, current_account_name: null, running: false,
    observed_profile_id: "p1", data_dir: "C:\\data\\master",
    login_state: "logged_in", created_at_unix_seconds: 1750000000 }));
  mockRoute("get_managed_account_state", () => MANAGED_EMPTY);
  mockRoute("get_trae_instance_states", (args: { profileIds: readonly string[] }) => args.profileIds.map((profileId) => ({
    profile_id: profileId, login_state: "logged_in", archive_available: true,
  })));
}

function installWorkbuddyRoutes(): void {
  mockRoute("get_workbuddy_session_health", () => ({
    status: "active", uid: "acct-wb1", uin: "10001", domain: "workbuddy.example", captured_in_pool: true,
    access_expires_at_unix_seconds: NOW + 10 * DAY, refresh_expires_at_unix_seconds: NOW + 100 * DAY,
  }));
  mockRoute("list_workbuddy_accounts", () => ({ accounts: [wbAccount("wb1", "WB 账号甲")], skipped_records: [] }));
  mockRoute("get_workbuddy_checkin_overview", () => []);
  mockRoute("list_workbuddy_checkin_accounts", () => [{ profile_id: "wb1", screen_name: "WB 账号甲", enabled: true }]);
}

/** 某命令的调用次数（缓存断言只数「拍」）。 */
const callsOf = (cmd: string) => mockInvoke.mock.calls.filter((call) => call[0] === cmd).length;
/** 跑完挂起的 promise（假时钟下推进 0 毫秒即可 flush 微任务）。 */
const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(0); }); };
/** 推进假时钟（同时推进 Date.now，TTL 判定用的就是它）。 */
const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  resetRoutes();
  installFakeInvoke();
  installTraeRoutes();
  installWorkbuddyRoutes();
});

afterEach(() => { vi.useRealTimers(); });

describe("账号页快照缓存与新鲜度门禁（FIX-18）", () => {
  // 无缓存首次进入：先骨架，读取恰好一次，数据到手后渲染行。
  it("无缓存首次进入：骨架 + 读取一次", async () => {
    render(<AccountsPage active={true} productId="trae_cn" />);
    // 首帧无任何数据 → 骨架（不是空账号冒充）。
    expect(screen.getByText("正在读取账号信息…")).toBeInTheDocument();
    expect(callsOf("get_checkin_overview")).toBe(1);
    await settle();
    expect(screen.getByTestId("account-card-p1")).toBeInTheDocument();
    expect(screen.queryByText("正在读取账号信息…")).not.toBeInTheDocument();
    expect(callsOf("get_checkin_overview")).toBe(1);
  });

  // 60 秒内重新进入：一次 IPC 都不多，数据直接可见（不闪骨架）。
  it("60 秒内重新进入：读取次数不增加，数据直接可见", async () => {
    const rendered = render(<AccountsPage active={true} productId="trae_cn" />);
    await settle();
    expect(screen.getByTestId("account-card-p1")).toBeInTheDocument();
    const base = callsOf("get_checkin_overview");

    // 离开（页面 hidden，仍挂载）：不发 IPC。
    await act(async () => { rendered.rerender(<AccountsPage active={false} productId="trae_cn" />); });
    await settle();
    expect(callsOf("get_checkin_overview")).toBe(base);

    // 30 秒后再进入（仍在 60 秒 TTL 内）：首帧即有数据，读取次数不增加。
    await tick(30_000);
    await act(async () => { rendered.rerender(<AccountsPage active={true} productId="trae_cn" />); });
    expect(screen.getByTestId("account-card-p1")).toBeInTheDocument();
    expect(screen.queryByText("正在读取账号信息…")).not.toBeInTheDocument();
    await settle();
    expect(callsOf("get_checkin_overview")).toBe(base);
    expect(screen.getByTestId("account-card-p1")).toBeInTheDocument();
  });

  // 超过 60 秒重新进入：恰好一次后台重拉；首帧仍渲染旧数据（不闪骨架）。
  it("超过 60 秒重新进入：触发一次后台重拉，首帧不闪骨架", async () => {
    const rendered = render(<AccountsPage active={true} productId="trae_cn" />);
    await settle();
    const base = callsOf("get_checkin_overview");
    expect(base).toBe(1);

    await act(async () => { rendered.rerender(<AccountsPage active={false} productId="trae_cn" />); });
    await tick(61_000);
    await act(async () => { rendered.rerender(<AccountsPage active={true} productId="trae_cn" />); });
    // 首帧：缓存数据先上屏（后台校验不置骨架）。
    expect(screen.getByTestId("account-card-p1")).toBeInTheDocument();
    expect(screen.queryByText("正在读取账号信息…")).not.toBeInTheDocument();
    await settle();
    // 恰好重拉一次（不是每次渲染都拉）。
    expect(callsOf("get_checkin_overview")).toBe(base + 1);
  });

  // 手动刷新不受 TTL 限制：60 秒内点页头刷新照样发命令（且不推进新鲜度）。
  it("手动刷新不受 TTL 限制：60 秒内点刷新仍读取", async () => {
    render(<AccountsPage active={true} productId="trae_cn" />);
    await settle();
    const base = callsOf("get_checkin_overview");
    await act(async () => { screen.getByTestId("account-refresh-local").click(); });
    await settle();
    expect(callsOf("get_checkin_overview")).toBe(base + 1);
  });

  // 切产品：重新读取，且旧产品数据不得出现在新产品首帧。
  it("切产品：重新读取，不显示旧产品数据", async () => {
    const rendered = render(<AccountsPage active={true} productId="trae_cn" />);
    await settle();
    expect(screen.getByTestId("account-card-p1")).toBeInTheDocument();
    const traeBase = callsOf("get_checkin_overview"), wbBase = callsOf("list_workbuddy_accounts");

    // TRAE → WB（同一时刻，TRAE 刚读过 60 秒内）：首帧即不得出现 TRAE 行，且必须重拉 WB。
    await act(async () => { rendered.rerender(<AccountsPage active={true} productId="workbuddy" />); });
    expect(screen.queryByTestId("account-card-p1")).not.toBeInTheDocument();
    await settle();
    expect(screen.queryByTestId("account-card-p1")).not.toBeInTheDocument();
    expect(screen.getByTestId("workbuddy-pool-card-wb1")).toBeInTheDocument();
    expect(callsOf("list_workbuddy_accounts")).toBe(wbBase + 1);
    expect(callsOf("get_checkin_overview")).toBe(traeBase);

    // WB → TRAE：TRAE 有缓存，但切产品一律重拉，且 WB 数据不得漏进 TRAE 页。
    await act(async () => { rendered.rerender(<AccountsPage active={true} productId="trae_cn" />); });
    expect(screen.queryByTestId("workbuddy-pool-card-wb1")).not.toBeInTheDocument();
    await settle();
    expect(screen.getByTestId("account-card-p1")).toBeInTheDocument();
    expect(callsOf("get_checkin_overview")).toBe(traeBase + 1);
  });
});
