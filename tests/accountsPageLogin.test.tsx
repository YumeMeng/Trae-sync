import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeInvoke, mockCoreInvoke, mockRoute, resetRoutes } from "./helpers/fakeInvoke";
import type { CheckinOverviewEntryDto } from "../src/types/account_switch";

// 共享 fakeInvoke 路由器（用法见 tests/helpers/fakeInvoke.ts 头注释）。
vi.mock("@tauri-apps/api/core", async () => {
  const fake = await import("./helpers/fakeInvoke");
  return { invoke: fake.mockCoreInvoke };
});
// 批量进度事件订阅：jsdom 无 Tauri IPC，listen 给空退订函数即可。
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => undefined) }));
vi.mock("../src/platform/notify", () => ({
  notify: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), summary: vi.fn() },
}));

import { notify } from "../src/platform/notify";
import { AccountsPage } from "../src/features/accounts/AccountsPage";

/**
 * 添加账号 / OAuth 登录（FIX-1，Spec B-1）：旧 AccountCenterTrae L444-499 是 begin 后**立即**
 * await complete 的一条阻塞链——授权完成即自动入池，不需要用户再点任何按钮，等待区只有
 * 「取消登录」。P4c-6b-2c 曾拆成两步并加「我已完成登录」按钮 + 登录地址复制，导致用户不点
 * 就永不入池、且与接缝表文案（「完成授权后此处会自动继续」）矛盾；本测试锁死恢复后的语义。
 */

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;
/** 真实签到能力（transport 非 fixture → 页头给「添加账号」主行动 + 登录接缝）。 */
const REAL_CAPABILITY = { enabled: true, transport: "real_http", real_http_enabled: true, message: "真实签到已启用。" };

/** 登录成功后入池的新账号（总览条目：凭据健康、已签）。 */
const NEW_ENTRY: CheckinOverviewEntryDto = {
  profile_id: "p9", screen_name: "新登录账号", account_id: "acct-p9",
  created_at: "2026-10-20T00:00:00.000Z", last_verified_at: "2026-10-24T00:00:00.000Z",
  credits: 200, credits_cached_at: "2026-10-24T01:00:00.000Z", usage_remaining_credits: 1800,
  usage_cached_at: "2026-10-24T01:00:00.000Z", checked_in: true, device_tail: "8502",
  access_token_expires_at_unix_seconds: NOW + 10 * DAY, refresh_token_expires_at_unix_seconds: NOW + 170 * DAY,
  device_id: "249085123408502", display_name: null, masked_mobile: "139****0000", mobile_full: null,
  auto_checkin_enabled: true, refresh_error_code: null, credential_legacy: false,
  last_attempt_outcome: null, last_attempt_date: null,
};

/** 手动闸门：complete 的 resolve 由用例控制，用于观察「等待中」的界面。 */
function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let release: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => { release = resolve; });
  return { promise, resolve: release };
}

/** TRAE 读取路由：初始空总览（还没有账号）；afterLogin 置真后总览带新账号。 */
function installRoutes(state: { loggedIn: boolean }): void {
  mockRoute("get_checkin_capability", () => REAL_CAPABILITY);
  mockRoute("get_checkin_overview", () => (state.loggedIn ? [NEW_ENTRY] : []));
  mockRoute("get_environment_state", () => ({
    env_id: "master", current_profile_id: null, current_account_name: null, running: false,
    observed_profile_id: null, data_dir: "C:\\data\\master",
    login_state: "logged_out", created_at_unix_seconds: 1750000000 }));
  mockRoute("get_managed_account_state", () => ({
    saved_accounts: [], switch_state: null, handoff_intent: null, history_is_separate: true,
    current_account: { profile_id: null, display_name: null, region: null, data_location_id: null, verification_state: "unknown", observed_at: null, reason: null },
    recent_verification: { verification_state: "unknown", checked_at: null, reason: null },
  }));
  mockRoute("get_trae_instance_states", (args: { profileIds: readonly string[] }) => args.profileIds.map((profileId) => ({
    profile_id: profileId, login_state: "logged_in", archive_available: true,
  })));
}

/** 某命令的调用次数（invoke 首参即命令名）。 */
const callsOf = (cmd: string): number => mockCoreInvoke.mock.calls.filter((call) => call[0] === cmd).length;

beforeEach(() => {
  resetRoutes();
  installFakeInvoke();
  vi.clearAllMocks();
});

