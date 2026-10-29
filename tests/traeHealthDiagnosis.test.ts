import { describe, expect, it, vi } from "vitest";
import { mockRoute, resetRoutes, installFakeInvoke } from "./helpers/fakeInvoke";
import { actionWiringFor } from "../src/features/accounts/actionCommands";

/**
 * 2026-10-29 诊断（用户报：TRAE 健康检测每次提示「有一个账号有问题」，
 * 但账号状态正常、按钮灰掉）。
 *
 * 用真实数据形状驱动 actionWiringFor 的 checkHealth，看真实判定结果：
 * - accounts.json 无 login_state 字段（真实）
 * - credits-cache.json 的 refresh_error_code 全为 null（真实）
 * - readTraeInstanceStates 在客户端未运行时可能返回 uninitialized（真实）
 */

vi.mock("@tauri-apps/api/core", async () => {
  const fake = await import("./helpers/fakeInvoke");
  return { invoke: fake.mockCoreInvoke };
});

const overview = Array.from({ length: 3 }, (_, i) => ({
  profile_id: `checkin-${i}`,
  screen_name: `账号${i}`,
  account_id: `${1000 + i}`,
  credits: 100,
  checked_in: true,
  usage_remaining_credits: 358.35,
  refresh_error_code: null,
  credential_legacy: false,
  access_token_expires_at_unix_seconds: null,
}));

describe("TRAE 健康检测：真实数据形状下的判定", () => {
  it("探测返回 stale（被拒）时报「需要重新登录」——这是预期行为", async () => {
    resetRoutes(); installFakeInvoke();
    mockRoute("get_trae_instance_states", () =>
      overview.map((row) => ({ profile_id: row.profile_id, login_state: "stale", archive_available: true })));
    mockRoute("refresh_checkin_credits", () =>
      overview.map((row) => ({ profile_id: row.profile_id, screen_name: row.screen_name,
        credits: 100, checked_in: true, usage_remaining_credits: 358.35, error_code: null })));
    const wiring2 = actionWiringFor("trae_cn", { overview, capability: null, loginStates: {}, observedProfileId: null, traePool: null });
    expect(wiring2).not.toBeNull();
    const results2 = await wiring2!.commands.checkHealth(overview.map((r) => r.profile_id));
    const issues2 = results2.filter((r) => !r.healthy || r.error_code !== null);
    // eslint-disable-next-line no-console
    console.log("[DIAG-stale] issues:", JSON.stringify(issues2));
  });

  it("账号正常但实例探测返回 uninitialized 时，不应报「凭据不可用」", async () => {
    resetRoutes(); installFakeInvoke();
    mockRoute("get_trae_instance_states", () =>
      overview.map((row) => ({ profile_id: row.profile_id, login_state: "uninitialized", archive_available: true })));
    mockRoute("refresh_checkin_credits", () =>
      overview.map((row) => ({ profile_id: row.profile_id, screen_name: row.screen_name,
        credits: 100, checked_in: true, usage_remaining_credits: 358.35, error_code: null })));

    const wiring = actionWiringFor("trae_cn", { overview, capability: null, loginStates: {}, observedProfileId: null, traePool: null });
    expect(wiring).not.toBeNull();
    const results = await wiring!.commands.checkHealth(overview.map((r) => r.profile_id));
    const issues = results.filter((r) => !r.healthy || r.error_code !== null);
    // eslint-disable-next-line no-console
    console.log("[DIAG] issues:", JSON.stringify(issues));
    expect(issues.length).toBe(0);
  });
});