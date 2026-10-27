import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeInvoke, mockCoreInvoke, mockRoute, resetRoutes } from "./helpers/fakeInvoke";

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
 * P1-5 / 审计 WB-AUDIT-A 附注 c：WB 账号详情补「单账号刷新凭据」入口。
 *
 * 方案 = **不新增后端按账号续期命令**，详情入口只在「该账号 == 当前登录账号」时可用，
 * 非当前账号给禁用原因（真实限制写在按钮悬浮说明与分区说明里）。本测试钉住四件事：
 * 1) 详情页确实出现该动作（workbuddy-detail-refresh-credentials）；
 * 2) 点击 → 二次确认 → 只调用 refresh_workbuddy_account 这一条命令，成功后重读缓存；
 * 3) 回执点名账号（成功带有效期、仍充裕走中性提示、失败带账号名与人话原因）；
 * 4) 非当前账号：按钮禁用 + 原因如实说明「只支持刷新当前登录账号」，且点不动命令。
 */

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;

/** WB 池条目（凭据有效、未归档、无备注名）。 */
const wbAccount = (profileId: string, name: string, uid: string) => ({
  profile_id: profileId, account_id: uid, screen_name: name, domain: "workbuddy.example",
  access_token_expires_at_unix_seconds: NOW + 5 * DAY, refresh_token_expires_at_unix_seconds: NOW + 50 * DAY,
  minted_at_unix_seconds: NOW - DAY, last_updated_at_unix_seconds: NOW - 3600, display_name: "",
  archived: false, masked_phone: "",
});

/** 基础读取路由：会话健康 uid = acct-wb1（即 wb1 是当前登录账号），池内两行。 */
function installRoutes(uid = "acct-wb1"): void {
  mockRoute("get_workbuddy_session_health", () => ({
    status: "active", uid, uin: "10001", domain: "workbuddy.example", captured_in_pool: true,
    access_expires_at_unix_seconds: NOW + 10 * DAY, refresh_expires_at_unix_seconds: NOW + 100 * DAY,
  }));
  mockRoute("list_workbuddy_accounts", () => ({ accounts: [wbAccount("wb1", "WB 账号甲", "acct-wb1"), wbAccount("wb2", "WB 账号乙", "acct-wb2")], skipped_records: [] }));
  mockRoute("get_workbuddy_checkin_overview", () => []);
  mockRoute("list_workbuddy_checkin_accounts", () => []);
}

const callsOf = (cmd: string): number => mockCoreInvoke.mock.calls.filter((call) => call[0] === cmd).length;

/** 打开指定行的详情（行点击进详情）。 */
async function openDetail(rowId: string): Promise<void> {
  fireEvent.click(await screen.findByTestId(`workbuddy-pool-card-${rowId}`));
  await screen.findByTestId("account-detail-back");
}

/** TRAE 读取路由（真实总览一行 + 实测当前账号 + 登录态）：验证 P1-5 重构后 TRAE 入口仍照旧。 */
function installTraeRoutes(): void {
  mockRoute("get_checkin_capability", () => ({ enabled: true, transport: "real_http", real_http_enabled: true, message: "真实签到已启用。" }));
  mockRoute("get_checkin_overview", () => [{
    profile_id: "p1", screen_name: "TRAE 账号", account_id: "acct-p1",
    created_at: "2026-08-01T00:00:00.000Z", last_verified_at: "2026-08-22T00:00:00.000Z",
    credits: 200, credits_cached_at: "2026-08-22T01:00:00.000Z", usage_remaining_credits: 1600,
    usage_cached_at: "2026-08-22T01:00:00.000Z", checked_in: true, device_tail: "8502",
    access_token_expires_at_unix_seconds: NOW + 10 * DAY, refresh_token_expires_at_unix_seconds: NOW + 170 * DAY,
    device_id: "249085123408502", display_name: null, masked_mobile: "138****0000", mobile_full: null,
    auto_checkin_enabled: true, refresh_error_code: null, credential_legacy: false,
    last_attempt_outcome: null, last_attempt_date: null,
  }]);
  mockRoute("get_environment_state", () => ({
    env_id: "master", current_profile_id: null, current_account_name: null, running: false,
    observed_profile_id: "p1", data_dir: "C:\\data\\master", login_state: "logged_in", created_at_unix_seconds: 1750000000 }));
  mockRoute("get_managed_account_state", () => ({
    saved_accounts: [], switch_state: null, handoff_intent: null, history_is_separate: true,
    current_account: { profile_id: null, display_name: null, region: null, data_location_id: null, verification_state: "unknown", observed_at: null, reason: null },
    recent_verification: { verification_state: "unknown", checked_at: null, reason: null },
  }));
  mockRoute("get_trae_instance_states", (args: { profileIds: readonly string[] }) => args.profileIds.map((profileId) => ({
    profile_id: profileId, login_state: "logged_in", archive_available: true,
  })));
}

