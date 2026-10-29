import { describe, expect, it, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useEnvironmentDeepHealth } from "../src/features/environment/components/useEnvironmentDeepHealth";

/**
 * 2026-10-29 复现：深度检测完成后按钮仍锁定。
 *
 * 真实环境：WorkBuddy 客户端未运行 → probe_local_api_default 走 3 端口 × 2s 超时
 * ≈ 6.3 秒（已实测）。若这期间 / 之后 checking 位没复位，按钮就一直禁用。
 */

const receipt = { status: "active", live_status: "client_offline" } as never;

describe("深度检测忙碌位复位", () => {
  it("命令成功后 checking 必须复位为 false", async () => {
    const patchBusy = vi.fn();
    const { result } = renderHook(() => useEnvironmentDeepHealth({
      commands: { check: async () => receipt },
      patchBusy, onResult: vi.fn(), enabled: true,
    }));
    await act(async () => { await result.current.run(); });
    const calls = patchBusy.mock.calls.map((c) => c[0]);
    expect(calls[0]).toEqual({ checking: true });
    expect(calls[calls.length - 1]).toEqual({ checking: false });
  });

  it("命令失败时 checking 也必须复位（否则按钮永久锁死）", async () => {
    const patchBusy = vi.fn();
    const { result } = renderHook(() => useEnvironmentDeepHealth({
      commands: { check: async () => { throw new Error("boom"); } },
      patchBusy, onResult: vi.fn(), enabled: true,
    }));
    await act(async () => { await result.current.run(); });
    const calls = patchBusy.mock.calls.map((c) => c[0]);
    expect(calls[calls.length - 1]).toEqual({ checking: false });
  });

  it("连续点击只发一次命令（防连点）", async () => {
    const patchBusy = vi.fn();
    let calls = 0;
    const { result } = renderHook(() => useEnvironmentDeepHealth({
      commands: { check: async () => { calls += 1; await new Promise((r) => setTimeout(r, 30)); return receipt; } },
      patchBusy, onResult: vi.fn(), enabled: true,
    }));
    await act(async () => {
      const p1 = result.current.run();
      const p2 = result.current.run();
      await Promise.all([p1, p2]);
    });
    expect(calls).toBe(1);
  });
});