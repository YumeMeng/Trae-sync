import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeInvoke, mockRoute, resetRoutes } from "./helpers/fakeInvoke";

/**
 * P1-4：WB「存储根未初始化」错误要可操作（审计 WB-AUDIT-A 附注 b）。
 *
 * 后端在生产目录库启动失败时 storage_root 为空，**全部** WB 命令都会报
 * workbuddy_storage_unavailable。本测试锁定：账号页 / 环境页 / 库页遇到该错误时，
 * 渲染的是**专用状态块**（storage-unavailable-block，含固定指引 + 可选「去设置页」按钮），
 * 而不是通用错误卡（account-center__error / environment-load-error / history-error）。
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
import { EnvironmentPage } from "../src/features/environment/EnvironmentPage";
import { LibraryPage } from "../src/features/library/LibraryPage";

/** WB 稳定错误码（Rust 端 workbuddy_storage_unavailable）。 */
const STORAGE_ERR = "workbuddy_storage_unavailable";

beforeEach(() => {
  resetRoutes();
  installFakeInvoke();
});

describe("P1-4 存储根未初始化：三页渲染专用状态块（非通用错误卡）", () => {
  it("账号页（WB）：读登录会话失败 → 专用状态块 + 指引 + 去设置页按钮", async () => {
    mockRoute("get_workbuddy_session_health", () => Promise.reject(new Error(STORAGE_ERR)));
    mockRoute("list_workbuddy_accounts", () => []);
    mockRoute("get_workbuddy_checkin_overview", () => []);
    mockRoute("list_workbuddy_checkin_accounts", () => []);
    const onOpenSettings = vi.fn();
    render(<AccountsPage active productId="workbuddy" onOpenSettings={onOpenSettings} />);

    const block = await screen.findByTestId("storage-unavailable-block");
    expect(block.textContent).toContain("存储根未初始化");
    expect(screen.getByTestId("storage-unavailable-message").textContent).toContain("WorkBuddy 相关功能全部暂不可用");
    expect(screen.getByTestId("storage-unavailable-guidance").textContent).toContain("设置页的「备份」区");
    // 不是通用错误卡
    expect(screen.queryByTestId("account-center__error")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("storage-unavailable-open-settings"));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("环境页（WB）：读登录会话失败 → 专用状态块（去设置页）", async () => {
    mockRoute("get_workbuddy_session_health", () => Promise.reject(new Error(STORAGE_ERR)));
    mockRoute("check_workbuddy_login_health", () => Promise.reject(new Error(STORAGE_ERR)));
    mockRoute("get_workbuddy_probe_info", () => ({}));
    const onOpenSettings = vi.fn();
    render(<EnvironmentPage active productId="workbuddy" onOpenSettings={onOpenSettings} />);

    const block = await screen.findByTestId("storage-unavailable-block");
    expect(block.textContent).toContain("存储根未初始化");
    expect(block.textContent).toContain("环境");
    expect(screen.queryByTestId("environment-load-error")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("storage-unavailable-open-settings"));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("库页（WB）：读历史失败 → 专用状态块（去设置页）", async () => {
    mockRoute("get_workbuddy_library_stats", () => Promise.reject(new Error(STORAGE_ERR)));
    mockRoute("get_workbuddy_library_history", () => Promise.reject(new Error(STORAGE_ERR)));
    mockRoute("list_workbuddy_accounts", () => []);
    const onOpenSettings = vi.fn();
    render(<LibraryPage active productId="workbuddy" onOpenSettings={onOpenSettings} />);

    const block = await screen.findByTestId("storage-unavailable-block");
    expect(block.textContent).toContain("存储根未初始化");
    expect(screen.queryByTestId("history-error")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("storage-unavailable-open-settings"));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("去设置页按钮缺省不渲染（未接导航能力时状态块仍渲染）", async () => {
    mockRoute("get_workbuddy_session_health", () => Promise.reject(new Error(STORAGE_ERR)));
    mockRoute("list_workbuddy_accounts", () => []);
    mockRoute("get_workbuddy_checkin_overview", () => []);
    mockRoute("list_workbuddy_checkin_accounts", () => []);
    render(<AccountsPage active productId="workbuddy" />);

    const block = await screen.findByTestId("storage-unavailable-block");
    expect(block).toBeInTheDocument();
    expect(screen.queryByTestId("storage-unavailable-open-settings")).not.toBeInTheDocument();
  });
});
