import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { EnvironmentPage } from "../src/features/environment/EnvironmentPage";
import { installFakeInvoke, mockRoute, resetRoutes } from "./helpers/fakeInvoke";
/**
 * FIX-3（Spec 审查 B-3）：环境页 5 秒运行态轮询回归。
 * 旧实现 main:src/components/EnvironmentPage.tsx L177-197：active 时每 5 秒
 * get_environment_state + list_environments({includeSize:false})，失败静默，卸载/切页清定时器。
 * 本文件用 fake timers 断言：5 秒整触发一次、只走轻量命令（不重聚合体检）、卸载后不再触发。
 */
vi.mock("@tauri-apps/api/core", async () => {
  const fake = await import("./helpers/fakeInvoke");
  return { invoke: fake.mockCoreInvoke };
});
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("../src/platform/notify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/platform/notify")>();
  return { ...actual, notify: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), summary: vi.fn() } };
});
import { notify } from "../src/platform/notify";
const mockInvoke = vi.mocked(invoke), notifyMock = vi.mocked(notify);

// ===== fixtures（与后端 DTO 同形，仅取本票需要的字段） =====
const state = { env_id: "master", current_profile_id: "profile-a", current_account_name: "账号甲", observed_profile_id: "profile-a", data_dir: "C:\\data\\master", running: true, login_state: "logged_in", created_at_unix_seconds: 1750000000 };
const master = { env_id: "master", name: "主库", is_master: true, current_profile_id: "profile-a", current_account_name: "账号甲", data_dir: "C:\\data\\master", running: true, login_state: "logged_in", created_at_unix_seconds: 1750000000, size_bytes: 1048576 };
const checkup = { status: "ready", current_account_name: "账号甲", orphan_project_count: 0, orphan_session_count: 0, accounts: [] };
const selfCheck = { level: "healthy", can_repair: false, current_account_name: "账号甲", observed_account_name: "账号甲", checks: [] };
const wbSession = { status: "active", uid: "uid-1", uin: "uid-1", domain: "workbuddy.example", access_expires_at_unix_seconds: 1799999999, refresh_expires_at_unix_seconds: 1799999999, captured_in_pool: true };

/** 某命令的调用次数（轮询断言只数「拍」，不看参数）。 */
const callsOf = (cmd: string) => mockInvoke.mock.calls.filter((call) => call[0] === cmd).length;
/** 带体积的列表读取次数（轮询红线：一次都不许出现）。 */
const fullListCalls = () => mockInvoke.mock.calls
  .filter((call) => call[0] === "list_environments" && (call[1] as { includeSize?: boolean } | undefined)?.includeSize === true).length;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks(); resetRoutes(); installFakeInvoke();
  mockRoute("get_environment_state", () => state); mockRoute("list_environments", () => [master]);
  mockRoute("get_master_checkup", () => checkup); mockRoute("get_master_self_check", () => selfCheck);
  mockRoute("get_workbuddy_session_health", () => wbSession);
  mockRoute("check_workbuddy_login_health", () => ({ status: "active", live_status: "verified" }));
  mockRoute("get_workbuddy_probe_info", () => ({ running: true, process_count: 1, app: "WorkBuddy", version: "3.2.0", platform: "win32", install_path: null, install_source: null, data_root: null }));
});
afterEach(() => { vi.useRealTimers(); });

/** 渲染 + 用假时钟跑完首读（首读是 promise，不是定时器）。 */
async function mountAndSettle(element: JSX.Element) {
  const rendered = render(element);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  return rendered;
}

describe("环境页运行态轮询（FIX-3 / 旧 L177-197）", () => {
  it("TRAE：每 5 秒整校准一次运行态与列表，只走轻量命令（不带体积、不重聚合体检）", async () => {
    await mountAndSettle(<EnvironmentPage active productId="trae_cn" />);
    expect(screen.getByTestId("env-master-card")).toBeInTheDocument();
    const baseState = callsOf("get_environment_state"), baseList = callsOf("list_environments");
    expect(baseState).toBe(1); expect(baseList).toBe(1); expect(fullListCalls()).toBe(1); // 首读带体积
    // 4.999 秒：一拍都不许提前。
    await act(async () => { await vi.advanceTimersByTimeAsync(4999); });
    expect(callsOf("get_environment_state")).toBe(baseState); expect(callsOf("list_environments")).toBe(baseList);
    // 跨过 5 秒：恰好一拍，且列表读取不带体积。
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(callsOf("get_environment_state")).toBe(baseState + 1); expect(callsOf("list_environments")).toBe(baseList + 1);
    expect(fullListCalls()).toBe(1); // 轮询零体积遍历
    // 再 10 秒：两拍（节奏稳定，不是补跑）。
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(callsOf("get_environment_state")).toBe(baseState + 3);
    // 体检聚合是重活：轮询红线——定时器一拍都没触发它。
    expect(callsOf("get_master_checkup")).toBe(1); expect(callsOf("get_master_self_check")).toBe(1);
  });
  it("卸载即清定时器：之后任意推进都不再触发读取", async () => {
    const rendered = await mountAndSettle(<EnvironmentPage active productId="trae_cn" />);
    const baseState = callsOf("get_environment_state");
    rendered.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(callsOf("get_environment_state")).toBe(baseState);
    expect(callsOf("list_environments")).toBe(1);
  });
  it("切页（active=false）即清定时器：后台页零 IPC", async () => {
    const rendered = await mountAndSettle(<EnvironmentPage active productId="trae_cn" />);
    const baseState = callsOf("get_environment_state");
    await act(async () => { rendered.rerender(<EnvironmentPage active={false} productId="trae_cn" />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(callsOf("get_environment_state")).toBe(baseState);
  });
  it("切产品到 WB（能力表 liveStats=manual-only）：零定时器，30 秒零读取", async () => {
    await mountAndSettle(<EnvironmentPage active productId="workbuddy" />);
    expect(screen.getByTestId("workbuddy-env-client-card")).toBeInTheDocument();
    const baseState = callsOf("get_workbuddy_session_health");
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(callsOf("get_workbuddy_session_health")).toBe(baseState);
    expect(callsOf("get_environment_state")).toBe(0);
  });
  it("轮询失败静默：不弹通知、不翻错误卡，卡片与已有数据保留（下一拍继续）", async () => {
    await mountAndSettle(<EnvironmentPage active productId="trae_cn" />);
    mockRoute("get_environment_state", () => { throw new Error("environment_state_unavailable"); });
    mockRoute("list_environments", () => { throw new Error("environment_list_unavailable"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(notifyMock.error).not.toHaveBeenCalled(); expect(notifyMock.success).not.toHaveBeenCalled();
    expect(screen.queryByTestId("environment-load-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("env-master-card")).toHaveTextContent("账号甲");
    // 失败不终止轮询：恢复后下一拍即校准。
    mockRoute("get_environment_state", () => ({ ...state, running: false, current_account_name: "账号乙" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(screen.getByTestId("env-current-name")).toHaveTextContent("账号乙");
  });
});
