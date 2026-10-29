import { describe, expect, it, vi } from "vitest";
import { mockRoute, resetRoutes, installFakeInvoke } from "./helpers/fakeInvoke";
import { actionWiringFor } from "../src/features/accounts/actionCommands";

/**
 * 2026-10-29 用户实测复现：16 个账号令牌全部有效（真实 Rust 探针 expired=0、
 * load_failed=0），但健康检测每次报「有一个账号有问题」，按钮灰掉。
 *
 * 根因：探测失败（429 限流 / 5xx / 网络抖动）被当成「账号有问题」。
 * 这类失败与凭据无关，重试即可，不应让账号显示异常。
 */

vi.mock("@tauri-apps/api/core", async () => {
  const fake = await import("./helpers/fakeInvoke");
  return { invoke: fake.mockCoreInvoke };
});

const NOW = Math.floor(Date.now() / 1000);
function entry(i: number) {
  return {
    profile_id: `p${i}`, screen_name: `账号${i}`, account_id: `acct-${i}`,
    created_at: null, last_verified_at: null, credits: 100, credits_cached_at: null,
    usage_remaining_credits: 358.35, usage_cached_at: null, checked_in: true,
    last_attempt_outcome: "ok", last_attempt_date: "2026-10-29",
    access_token_expires_at_unix_seconds: NOW + 86400,
    refresh_token_expires_at_unix_seconds: NOW + 86400,
    device_tail: "5678", device_id: "1234567890125678",
    refresh_error_code: null, credential_legacy: false,
  };
}

function mountCheckHealth(probeCodes: readonly (string | null)[]) {
  const overview = probeCodes.map((_, i) => entry(i));
  mockRoute("get_trae_instance_states", () =>
    overview.map((row) => ({ profile_id: row.profile_id, login_state: "logged_in", archive_available: true })));
  mockRoute("refresh_checkin_credits", () =>
    overview.map((row, i) => ({ profile_id: row.profile_id, screen_name: row.screen_name,
      credits: 100, checked_in: true, usage_remaining_credits: 358.35, error_code: probeCodes[i] })));
  const wiring = actionWiringFor("trae_cn", { overview, capability: null, loginStates: {}, observedProfileId: null, traePool: null });
  expect(wiring).not.toBeNull();
  return { wiring: wiring!, ids: overview.map((r) => r.profile_id) };
}

describe("TRAE 健康检测：暂时性探测失败不算账号有问题", () => {
  it("health_check_failed（429/5xx 归并码）不应报账号异常", async () => {
    resetRoutes(); installFakeInvoke();
    const { wiring, ids } = mountCheckHealth(["health_check_failed"]);
    const results = await wiring.commands.checkHealth(ids);
    expect(results.filter((r) => !r.healthy || r.error_code !== null)).toHaveLength(0);
  });

  it("network_error（网络抖动）不应报账号异常", async () => {
    resetRoutes(); installFakeInvoke();
    const { wiring, ids } = mountCheckHealth(["network_error"]);
    const results = await wiring.commands.checkHealth(ids);
    expect(results.filter((r) => !r.healthy || r.error_code !== null)).toHaveLength(0);
  });

  it("credential_invalid（401/403 真实失效）必须报异常", async () => {
    resetRoutes(); installFakeInvoke();
    const { wiring, ids } = mountCheckHealth(["credential_invalid"]);
    const results = await wiring.commands.checkHealth(ids);
    expect(results.filter((r) => !r.healthy)).toHaveLength(1);
  });

  it("auth_mismatch（身份不符）必须报异常", async () => {
    resetRoutes(); installFakeInvoke();
    const { wiring, ids } = mountCheckHealth(["auth_mismatch"]);
    const results = await wiring.commands.checkHealth(ids);
    expect(results.filter((r) => !r.healthy)).toHaveLength(1);
  });
});