beforeEach(() => {
  resetRoutes();
  installFakeInvoke();
  vi.mocked(notify.success).mockClear();
  vi.mocked(notify.error).mockClear();
  vi.mocked(notify.info).mockClear();
  vi.mocked(notify.warning).mockClear();
  vi.mocked(notify.summary).mockClear();
});

describe("WB 详情单账号刷新凭据（P1-5）", () => {
  // 契约 1：当前登录账号的详情里，凭据健康度区出现该动作（动作 id = 旧前瞻 testid）。
  it("当前登录账号：详情页出现「刷新登录凭据」动作且可用", async () => {
    installRoutes();
    render(<AccountsPage active={true} productId="workbuddy" />);
    await openDetail("wb1");

    const button = await screen.findByTestId("workbuddy-detail-refresh-credentials");
    expect(button).toBeEnabled();
    expect(button.textContent).toContain("刷新登录凭据");
    // 分区说明按当前账号口径写（非当前账号才给「只支持刷当前登录账号」的禁用说明）。
    expect(screen.getByText(/也可在这里手动刷新当前登录账号的凭据/)).toBeInTheDocument();
  });

  // 契约 2 + 3：点击 → 先弹确认层（testid 逐字）→ 确认才发命令 → 回执点名账号 → 重读缓存。
  it("点击 → 二次确认 → 只发 refresh_workbuddy_account，成功回执带账号名与有效期并刷新", async () => {
    installRoutes();
    mockRoute("refresh_workbuddy_account", () => ({
      renewed: true, access_expires_at_unix_seconds: NOW + 9 * DAY,
      refresh_expires_at_unix_seconds: NOW + 90 * DAY, account_id: "acct-wb1", display_name: "WB 账号甲",
    }));
    render(<AccountsPage active={true} productId="workbuddy" />);
    await openDetail("wb1");
    const listBefore = callsOf("list_workbuddy_accounts");

    fireEvent.click(await screen.findByTestId("workbuddy-detail-refresh-credentials"));
    const dialog = await screen.findByTestId("workbuddy-detail-credentials-confirm");
    // 弹层正文写明真实限制，且点名本行账号。
    expect(dialog.textContent).toContain("WB 账号甲");
    expect(dialog.textContent).toContain("只支持刷新当前登录的这个账号");
    // 确认前不发命令（单次确认纪律）。
    expect(callsOf("refresh_workbuddy_account")).toBe(0);

    fireEvent.click(screen.getByTestId("workbuddy-detail-credentials-confirm-confirm"));
    await waitFor(() => expect(notify.success).toHaveBeenCalled());
    // 命令正确：只发续期命令，不走 TRAE 的批量凭据命令。
    expect(callsOf("refresh_workbuddy_account")).toBe(1);
    expect(callsOf("refresh_checkin_credentials")).toBe(0);
    const text = vi.mocked(notify.success).mock.calls[0][0];
    expect(text).toContain("WB 账号甲");
    expect(text).toContain("登录凭据已更新，有效期至");
    // 成功后 refresh（重读本机缓存）。
    await waitFor(() => expect(callsOf("list_workbuddy_accounts")).toBeGreaterThan(listBefore));
  });

  // 契约 3：仍充裕（renewed=false）走中性提示 —— 不能把「未轮换」谎报成「已更新」。
  it("仍充裕时走中性提示，不谎报成功", async () => {
    installRoutes();
    mockRoute("refresh_workbuddy_account", () => ({
      renewed: false, access_expires_at_unix_seconds: NOW + 30 * DAY,
      refresh_expires_at_unix_seconds: NOW + 90 * DAY, account_id: "acct-wb1", display_name: "WB 账号甲",
    }));
    render(<AccountsPage active={true} productId="workbuddy" />);
    await openDetail("wb1");

    fireEvent.click(await screen.findByTestId("workbuddy-detail-refresh-credentials"));
    fireEvent.click(await screen.findByTestId("workbuddy-detail-credentials-confirm-confirm"));
    await waitFor(() => expect(notify.info).toHaveBeenCalled());
    expect(vi.mocked(notify.info).mock.calls[0][0]).toContain("WB 账号甲");
    expect(vi.mocked(notify.info).mock.calls[0][0]).toContain("登录凭据仍充裕");
    expect(notify.success).not.toHaveBeenCalled();
  });

  // 契约 3：失败提示必须带账号名（旧池级入口的失败句不带账号名，详情入口要带）。
  it("失败提示带账号名与人话原因（不把原始错误码搬上界面）", async () => {
    installRoutes();
    mockRoute("refresh_workbuddy_account", () => { throw "workbuddy_refresh_rejected"; });
    render(<AccountsPage active={true} productId="workbuddy" />);
    await openDetail("wb1");

    fireEvent.click(await screen.findByTestId("workbuddy-detail-refresh-credentials"));
    fireEvent.click(await screen.findByTestId("workbuddy-detail-credentials-confirm-confirm"));
    await waitFor(() => expect(notify.error).toHaveBeenCalled());
    const text = vi.mocked(notify.error).mock.calls[0][0];
    expect(text).toContain("账号「WB 账号甲」刷新登录凭据失败");
    expect(text).toContain("账号池中的登录凭据已失效");
    expect(text).not.toContain("workbuddy_refresh_rejected");
    expect(notify.success).not.toHaveBeenCalled();
  });

  // 契约 4（所选方案的核心）：非当前登录账号 → 按钮禁用 + 原因如实，且点不动命令。
  it("非当前账号：按钮禁用并给真实原因，点击不发命令", async () => {
    installRoutes();
    render(<AccountsPage active={true} productId="workbuddy" />);
    await openDetail("wb2");

    const button = await screen.findByTestId("workbuddy-detail-refresh-credentials");
    expect(button).toBeDisabled();
    expect(button.getAttribute("title")).toBe("该账号不是 WorkBuddy 当前登录的账号，无法在这里刷新它的凭据");
    // 分区说明给可执行指引（去客户端登录它），不给「点了必然刷错号」的假按钮。
    expect(screen.getByText(/该账号当前不是客户端登录账号/)).toBeInTheDocument();

    fireEvent.click(button);
    // 禁用按钮不触发动作：既不弹确认层，也不发任何续期命令。
    expect(screen.queryByTestId("workbuddy-detail-credentials-confirm")).not.toBeInTheDocument();
    expect(callsOf("refresh_workbuddy_account")).toBe(0);
  });

  // 回归（P1-5 重构）：TRAE 详情入口仍按自己的动作 id 与逐账号命令工作，
  // 不被 WB 的单条回执路径顶掉（动作 id 与命令都来自接缝表，两产品各一份）。
  it("TRAE 详情：仍走 account-detail-refresh-credentials + 逐账号命令", async () => {
    installTraeRoutes();
    mockRoute("refresh_checkin_credentials", (args: { profileIds: readonly string[] }) => args.profileIds.map((profileId) => ({
      profile_id: profileId, screen_name: "TRAE 账号", refreshed: true, error_code: null,
    })));
    render(<AccountsPage active={true} productId="trae_cn" />);
    fireEvent.click(await screen.findByTestId("account-card-p1"));
    await screen.findByTestId("account-detail-back");

    fireEvent.click(await screen.findByTestId("account-detail-refresh-credentials"));
    fireEvent.click(await screen.findByTestId("account-detail-credentials-confirm-confirm"));
    await waitFor(() => expect(notify.success).toHaveBeenCalled());
    expect(callsOf("refresh_checkin_credentials")).toBe(1);
    expect(callsOf("refresh_workbuddy_account")).toBe(0);
    expect(vi.mocked(notify.success).mock.calls[0][0]).toBe("登录凭据已更新，无需重新登录。");
  });

  // 契约 4 边界：会话健康读不到（uid 未知）时不禁用 —— 不断言「不是当前账号」。
  it("会话健康读取失败（uid 未知）：按钮仍可用，不臆测当前账号", async () => {
    installRoutes("");
    render(<AccountsPage active={true} productId="workbuddy" />);
    await openDetail("wb2");

    expect(await screen.findByTestId("workbuddy-detail-refresh-credentials")).toBeEnabled();
  });
});