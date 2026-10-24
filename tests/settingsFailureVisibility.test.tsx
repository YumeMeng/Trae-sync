import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeInvoke, mockRoute, resetRoutes } from "./helpers/fakeInvoke";

vi.mock("@tauri-apps/api/core", async () => {
  const fake = await import("./helpers/fakeInvoke");
  return { invoke: fake.mockCoreInvoke };
});

vi.mock("../src/platform/notify", () => ({
  notify: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), summary: vi.fn() },
}));

import { SettingsPage } from "../src/features/settings/SettingsPage";
import { notify } from "../src/platform/notify";

/**
 * FIX-7（Standards M-9）两例守的是**用户可见的诚实性**：
 * ① 设置读取失败不再 `.catch(() => undefined)` 静默——失败如实 notify.error，且已有数据不清空；
 * ② WB「全部参与」逐账号失败不再被吞掉后无条件报成功——失败非零用 warning 并如实报数。
 */
const traeChain = {
  backups: [
    { stamp_unix_seconds: 1760001200, total_bytes: 2 * 1024 * 1024, has_wal: true, has_credentials: false },
    { stamp_unix_seconds: 1759000000, total_bytes: 512 * 1024, has_wal: false, has_credentials: false },
  ],
  backup_dir: "C:\\data\\trae-backups",
  keep_policy: 5,
};

beforeEach(() => {
  resetRoutes();
  installFakeInvoke();
  vi.clearAllMocks();
});

describe("设置页读取失败不再静默（FIX-7 / M-9）", () => {
  it("TRAE 备份链读取失败：notify.error 如实报因，已有备份数据不被清空", async () => {
    let failChain = false;
    mockRoute("get_auto_checkin_settings", () => ({ enabled: false, daily_time_hhmm: "09:00", ledger: null }));
    mockRoute("get_backup_retention", () => ({ enabled: true, keep: 5 }));
    mockRoute("get_master_backup_chain", () => {
      if (failChain) throw new Error("boom");
      return traeChain;
    });

    const { rerender } = render(<SettingsPage active={true} productId="trae_cn" />);
    expect(await screen.findByTestId("master-backup-section")).toBeInTheDocument();
    expect(screen.getByText("现有 2 份")).toBeInTheDocument();

    // 再次读取失败：原因必须上屏（旧实现 .catch(() => undefined) 后完全静默）。
    failChain = true;
    rerender(<SettingsPage active={false} productId="trae_cn" />);
    rerender(<SettingsPage active={true} productId="trae_cn" />);
    await waitFor(() => expect(vi.mocked(notify.error)).toHaveBeenCalledWith(
      expect.stringContaining("备份链暂时不可读取"),
    ));
    // 失败不清空：上次读到的链仍在（不把失败伪装成「还没有备份」）。
    expect(screen.getByTestId("master-backup-section")).toBeInTheDocument();
    expect(screen.getByText("现有 2 份")).toBeInTheDocument();
  });

  it("WB 全部参与：部分账号写入失败不报成功，warning 如实报数", async () => {
    mockRoute("get_workbuddy_auto_checkin_status", () => ({ enabled: false, daily_time_hhmm: "09:30", ledger: null }));
    mockRoute("list_workbuddy_checkin_accounts", () => [
      { profile_id: "wb-1", screen_name: "甲账号", enabled: false },
      { profile_id: "wb-2", screen_name: "乙账号", enabled: false },
    ]);
    mockRoute("list_workbuddy_backups", () => ({ backup_dir: "C:\\wb-backups", backups: [] }));
    mockRoute("set_workbuddy_account_auto_checkin", (args: { profileId: string }) => (
      args.profileId === "wb-2" ? Promise.reject(new Error("boom")) : undefined));

    render(<SettingsPage active={true} productId="workbuddy" />);
    fireEvent.click(await screen.findByTestId("workbuddy-auto-checkin-participate-all"));

    // 失败非零：warning 如实报数（成功 1 / 失败 1 / 共 2），绝不报「全部置为参与」。
    await waitFor(() => expect(vi.mocked(notify.warning)).toHaveBeenCalledWith(
      expect.stringContaining("1 个账号已置为参与，1 个失败（共 2 个）"), expect.any(String),
    ));
    expect(vi.mocked(notify.success)).not.toHaveBeenCalledWith(expect.stringContaining("全部置为参与"));
  });
});
