import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { EnvironmentPage } from "../src/features/environment/EnvironmentPage";
import { mockRoute, resetRoutes, installFakeInvoke } from "./helpers/fakeInvoke";

/**
 * 2026-10-29 用户反馈复现：点击「修复登录健康」后，即使命令完成，按钮仍锁定。
 *
 * 既有测试只验证「点击 → 命令发出」（environmentPage.test.tsx:121-122），
 * **没验证完成后按钮恢复可用**——这是盲区。本用例补上。
 */

vi.mock("@tauri-apps/api/core", async () => {
  const fake = await import("./helpers/fakeInvoke");
  return { invoke: fake.mockCoreInvoke };
});

const state = { env_id: "master", current_profile_id: "profile-a", current_account_name: "账号甲",
  observed_profile_id: "profile-a", data_dir: "C:\\data\\master", running: true,
  login_state: "logged_in", created_at_unix_seconds: 1750000000 };
const master = { env_id: "master", name: "主库", is_master: true, current_profile_id: "profile-a",
  current_account_name: "账号甲", data_dir: "C:\\data\\master", running: true,
  login_state: "logged_in", created_at_unix_seconds: 1750000000, size_bytes: 1048576 };
const selfCheck = { level: "self_healable", can_repair: true, current_account_name: "账号甲",
  observed_account_name: "账号甲", checks: [
    { key: "read", status: "passed", summary: "登录数据可读取" },
    { key: "consistency", status: "attention", summary: "检测到实际登录账号与工具记录不一致" },
    { key: "switchability", status: "passed", summary: "主库已关闭，可进行切换" },
    { key: "deep", status: "passed", summary: "接力记录可读取" }] };
const staleReport = { status: "ready", current_account_name: "账号甲", orphan_project_count: 2,
  orphan_session_count: 0, accounts: [{ user_id: "u-a", account_name: "账号甲", registered: true,
    current: true, project_count: 1, session_count: 1, empty_project_count: 1 }] };

describe("修复按钮完成态（用户反馈）", () => {
  it("repair 命令 resolve 后按钮必须恢复可用，不能永久锁定", async () => {
    resetRoutes(); installFakeInvoke();
    mockRoute("get_environment_state", () => state);
    mockRoute("list_environments", () => [master]);
    mockRoute("get_master_checkup", () => staleReport);
    mockRoute("get_master_self_check", () => selfCheck);
    let resolveRepair: ((v: unknown) => void) | null = null;
    mockRoute("repair_master_current_account", () => new Promise((resolve) => { resolveRepair = resolve; }));

    render(<EnvironmentPage active productId="trae_cn" />);
    const button = await screen.findByTestId("env-self-check-repair");
    expect(button).toBeEnabled();

    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());

    (resolveRepair as ((v: unknown) => void) | null)?.(true);
    await waitFor(() => expect(button).toBeEnabled(), { timeout: 5000 });
  });

  it("repair 命令 reject 后按钮也必须恢复可用（失败不能锁死）", async () => {
    resetRoutes(); installFakeInvoke();
    mockRoute("get_environment_state", () => state);
    mockRoute("list_environments", () => [master]);
    mockRoute("get_master_checkup", () => staleReport);
    mockRoute("get_master_self_check", () => selfCheck);
    let rejectRepair: ((e: unknown) => void) | null = null;
    mockRoute("repair_master_current_account", () => new Promise((_, reject) => { rejectRepair = reject; }));

    render(<EnvironmentPage active productId="trae_cn" />);
    const button = await screen.findByTestId("env-self-check-repair");
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());

    (rejectRepair as ((e: unknown) => void) | null)?.(new Error("repair failed"));
    await waitFor(() => expect(button).toBeEnabled(), { timeout: 5000 });
  });
});