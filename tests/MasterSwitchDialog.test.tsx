import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { MasterSwitchDialog } from "../src/components/MasterSwitchDialog";
import type {
  MasterAccountSwitchDto,
  MasterSwitchPluginPreviewDto,
} from "../src/types/account_switch";
import { installFakeInvoke, mockRoute, resetRoutes } from "./helpers/fakeInvoke";

// P13-5：共享 fakeInvoke 路由器（迁移模式见 tests/helpers/fakeInvoke.ts 头注释）。
vi.mock("@tauri-apps/api/core", async () => {
  const fake = await import("./helpers/fakeInvoke");
  return { invoke: fake.mockCoreInvoke };
});
// 事件插件 mock：捕获 listen 回调，供阶段推进测试手动触发（模式同 CheckinPage.test）。
const { mockListen } = vi.hoisted(() => ({ mockListen: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mockListen }));

const mockInvoke = vi.mocked(invoke);

const target = { profile_id: "profile-b", display_name: "账号乙" };

/** 预检返回（默认 aborted：静默直过切号，不弹确认）。 */
function preview(overrides: Partial<MasterSwitchPluginPreviewDto> = {}): MasterSwitchPluginPreviewDto {
  return {
    source_count: 0,
    target_count: 0,
    install_names: [],
    remove_names: [],
    aborted: true,
    ...overrides,
  };
}

function receipt(): MasterAccountSwitchDto {
  return {
    profile_id: "profile-b",
    to_user_id: "4050081351",
    from_user_id: "4000000001",
    transferred_projects: 4,
    removed_mirror_rows: 1,
    switched_sessions: 7,
    backup_path: "C:\\bak",
    relay_ledger_written: true,
    current_profile_saved: true,
    plugin_sync: {
      source_count: 5,
      installed: 0,
      removed: 0,
      failed: 0,
      skipped: 0,
      aborted: false,
    },
    relaunch_outcome: "launched",
  };
}

function renderDialog(overrides: { onFinished?: () => Promise<void> } = {}) {
  const onFinished = overrides.onFinished ?? vi.fn(async () => undefined);
  const onClose = vi.fn();
  render(
    <MasterSwitchDialog
      target={target}
      onFinished={onFinished}
      onClose={onClose}
    />,
  );
  return { onFinished, onClose };
}

