// FIX-20（FIX-13 残留）：platform 读取器对未登记产品 fail-closed。
// 旧行为是 `?? DEFAULT_READER` —— 未登记产品照样去读 TRAE 数据面（视图层虽已
// fail-closed 不会上屏，但读取动作本身不诚实且白跑 IPC）。本文件钉死三件事：
//   ① 未登记产品调用读取器 → 零 IPC；
//   ② 未登记产品拿到空快照 / 明确错误（不借用任一产品的数据面）；
//   ③ 已登记产品的读取通道不受影响（回归护栏）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { loadOverview } from "../src/platform/overview";
import {
  cancelCheckin,
  loadCheckinSnapshot,
  runCheckin,
} from "../src/platform/checkin";
import { OverviewPage } from "../src/features/overview/OverviewPage";
import { CheckinPage } from "../src/features/checkin/CheckinPage";
import { installFakeInvoke, mockRoute, resetRoutes } from "./helpers/fakeInvoke";

// P13-5 共享 fakeInvoke 路由器（迁移模式见 tests/helpers/fakeInvoke.ts 头注释）。
vi.mock("@tauri-apps/api/core", async () => {
  const fake = await import("./helpers/fakeInvoke");
  return { invoke: fake.mockCoreInvoke };
});

// 签到页订阅六路后端事件：mock 掉 listen，避免事件插件自身产生 invoke 噪音，
// 让「零 IPC」断言只反映数据面读取。
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

const mockInvoke = vi.mocked(invoke);
/** 未登记产品协议值（后端将来新增、前端未适配的产品）。 */
const UNKNOWN = "future_product";

/** 已登记 TRAE 数据面的最小路由：能力未启用 + 环境 + 主库统计。 */
function setupTraeRoutes() {
  mockRoute("get_checkin_capability", () => ({
    enabled: false, transport: "disabled", real_http_enabled: false, message: "",
  }));
  mockRoute("get_environment_state", () => ({
    env_id: "master", current_profile_id: null, current_account_name: "主库账号",
    observed_profile_id: null, data_dir: "C:\\TRAE\\master", running: false,
    login_state: "logged_out", created_at_unix_seconds: 1,
  }));
  mockRoute("get_master_library_stats", () => ({
    status: "ready", current_user_id: null, project_count: 0, session_count: 0,
    message_count: 0, participating_account_count: 0, last_active_unix_seconds: null, size_bytes: 0,
  }));
  mockRoute("get_auto_checkin_settings", () => ({ enabled: false, daily_time_hhmm: "10:00", ledger: null }));
  mockRoute("run_checkin", () => ({ total: 0, completed: 0, failed: 0, cancelled: 0, results: [] }));
}

/** 一次 invoke 都没发生（fail-closed 的硬指标：不发起任何 TRAE 命令）。 */
function expectZeroIpc() {
  expect(mockInvoke).not.toHaveBeenCalled();
}

beforeEach(() => {
  resetRoutes();
  installFakeInvoke();
});

describe("FIX-20 platform 读取器：未登记产品零 IPC + 空结果/明确错误", () => {
  it("loadOverview：未登记产品返回空快照，零 IPC", async () => {
    const snapshot = await loadOverview(UNKNOWN);
    // 空快照不带任何数据面字段（不是「TRAE 快照恰好读失败」）。
    expect(snapshot).toEqual({ kind: "unsupported" });
    expectZeroIpc();
  });

  it("loadCheckinSnapshot：未登记产品返回空快照，零 IPC", async () => {
    const snapshot = await loadCheckinSnapshot(UNKNOWN);
    expect(snapshot).toEqual({ kind: "unsupported" });
    expectZeroIpc();
  });

  it("runCheckin：未登记产品明确拒绝（不借用 TRAE 签到通道），零 IPC", async () => {
    await expect(runCheckin(UNKNOWN, ["profile-1"])).rejects.toThrow(/checkin_unsupported_product/);
    expectZeroIpc();
  });

  it("cancelCheckin：未登记产品为空操作（resolve 而非抛错），零 IPC", async () => {
    await expect(cancelCheckin(UNKNOWN)).resolves.toBeUndefined();
    expectZeroIpc();
  });

  it("原型链键不算已登记（constructor / toString 不命中读取器）", async () => {
    for (const key of ["constructor", "toString", "__proto__"]) {
      expect(await loadOverview(key)).toEqual({ kind: "unsupported" });
      expect(await loadCheckinSnapshot(key)).toEqual({ kind: "unsupported" });
      await expect(runCheckin(key, ["profile-1"])).rejects.toThrow(/checkin_unsupported_product/);
      await expect(cancelCheckin(key)).resolves.toBeUndefined();
    }
    expectZeroIpc();
  });
});

describe("FIX-20 已登记产品：读取通道不受影响（回归护栏）", () => {
  it("loadOverview(trae_cn) 仍读 TRAE 三路数据面", async () => {
    setupTraeRoutes();
    const snapshot = await loadOverview("trae_cn");
    expect(snapshot.kind).toBe("trae");
    expect(mockInvoke).toHaveBeenCalledWith("get_checkin_capability");
    expect(mockInvoke).toHaveBeenCalledWith("get_environment_state");
    expect(mockInvoke).toHaveBeenCalledWith("get_master_library_stats");
  });

  it("loadCheckinSnapshot(trae_cn) 仍读能力与台账", async () => {
    setupTraeRoutes();
    const snapshot = await loadCheckinSnapshot("trae_cn");
    expect(snapshot.kind).toBe("trae");
    expect(mockInvoke).toHaveBeenCalledWith("get_checkin_capability");
    expect(mockInvoke).toHaveBeenCalledWith("get_auto_checkin_settings");
  });

  it("runCheckin(trae_cn) 仍走 run_checkin；cancelCheckin(trae_cn) 仍发 cancel_checkin", async () => {
    setupTraeRoutes();
    mockRoute("cancel_checkin", () => null);
    await runCheckin("trae_cn", ["profile-1"]);
    expect(mockInvoke).toHaveBeenCalledWith("run_checkin", { profileIds: ["profile-1"] });
    await cancelCheckin("trae_cn");
    expect(mockInvoke).toHaveBeenCalledWith("cancel_checkin");
  });
});

describe("FIX-20 页面：未登记产品只出占位，且零 IPC", () => {
  it("OverviewPage 未登记产品：占位卡上屏，不发起任何读取", async () => {
    render(
      <OverviewPage active productId={UNKNOWN} onNavigate={() => undefined} />,
    );
    expect(await screen.findByTestId("overview-unsupported-product")).toBeInTheDocument();
    // 不套用 TRAE 的指标/证据/主行动。
    expect(screen.queryByTestId("overview-stats-master")).not.toBeInTheDocument();
    expect(screen.queryByTestId("current-account-context")).not.toBeInTheDocument();
    expectZeroIpc();
  });

  it("CheckinPage 未登记产品：占位卡上屏（不卡在读取中），不发起任何读取", async () => {
    render(<CheckinPage active productId={UNKNOWN} onNavigate={() => undefined} />);
    expect(await screen.findByTestId("checkin-unsupported-product")).toBeInTheDocument();
    expect(screen.queryByText(/正在读取签到信息/)).not.toBeInTheDocument();
    expect(screen.queryByTestId("auto-checkin-status")).not.toBeInTheDocument();
    expectZeroIpc();
  });
});