describe("添加账号 OAuth（FIX-1：begin 后自动 complete，无需手点）", () => {
  // 核心回归：点「打开浏览器」→ begin → **自动** await complete → 成功后重读缓存入池。
  // 全程不点任何「我已完成登录」（该按钮在旧实现与本实现中都不存在）。
  it("授权完成后自动收尾入池：未手点也发出 complete 并出现新账号行", async () => {
    const state = { loggedIn: false };
    installRoutes(state);
    const gate = deferred<unknown>();
    mockRoute("begin_checkin_login", () => ({ attempt_id: 7, login_url: "https://login.example/auth" }));
    mockRoute("complete_checkin_login", () => gate.promise);

    render(<AccountsPage active={true} productId="trae_cn" />);
    await screen.findByTestId("account-center__empty-actions");
    fireEvent.click(screen.getByTestId("account-add-primary"));
    fireEvent.click(await screen.findByTestId("account-login-open-browser"));

    // begin 之后 complete 立刻发出（不依赖任何按钮点击）。
    await waitFor(() => expect(callsOf("complete_checkin_login")).toBe(1));
    expect(callsOf("begin_checkin_login")).toBe(1);
    // 等待态文案逐字沿用旧实现（与 pageAdapters 的 waitingHint 同源，行为与文案一致）。
    expect(screen.getByRole("dialog", { name: "添加账号" }).textContent)
      .toContain("已在隔离浏览器打开 TRAE 登录页，完成登录后此处会自动继续；期间无需手动刷新。");

    // 回调到达：complete resolve → 成功提示 + 关层 + 重读缓存 → 新账号行入池。
    state.loggedIn = true;
    gate.resolve({ profile_id: "p9", account_id: "acct-p9", screen_name: "新登录账号", avatar_url: "",
      acceptance: "passed", mobile_full: "13900000000" });
    expect(await screen.findByTestId("account-card-p9")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "添加账号" })).not.toBeInTheDocument());
    expect(vi.mocked(notify.success)).toHaveBeenCalledWith("账号“新登录账号”登录成功。");
  });

  // 旧实现等待区只有一个动作：取消登录。手点式「我已完成登录」与登录地址复制都是新增能力，
  // Spec B-1 判定为回归/越界，已删除——此处锁死它们不再出现。
  it("等待态只有取消登录：无「我已完成登录」、无登录地址复制", async () => {
    installRoutes({ loggedIn: false });
    mockRoute("begin_checkin_login", () => ({ attempt_id: 7, login_url: "https://login.example/auth" }));
    mockRoute("complete_checkin_login", () => deferred<unknown>().promise);

    render(<AccountsPage active={true} productId="trae_cn" />);
    await screen.findByTestId("account-center__empty-actions");
    fireEvent.click(screen.getByTestId("account-add-primary"));
    fireEvent.click(await screen.findByTestId("account-login-open-browser"));

    await waitFor(() => expect(callsOf("complete_checkin_login")).toBe(1));
    const dialog = screen.getByRole("dialog", { name: "添加账号" });
    expect(dialog.textContent).toContain("取消登录");
    expect(screen.queryByTestId("account-login-complete")).not.toBeInTheDocument();
    expect(screen.queryByTestId("account-login-copy-url")).not.toBeInTheDocument();
    expect(screen.queryByTestId("account-login-url")).not.toBeInTheDocument();
    expect(dialog.textContent).not.toContain("我已完成登录");
  });

  // 取消仍走旧语义（P7-4）：等待期点「取消登录」→ cancel 命令发出、中性提示、弹层收起。
  it("等待期取消：发出 cancel 并收起弹层（不报错）", async () => {
    installRoutes({ loggedIn: false });
    mockRoute("begin_checkin_login", () => ({ attempt_id: 7, login_url: "https://login.example/auth" }));
    mockRoute("complete_checkin_login", () => Promise.reject("login_cancelled"));
    mockRoute("cancel_checkin_login", () => undefined);

    render(<AccountsPage active={true} productId="trae_cn" />);
    await screen.findByTestId("account-center__empty-actions");
    fireEvent.click(screen.getByTestId("account-add-primary"));
    fireEvent.click(await screen.findByTestId("account-login-open-browser"));

    await waitFor(() => expect(vi.mocked(notify.info)).toHaveBeenCalledWith(
      "登录已取消；若浏览器已关闭或未完成授权，可重新发起登录。"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "添加账号" })).not.toBeInTheDocument());
    expect(notify.error).not.toHaveBeenCalled();
    // 取消后面板恢复可再次发起（单槽已清）。
    expect(screen.getByTestId("account-add-primary")).not.toBeDisabled();
  });
});
