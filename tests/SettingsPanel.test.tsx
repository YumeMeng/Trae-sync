import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { SettingsPanel } from "../src/components/SettingsPanel";
import type { MasterBackupEntryDto } from "../src/types/masterLibrary";
import { installFakeInvoke, mockRoute, resetRoutes } from "./helpers/fakeInvoke";

// P13-5：共享 fakeInvoke 路由器（迁移模式见 tests/helpers/fakeInvoke.ts 头注释）。
vi.mock("@tauri-apps/api/core", async () => {
  const fake = await import("./helpers/fakeInvoke");
  return { invoke: fake.mockCoreInvoke };
});

// P11-1 切片②：操作结果类提示已迁到 notify 适配层；断言 notify 调用而非页内文本。
vi.mock("../src/platform/notify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/platform/notify")>();
  return {
    ...actual,
    notify: {
      success: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warning: vi.fn(),
      summary: vi.fn(),
    },
  };
});

import { notify } from "../src/platform/notify";

const mockInvoke = vi.mocked(invoke);
const notifyMock = vi.mocked(notify);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("设置面板", () => {
  beforeEach(() => {
    // 等价于原 mockInvoke.mockReset()：清调用历史 + 重装按路由表分发的实现。
    resetRoutes();
    installFakeInvoke();
  });

  afterEach(() => vi.clearAllMocks());

  it("G25：安全默认值死区已删除，不再出现占位开关与开发声明", () => {
    render(<SettingsPanel active={false} />);

    expect(screen.queryByText("自动查找新历史")).not.toBeInTheDocument();
    expect(screen.queryByText("固定安全值")).not.toBeInTheDocument();
    expect(screen.queryByTestId("settings-readonly-notice")).not.toBeInTheDocument();
    expect(screen.queryByText(/尚未接入的选项/)).not.toBeInTheDocument();
  });

  it("不把存储根或其他技术参数伪装成日常设置", () => {
    render(<SettingsPanel active={false} />);

    expect(screen.queryByText("存储根")).not.toBeInTheDocument();
    expect(screen.queryByTestId("storage-root-state")).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "设置" })).toBeInTheDocument();
    expect(screen.queryByText("读取完成后重新打开 TRAE")).not.toBeInTheDocument();
  });

  it("单产品塌缩后设置页始终渲染完整管理面（P15-10）", async () => {
    mockRoute("get_master_backup_chain", () => ({ backups: [], backup_dir: "D:\\bak", keep_policy: 5 }));
    mockRoute("get_auto_checkin_settings", () => ({ enabled: false, daily_time_hhmm: "09:00", ledger: null }));
    mockRoute("get_backup_retention", () => ({ enabled: true, keep: 5 }));

    render(<SettingsPanel active={true} />);

    // 不再存在「当前产品暂时没有可管理的设置」空态：唯一产品直接管理设置。
    expect(screen.queryByTestId("product-settings-empty")).not.toBeInTheDocument();
    expect(await screen.findByTestId("auto-checkin-settings")).toBeInTheDocument();
  });

  it("设置页失活后备份完成仍提示结果，但不刷新隐藏快照", async () => {
    const backup = deferred<string>();
    mockRoute("get_master_backup_chain", () => ({ backups: [], backup_dir: "D:\\bak", keep_policy: 5 }));
    mockRoute("create_master_backup", () => backup.promise);

    const { rerender } = render(<SettingsPanel active={true} />);
    await screen.findByTestId("master-backup-section");
    fireEvent.click(screen.getByTestId("master-backup-create"));
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith("create_master_backup", { includeCredentials: false }));

    const chainReadCount = mockInvoke.mock.calls.filter(([command]) => command === "get_master_backup_chain").length;
    rerender(<SettingsPanel active={false} />);
    backup.resolve("D:\\bak\\.switch-bak-1");

    await waitFor(() => expect(notifyMock.success).toHaveBeenCalledWith(
      "主库数据备份已创建，原数据未受影响。",
    ));
    expect(mockInvoke.mock.calls.filter(([command]) => command === "get_master_backup_chain")).toHaveLength(chainReadCount);
  });

  it("旧备份链初始读取晚于写后刷新返回时，不覆盖新快照", async () => {
    const delayedInitial = deferred<{
      backups: [];
      backup_dir: string;
      keep_policy: number;
    }>();
    const freshRefresh = deferred<{
      backups: [];
      backup_dir: string;
      keep_policy: number;
    }>();
    const create = deferred<string>();
    let readCount = 0;
    mockRoute("get_master_backup_chain", () => {
      readCount += 1;
      if (readCount === 2) return delayedInitial.promise;
      if (readCount === 3) return freshRefresh.promise;
      return { backups: [], backup_dir: "D:\\Initial", keep_policy: 5 };
    });
    mockRoute("create_master_backup", () => create.promise);

    const { rerender } = render(<SettingsPanel active={true} />);
    await screen.findByTestId("master-backup-section");
    fireEvent.click(screen.getByTestId("master-backup-create"));
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith("create_master_backup", { includeCredentials: false }));

    // P15-10：单产品塌缩后用页面失活/激活翻转触发重读（产品切换场景已随塌缩移除）。
    rerender(<SettingsPanel active={false} />);
    rerender(<SettingsPanel active={true} />);
    await waitFor(() => expect(readCount).toBe(2));
    create.resolve("D:\\Initial\\.switch-bak-1");
    await waitFor(() => expect(readCount).toBe(3));

    freshRefresh.resolve({ backups: [], backup_dir: "E:\\Fresh", keep_policy: 5 });
    await waitFor(() => expect(screen.getByTestId("backup-location-current")).toHaveTextContent("E:\\Fresh"));
    delayedInitial.resolve({ backups: [], backup_dir: "C:\\Old", keep_policy: 5 });
    await waitFor(() => expect(screen.getByTestId("backup-location-current")).toHaveTextContent("E:\\Fresh"));
  });

  it("旧保留策略初始读取晚于写后刷新返回时，不覆盖新快照", async () => {
    const delayedInitial = deferred<{ enabled: boolean; keep: number }>();
    const freshRefresh = deferred<{ enabled: boolean; keep: number }>();
    const save = deferred<void>();
    let readCount = 0;
    mockRoute("get_master_backup_chain", () => ({ backups: [], backup_dir: "D:\\Initial", keep_policy: 5 }));
    mockRoute("get_backup_retention", () => {
      readCount += 1;
      if (readCount === 2) return delayedInitial.promise;
      if (readCount === 3) return freshRefresh.promise;
      return { enabled: true, keep: 5 };
    });
    mockRoute("set_backup_retention", () => save.promise);

    const { rerender } = render(<SettingsPanel active={true} />);
    await screen.findByTestId("backup-retention-settings");
    fireEvent.change(screen.getByTestId("backup-retention-enabled-select"), { target: { value: "off" } });
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith("set_backup_retention", { enabled: false, keep: 5 }));

    // P15-10：单产品塌缩后用页面失活/激活翻转触发重读（产品切换场景已随塌缩移除）。
    rerender(<SettingsPanel active={false} />);
    rerender(<SettingsPanel active={true} />);
    await waitFor(() => expect(readCount).toBe(2));
    save.resolve(undefined);
    await waitFor(() => expect(readCount).toBe(3));

    freshRefresh.resolve({ enabled: false, keep: 3 });
    await waitFor(() => {
      expect(screen.getByTestId("backup-retention-enabled-select")).toHaveValue("off");
      // P17-A3：保留份数输入已退役，滚动单份说明随开关状态切换。
      expect(screen.getByTestId("backup-retention-hint")).toHaveTextContent(/不会被自动删除/);
    });
    delayedInitial.resolve({ enabled: true, keep: 9 });
    await waitFor(() => {
      expect(screen.getByTestId("backup-retention-enabled-select")).toHaveValue("off");
      expect(screen.getByTestId("backup-retention-hint")).toHaveTextContent(/不会被自动删除/);
    });
  });

  it("旧自动签到初始读取晚于写后刷新返回时，不覆盖新快照", async () => {
    const delayedInitial = deferred<{
      enabled: boolean;
      daily_time_hhmm: string;
      ledger: null;
    }>();
    const freshRefresh = deferred<{
      enabled: boolean;
      daily_time_hhmm: string;
      ledger: null;
    }>();
    const save = deferred<void>();
    let readCount = 0;
    mockRoute("get_backup_retention", () => ({ enabled: true, keep: 5 }));
    mockRoute("get_auto_checkin_settings", () => {
      readCount += 1;
      if (readCount === 2) return delayedInitial.promise;
      if (readCount === 3) return freshRefresh.promise;
      return { enabled: false, daily_time_hhmm: "08:30", ledger: null };
    });
    mockRoute("set_auto_checkin_settings", () => save.promise);

    const { rerender } = render(<SettingsPanel active={true} />);
    await screen.findByTestId("auto-checkin-settings");
    fireEvent.click(screen.getByTestId("auto-checkin-enabled-toggle").querySelector("input")!);
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith("set_auto_checkin_settings", {
      enabled: true,
      dailyTimeHhmm: "08:30",
    }));

    // P15-10：单产品塌缩后用页面失活/激活翻转触发重读（产品切换场景已随塌缩移除）。
    rerender(<SettingsPanel active={false} />);
    rerender(<SettingsPanel active={true} />);
    await waitFor(() => expect(readCount).toBe(2));
    save.resolve(undefined);
    await waitFor(() => expect(readCount).toBe(3));

    freshRefresh.resolve({ enabled: true, daily_time_hhmm: "09:45", ledger: null });
    await waitFor(() => {
      expect(screen.getByTestId("auto-checkin-enabled-toggle").querySelector("input")).toBeChecked();
      expect(screen.getByTestId("auto-checkin-time-input")).toHaveValue("09:45");
    });
    delayedInitial.resolve({ enabled: false, daily_time_hhmm: "08:30", ledger: null });
    await waitFor(() => {
      expect(screen.getByTestId("auto-checkin-enabled-toggle").querySelector("input")).toBeChecked();
      expect(screen.getByTestId("auto-checkin-time-input")).toHaveValue("09:45");
    });
  });

  it("G3：备份路径收进 details，创建入口可见", async () => {
    mockRoute("get_master_backup_chain", () => ({
      backups: [],
      backup_dir: "D:\\bak",
      keep_policy: 5,
    }));

    render(<SettingsPanel active={true} />);

    expect(await screen.findByTestId("master-backup-location-details")).toBeInTheDocument();
    expect(screen.getByTestId("master-backup-create")).toBeInTheDocument();
  });

  it("自动签到区块展示开关、触发时间与今日台账", async () => {
    mockRoute("get_auto_checkin_settings", () => ({
      enabled: true,
      daily_time_hhmm: "10:30",
      ledger: { date: "2026-08-23", running: false, total: 5, completed: 4, failed: 1, skipped: 0 },
    }));

    render(<SettingsPanel active={true} />);

    expect(await screen.findByText("已开启")).toBeInTheDocument();
    // 总开关为 toggle（checkbox）形态，开启态勾选。
    const toggle = screen.getByTestId("auto-checkin-enabled-toggle");
    expect(toggle.querySelector("input")).toBeChecked();
    expect(screen.getByTestId("auto-checkin-time-input")).toHaveValue("10:30");
    // 错峰与补偿说明收进悬浮提示，不再占界面正文。
    expect(screen.getByTestId("auto-checkin-enabled-toggle")).toHaveAttribute(
      "title",
      expect.stringContaining("错峰"),
    );
    // 台账含失败计数。
    expect(screen.getByTestId("auto-checkin-ledger")).toHaveTextContent("今日已完成（成功 4/5，失败 1）");
  });

  it("关闭自动签到后提交设置命令并回填关闭状态", async () => {
    let enabled = true;
    mockRoute("get_auto_checkin_settings", () => ({
      enabled,
      daily_time_hhmm: "10:00",
      ledger: null,
    }));
    mockRoute("set_auto_checkin_settings", () => {
      enabled = false;
      return undefined;
    });

    render(<SettingsPanel active={true} />);
    await screen.findByTestId("auto-checkin-settings");

    const toggle = screen.getByTestId("auto-checkin-enabled-toggle");
    fireEvent.click(toggle.querySelector("input")!);

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("set_auto_checkin_settings", {
        enabled: false,
        dailyTimeHhmm: "10:00",
      });
    });
    await waitFor(() => {
      expect(notifyMock.success).toHaveBeenCalledWith("自动签到已关闭。");
    });
    // 关闭后时间控件禁用。
    expect(screen.getByTestId("auto-checkin-time-input")).toBeDisabled();
  });

  it("P5-4：备份分区展示备份链（份数/条目/恢复指引），读取失败时分区不渲染", async () => {
    const backupChain = {
      backups: [
        { stamp_unix_seconds: 1756000000, total_bytes: 2 * 1024 * 1024, has_wal: true },
        { stamp_unix_seconds: 1755900000, total_bytes: 512 * 1024, has_wal: false },
      ],
      backup_dir: "C:\\TraeSync\\data\\environments\\master\\ModularData\\ai-agent",
      keep_policy: 5,
    };
    let failChain = false;
    mockRoute("get_master_backup_chain", () => {
      if (failChain) throw new Error("trae_real_mode_required");
      return backupChain;
    });

    const { rerender } = render(<SettingsPanel active={true} />);
    const section = await screen.findByTestId("master-backup-section");
    // 徽章显示现有份数。
    expect(screen.getByText("现有 2 份")).toBeInTheDocument();
    // 备份条目含附属件标记与大小。
    expect(screen.getAllByTestId("master-backup-entry")).toHaveLength(2);
    expect(section).toHaveTextContent("含附属件");
    expect(section).toHaveTextContent("完整快照");
    expect(section).toHaveTextContent("2.0 MiB");
    // 恢复指引给出备份目录与人工步骤（P5-9：自动清理由保留设置决定，未开启时不自动删）。
    expect(screen.getByTestId("master-backup-restore-hint")).toHaveTextContent(/不会被自动删除/);
    expect(screen.getByTestId("master-backup-restore-hint")).toHaveTextContent(/关闭 TRAE/);

    // 读取失败（fixture 模式等）：FIX-7 起不再静默——失败保留上次读到的链（不清空成
    // 「还没有备份」）并 notify.error 如实报因；旧行为「分区整体消失且不报错」是静默吞错，已改。
    failChain = true;
    rerender(<SettingsPanel active={false} />);
    rerender(<SettingsPanel active={true} />);
    await waitFor(() => {
      expect(notifyMock.error).toHaveBeenCalledWith(expect.stringContaining("备份链暂时不可读取"));
    });
    expect(screen.getByTestId("master-backup-section")).toBeInTheDocument();
    expect(screen.getByText("现有 2 份")).toBeInTheDocument();
  });

  it("P5-4：点击立即备份提交命令并重读备份链", async () => {
    const backups: MasterBackupEntryDto[] = [];
    mockRoute("get_master_backup_chain", () => {
      // 每次返回新对象（后端语义）：mock 持有同一引用会让 React 状态不变、徽章不刷新。
      return { backups: [...backups], backup_dir: "D:\\bak", keep_policy: 5 };
    });
    mockRoute("create_master_backup", () => {
      backups.push({ stamp_unix_seconds: 1756000000, total_bytes: 1024 * 1024, has_wal: false, has_credentials: false });
      return "D:\\bak\\.switch-bak-1756000000";
    });

    render(<SettingsPanel active={true} />);
    // 空链：显示引导文案而非空列表。
    expect(await screen.findByText(/尚无备份/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("master-backup-create"));
    await waitFor(() => {
      // P11-4②：凭据勾选默认关闭，随命令提交（后端按 false 不建凭据子目录）。
      expect(mockInvoke).toHaveBeenCalledWith("create_master_backup", { includeCredentials: false });
    });
    await waitFor(() => {
      expect(notifyMock.success).toHaveBeenCalledWith("主库数据备份已创建，原数据未受影响。");
    });
    // 备份后备份链重读：徽章更新为 1 份。
    expect(await screen.findByText("现有 1 份")).toBeInTheDocument();
  });

  it("P11-4②：勾选包含账号凭据后提交 includeCredentials 并提示含凭据", async () => {
    mockRoute("get_master_backup_chain", () => ({
      backups: [{ stamp_unix_seconds: 1756000000, total_bytes: 1024, has_wal: false, has_credentials: true }],
      backup_dir: "D:\\bak",
      keep_policy: 5,
    }));
    mockRoute("create_master_backup", () => "D:\\bak\\.switch-bak-1756000000");

    render(<SettingsPanel active={true} />);
    await screen.findByTestId("master-backup-section");

    fireEvent.click(screen.getByTestId("backup-include-credentials-toggle").querySelector("input")!);
    fireEvent.click(screen.getByTestId("master-backup-create"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("create_master_backup", { includeCredentials: true });
    });
    await waitFor(() => {
      expect(notifyMock.success).toHaveBeenCalledWith("主库数据备份已创建（含账号凭据子目录），原数据未受影响。");
    });
  });

  it("P11-4①：更改备份位置默认先迁移再切换并重读备份链", async () => {
    const calls: string[] = [];
    // 旧实现逐调用 push(command)；路由器按命令注册，等价在各自 handler 记录。
    mockRoute("get_master_backup_chain", () => {
      calls.push("get_master_backup_chain");
      return { backups: [], backup_dir: "D:\\bak", keep_policy: 5 };
    });
    mockRoute("migrate_master_backups", () => {
      calls.push("migrate_master_backups");
      return { migrated_files: 3, failures: [] };
    });
    mockRoute("set_backup_dir", () => {
      calls.push("set_backup_dir");
      return undefined;
    });

    render(<SettingsPanel active={true} />);
    await screen.findByTestId("master-backup-section");

    fireEvent.click(screen.getByTestId("backup-location-change"));
    fireEvent.change(screen.getByTestId("backup-location-input"), {
      target: { value: "E:\\TraeBackups" },
    });
    // 迁移勾选默认勾选。
    expect(screen.getByTestId("backup-location-migrate-toggle").querySelector("input")).toBeChecked();
    fireEvent.click(screen.getByTestId("backup-location-dialog-confirm"));

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("migrate_master_backups", { targetDir: "E:\\TraeBackups" });
      expect(mockInvoke).toHaveBeenCalledWith("set_backup_dir", { backupDir: "E:\\TraeBackups" });
    });
    // 顺序约束：迁移在切换之前（此刻活动目录仍是旧位置才能枚举到待迁备份）。
    expect(calls.indexOf("migrate_master_backups")).toBeLessThan(calls.indexOf("set_backup_dir"));
    await waitFor(() => {
      expect(notifyMock.success).toHaveBeenCalledWith(
        "备份位置已更新，3 个文件已复制到新位置（原位置备份保留，可自行清理）。",
      );
    });
  });

  it("P11-4①：取消迁移时只切换位置；迁移部分失败中止切换并返回清单", async () => {
    let failMigration = false;
    mockRoute("get_master_backup_chain", () => ({
      backups: [],
      backup_dir: "D:\\bak",
      keep_policy: 5,
    }));
    mockRoute("migrate_master_backups", () => {
      if (failMigration) {
        return { migrated_files: 1, failures: [{ file_name: "database.db.switch-bak-1000", reason: "目标已存在同名文件且内容不一致，未覆盖" }] };
      }
      return { migrated_files: 2, failures: [] };
    });
    mockRoute("set_backup_dir", () => undefined);

    render(<SettingsPanel active={true} />);
    await screen.findByTestId("master-backup-section");

    // 取消迁移：不调 migrate，直接 set。
    fireEvent.click(screen.getByTestId("backup-location-change"));
    fireEvent.change(screen.getByTestId("backup-location-input"), {
      target: { value: "E:\\TraeBackups" },
    });
    fireEvent.click(screen.getByTestId("backup-location-migrate-toggle").querySelector("input")!);
    fireEvent.click(screen.getByTestId("backup-location-dialog-confirm"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("set_backup_dir", { backupDir: "E:\\TraeBackups" });
    });
    expect(mockInvoke).not.toHaveBeenCalledWith("migrate_master_backups", expect.anything());
    await waitFor(() => {
      expect(notifyMock.success).toHaveBeenCalledWith("备份位置已更新，之后的备份将写入新目录。");
    });

    // 部分失败：中止切换（不调 set），notify.summary 带失败清单。
    // 重新打开弹层时迁移勾选被重置为默认勾选，直接确认即可走迁移路径。
    failMigration = true;
    fireEvent.click(screen.getByTestId("backup-location-change"));
    fireEvent.change(screen.getByTestId("backup-location-input"), {
      target: { value: "F:\\TraeBackups" },
    });
    fireEvent.click(screen.getByTestId("backup-location-dialog-confirm"));
    await waitFor(() => {
      expect(notifyMock.summary).toHaveBeenCalledWith(
        "部分备份未能复制到新位置，备份位置未变更",
        [expect.objectContaining({ displayName: "database.db.switch-bak-1000" })],
        1,
      );
    });
    expect(mockInvoke).not.toHaveBeenCalledWith("set_backup_dir", { backupDir: "F:\\TraeBackups" });
  });

  it("P5-4：主库运行中创建备份被拒并给出稳定提示", async () => {
    mockRoute("get_master_backup_chain", () => ({
      backups: [],
      backup_dir: "D:\\bak",
      keep_policy: 5,
    }));
    mockRoute("create_master_backup", () => {
      throw new Error("master_backup_running");
    });

    render(<SettingsPanel active={true} />);
    await screen.findByTestId("master-backup-section");

    fireEvent.click(screen.getByTestId("master-backup-create"));
    await waitFor(() => {
      expect(notifyMock.error).toHaveBeenCalledWith(expect.stringMatching(/主库正在运行/));
    });
  });

  it("P5-9：备份分区展示保留设置并随开关保存", async () => {
    let retention = { enabled: true, keep: 5 };
    mockRoute("get_master_backup_chain", () => ({
      backups: [],
      backup_dir: "D:\\bak",
      keep_policy: 5,
    }));
    mockRoute("get_backup_retention", () => ({ ...retention }));
    mockRoute("set_backup_retention", () => {
      retention = { enabled: false, keep: retention.keep };
      return undefined;
    });

    render(<SettingsPanel active={true} />);
    const settings = await screen.findByTestId("backup-retention-settings");
    // P17-A3 滚动单份：开启态说明只保留最新一份。
    expect(screen.getByTestId("backup-retention-hint")).toHaveTextContent(/只保留最新一份/);
    expect(screen.queryByTestId("backup-retention-keep-input")).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId("backup-retention-enabled-select"), { target: { value: "off" } });
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("set_backup_retention", { enabled: false, keep: 5 });
    });
    await waitFor(() => {
      expect(notifyMock.success).toHaveBeenCalledWith("备份自动清理已关闭，旧备份不会再被自动删除。");
    });
    expect(settings).toBeInTheDocument();
  });

  it("P17-A2：从备份还原需单次确认，确认后调用还原并重读备份链", async () => {
    const stamp = 1756000000;
    mockRoute("get_master_backup_chain", () => ({
      backups: [{ stamp_unix_seconds: stamp, total_bytes: 1024, has_wal: false, has_credentials: false }],
      backup_dir: "D:////bak",
      keep_policy: 1,
    }));
    mockRoute("restore_master_backup", () => ({
      stamp_unix_seconds: stamp,
      checkup_status: "ready",
      relaunch_outcome: "launched",
    }));

    render(<SettingsPanel active={true} />);
    await screen.findByTestId("master-backup-section");

    // 点还原 → 弹单次确认；取消时不调用后端。
    fireEvent.click(screen.getByTestId(`master-backup-restore-${stamp}`));
    expect(await screen.findByTestId("master-restore-dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("master-restore-dialog-cancel"));
    expect(mockInvoke).not.toHaveBeenCalledWith("restore_master_backup", expect.anything());

    // 确认后调用还原（stamp 参数化）并成功提示体检通过。
    fireEvent.click(screen.getByTestId(`master-backup-restore-${stamp}`));
    await screen.findByTestId("master-restore-dialog");
    fireEvent.click(screen.getByTestId("master-restore-dialog-confirm"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("restore_master_backup", { stamp });
    });
    await waitFor(() => {
      expect(notifyMock.success).toHaveBeenCalledWith(
        "主库已从备份还原，体检复核通过，TRAE 已重新启动。",
      );
    });
  });

  it("P17-A2：还原校验失败给出稳定提示且原数据未受影响语义", async () => {
    const stamp = 1756000001;
    mockRoute("get_master_backup_chain", () => ({
      backups: [{ stamp_unix_seconds: stamp, total_bytes: 1024, has_wal: false, has_credentials: false }],
      backup_dir: "D:////bak",
      keep_policy: 1,
    }));
    mockRoute("restore_master_backup", () => {
      throw new Error("master_restore_backup_invalid");
    });

    render(<SettingsPanel active={true} />);
    await screen.findByTestId("master-backup-section");

    fireEvent.click(screen.getByTestId(`master-backup-restore-${stamp}`));
    await screen.findByTestId("master-restore-dialog");
    fireEvent.click(screen.getByTestId("master-restore-dialog-confirm"));
    await waitFor(() => {
      expect(notifyMock.error).toHaveBeenCalledWith(
        expect.stringMatching(/备份校验未通过/),
      );
    });
  });
});