describe("MasterSwitchDialog（P5-2 切号弹层 + ADR-0026 插件静默同步）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListen.mockResolvedValue(() => undefined);
    // 等价于原 mockInvoke.mockImplementation(...)：清调用历史 + 重装路由分发。
    resetRoutes();
    installFakeInvoke();
    // 默认路由：预检 aborted（静默直过）→ 切换挂起（模拟进行中）。
    mockRoute("preview_master_switch_plugins", () => preview());
    mockRoute("switch_master_account", () => new Promise(() => undefined));
  });

  it("预检无差异时静默直过切号（force=false）并展示五步与目标账号", async () => {
    renderDialog();
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("preview_master_switch_plugins", { profileId: "profile-b" });
    });
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("switch_master_account", {
        profileId: "profile-b",
        force: false,
      });
    });
    expect(screen.getByTestId("master-switch-dialog")).toBeInTheDocument();
    expect(screen.getByTestId("master-switch-target")).toHaveTextContent("账号乙");
    // 五步文案齐全（Q1.1 顺序）
    expect(screen.getByText("关闭 TRAE 主库实例")).toBeInTheDocument();
    expect(screen.getByText("备份主库数据")).toBeInTheDocument();
    expect(screen.getByText("写入目标账号登录态")).toBeInTheDocument();
    expect(screen.getByText("转移对话记录到新账号")).toBeInTheDocument();
    expect(screen.getByText("重启 TRAE")).toBeInTheDocument();
  });

  it("纯新增差异不弹确认（ADR-0026 决策 3：零确认静默应用）", async () => {
    mockRoute("preview_master_switch_plugins", () =>
      preview({ aborted: false, install_names: ["飞书协作", "视频生成"] }));
    mockRoute("switch_master_account", () => receipt());
    renderDialog();
    // 无移除 → 不弹确认，直接切换。
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("switch_master_account", {
        profileId: "profile-b",
        force: false,
      });
    });
    expect(screen.queryByTestId("master-switch-plugin-diff")).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText(/已切换到 账号乙/)).toBeInTheDocument();
    });
  });

  it("切换已提交但后续启动、档案写回或账号页刷新失败时保留成功回执", async () => {
    mockRoute("preview_master_switch_plugins", () => preview());
    mockRoute("switch_master_account", () => ({
      ...receipt(),
      current_profile_saved: false,
      relaunch_outcome: "failed",
    }));
    const onFinished = vi.fn(async () => {
      throw new Error("account_page_refresh_failed");
    });
    renderDialog({ onFinished });

    expect(await screen.findByText(/已切换到 账号乙/)).toBeInTheDocument();
    const warning = await screen.findByRole("alert");
    expect(warning).toHaveTextContent("应用未能记住当前账号");
    expect(warning).toHaveTextContent("TRAE 未能自动启动");
    expect(warning).toHaveTextContent("账号页刷新失败");
    expect(screen.getByTestId("master-switch-dialog").querySelector('[data-stage="restarting"]'))
      .toHaveClass("switch-step--failed");
    expect(screen.queryByText(/切换未完成/)).not.toBeInTheDocument();
    expect(onFinished).toHaveBeenCalledTimes(1);
  });

  it("预检失败不阻断切号（fail-soft：直接发起切换）", async () => {
    mockRoute("preview_master_switch_plugins", () => {
      throw new Error("network");
    });
    renderDialog();
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("switch_master_account", {
        profileId: "profile-b",
        force: false,
      });
    });
  });

  it("进度事件推进步骤；回执到达展示完成态与随行统计", async () => {
    let resolveSwitch: (value: MasterAccountSwitchDto) => void = () => undefined;
    mockRoute("switch_master_account", () =>
      new Promise<MasterAccountSwitchDto>((resolve) => {
        resolveSwitch = resolve;
      }));
    const handlers = new Map<string, (event: { payload: unknown }) => void>();
    mockListen.mockImplementation(async (event: string, cb: (event: { payload: unknown }) => void) => {
      handlers.set(event, cb);
      return () => undefined;
    });
    const { onFinished } = renderDialog();

    // 预检直过后切换发起（phase 进入 running）再推进事件，避免事件早到被丢弃。
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("switch_master_account", {
        profileId: "profile-b",
        force: false,
      });
    });

    // backing_up 事件 → 第 2 步进行中
    handlers.get("master-switch-progress")?.({ payload: { profile_id: "profile-b", stage: "backing_up" } });
    await waitFor(() => {
      expect(screen.getByText("备份主库数据").closest(".switch-step")).toHaveClass("switch-step--run");
    });

    // 回执到达 → 完成态：勾选行 + 随行统计 + 完成按钮
    resolveSwitch(receipt());
    await waitFor(() => {
      expect(screen.getByText(/已切换到 账号乙/)).toBeInTheDocument();
    });
    expect(screen.getByText(/保留项目 4 个/)).toBeInTheDocument();
    expect(screen.getByText(/转移会话 7 个/)).toBeInTheDocument();
    expect(screen.getByTestId("master-switch-close")).toBeInTheDocument();
    expect(onFinished).toHaveBeenCalledTimes(1);
  });

  it("master_switch_busy 走「等待完成 / 强制切换」分支，强制后带 force=true 重发", async () => {
    // args 用 unknown 收窄（invoke 签名的 InvokeArgs 含 number[]，不能只声明对象形态）
    mockRoute("switch_master_account", (args) => {
      const force = (args as { force?: boolean } | undefined)?.force === true;
      if (!force) throw "master_switch_busy";
      return receipt();
    });
    renderDialog();

    // busy 分支提示
    expect(await screen.findByText("TRAE 正在生成回复")).toBeInTheDocument();
    expect(screen.getByTestId("master-switch-wait")).toBeInTheDocument();

    // 强制切换 → force=true 重发 → 完成态
    fireEvent.click(screen.getByTestId("master-switch-force"));
    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("switch_master_account", {
        profileId: "profile-b",
        force: true,
      });
    });
    await waitFor(() => {
      expect(screen.getByText(/已切换到 账号乙/)).toBeInTheDocument();
    });
  });

  it("已知错误码展示独立文案（如 switch_donor_login_missing）", async () => {
    mockRoute("switch_master_account", () => {
      throw "switch_donor_login_missing";
    });
    renderDialog();
    // 2026-11-27 文案同步：原「登录凭据不可用（在线验证与本地存档均未通过）」
    // 含已退役的 E1 存档表述，改为「已过期 + 自动续期」语义。
    expect(await screen.findByText(/目标账号的登录凭据已过期/)).toBeInTheDocument();
  });

  it("G18：主库登录数据异常时提供单次确认的强制重置通道", async () => {
    mockRoute("force_reset_master_current_account", () => true);
    mockRoute("switch_master_account", () => {
      throw "master_login_missing";
    });
    const { onClose } = renderDialog();

    expect(await screen.findByTestId("master-switch-force-reset")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("master-switch-force-reset"));
    expect(screen.getByTestId("master-switch-force-reset-confirm")).toHaveTextContent("不会修复 TRAE 登录数据");
    fireEvent.click(screen.getByTestId("master-switch-force-reset-confirm-action"));

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("force_reset_master_current_account", {
        profileId: "profile-b",
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it("P7-2：失败前收到回滚事件 → 失败文案附「已自动还原，可安全重试」", async () => {
    // 模拟后端时序：rolled-back 事件先到，invoke 拒绝后到。
    let rejectSwitch: (reason: unknown) => void = () => undefined;
    mockRoute("switch_master_account", () =>
      new Promise((_resolve, reject) => {
        rejectSwitch = reject;
      }));
    const handlers = new Map<string, (event: { payload: unknown }) => void>();
    mockListen.mockImplementation(async (event: string, cb: (event: { payload: unknown }) => void) => {
      handlers.set(event, cb);
      return () => undefined;
    });
    renderDialog();

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("switch_master_account", {
        profileId: "profile-b",
        force: false,
      });
    });
    // 事件先到（rolled_back=true），错误后到。
    handlers.get("master-switch-rolled-back")?.({
      payload: { profile_id: "profile-b", rolled_back: true },
    });
    rejectSwitch("master_switch_conflict");
    expect(await screen.findByText(/已自动还原到切换前的登录状态，可安全重试/)).toBeInTheDocument();
    expect(screen.getByText(/目标账号名下存在同名项目/)).toBeInTheDocument();
  });

  it("P7-3：handing_over 事件带细粒度进度 → 展示项目名与序号", async () => {
    const handlers = new Map<string, (event: { payload: unknown }) => void>();
    mockListen.mockImplementation(async (event: string, cb: (event: { payload: unknown }) => void) => {
      handlers.set(event, cb);
      return () => undefined;
    });
    renderDialog();

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith("switch_master_account", {
        profileId: "profile-b",
        force: false,
      });
    });
    handlers.get("master-switch-progress")?.({
      payload: {
        profile_id: "profile-b",
        stage: "handing_over",
        progress: { phase: "mapping", current: 1, total: 2, label: "官网改版" },
      },
    });
    await waitFor(() => {
      expect(screen.getByTestId("master-switch-handover-progress")).toHaveTextContent(
        "正在整理项目“官网改版”的会话（1/2）",
      );
    });
    // 进入下一阶段（restarting）→ 细目进度消失。
    handlers.get("master-switch-progress")?.({
      payload: { profile_id: "profile-b", stage: "restarting" },
    });
    await waitFor(() => {
      expect(screen.queryByTestId("master-switch-handover-progress")).not.toBeInTheDocument();
    });
  });

  it("target 为 null 不渲染", () => {
    const { container } = render(
      <MasterSwitchDialog target={null} onFinished={vi.fn()} onClose={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  describe("插件移除确认（ADR-0026：仅含移除时单次确认）", () => {
    function removalPreview(): MasterSwitchPluginPreviewDto {
      return preview({
        aborted: false,
        source_count: 3,
        target_count: 2,
        install_names: ["飞书协作", "视频生成"],
        remove_names: ["浏览器控制"],
      });
    }

    it("预检含移除弹确认：列明移除插件名与新装数量，确认后继续切换", async () => {
      mockRoute("preview_master_switch_plugins", () => removalPreview());
      mockRoute("switch_master_account", () => receipt());
      renderDialog();

      // 确认分支：移除清单 + 新装数量（纯新增零风险，只带数量）。
      expect(await screen.findByTestId("master-switch-plugin-diff")).toBeInTheDocument();
      expect(screen.getByText(/新装 2 个/)).toBeInTheDocument();
      expect(screen.getByText(/以下 1 个插件将从该账号卸载/)).toBeInTheDocument();
      expect(screen.getByText("− 浏览器控制")).toBeInTheDocument();
      // 安装明细不进确认清单（零确认策略）。
      expect(screen.queryByText("+ 飞书协作")).not.toBeInTheDocument();

      // 确认继续 → 发起切换（无插件选择参数，对账后端静默应用）。
      fireEvent.click(screen.getByTestId("master-switch-confirm-removal"));
      await waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith("switch_master_account", {
          profileId: "profile-b",
          force: false,
        });
      });
      await waitFor(() => {
        expect(screen.getByText(/已切换到 账号乙/)).toBeInTheDocument();
      });
    });

    it("取消切换：关闭弹层，不发起切换命令", async () => {
      mockRoute("preview_master_switch_plugins", () => removalPreview());
      const { onClose } = renderDialog();

      expect(await screen.findByTestId("master-switch-plugin-diff")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("master-switch-cancel"));
      // 二选一（保留目标账号插件）已取消：只剩「继续切换」与「取消切换」。
      expect(screen.queryByTestId("master-switch-keep-plugins")).not.toBeInTheDocument();
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "switch_master_account",
        expect.objectContaining({ profileId: "profile-b" }),
      );
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});
