import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeInvoke, mockRoute, mockCoreInvoke, resetRoutes } from "./helpers/fakeInvoke";

vi.mock("@tauri-apps/api/core", async () => {
  const fake = await import("./helpers/fakeInvoke");
  return { invoke: fake.mockCoreInvoke };
});

vi.mock("../src/platform/notify", () => ({
  notify: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    summary: vi.fn(),
  },
}));

import { OverviewPage } from "../src/features/overview/OverviewPage";
import type { AppPage } from "../src/components/NavigationRail";

/** P19-B3 库统计回执（serde 命名与 workbuddy_library.rs 同构）。 */
const libraryStats = {
  account_count: 3,
  session_count: 42,
  soft_deleted_session_count: 2,
  project_count: 7,
  projects_dir_bytes: 1024,
  last_active_unix_seconds: 1760000000,
};

function installOverviewRoutes(options?: { failStats?: boolean }) {
  mockRoute("list_workbuddy_checkin_accounts", () => [
    { profile_id: "wb-uid-1", screen_name: "甲账号", enabled: true },
    { profile_id: "wb-uid-2", screen_name: "乙账号", enabled: true },
  ]);
  mockRoute("get_workbuddy_checkin_overview", () => [
    {
      profile_id: "wb-uid-1", screen_name: "甲账号",
      today_checked_in: true, streak_days: 6, daily_credit: 100, total_credits: 700,
      credits_balance: 420, credits_total: 1000, masked_phone: "133****1304",
      checkin_dates: ["2026-10-20"], error: null,
    },
    {
      profile_id: "wb-uid-2", screen_name: "乙账号",
      today_checked_in: false, streak_days: 1, daily_credit: 100, total_credits: 500,
      credits_balance: 300, credits_total: 800, masked_phone: null,
      checkin_dates: [], error: null,
    },
  ]);
  mockRoute("get_workbuddy_library_stats", () =>
    options?.failStats ? Promise.reject(new Error("no_library")) : libraryStats);
}

beforeEach(() => {
  resetRoutes();
  installFakeInvoke();
  window.localStorage.clear();
});

afterEach(() => {
  window.localStorage.clear();
});

describe("总览页 WorkBuddy 数据面（P4a 合并页）", () => {
  it("渲染：签到与账号统计卡（账号/今日已签/余额+累计两行）+ 会话统计卡 + 主操作", async () => {
    installOverviewRoutes();
    const pages: AppPage[] = [];
    render(
      <OverviewPage
        active={true}
        productId="workbuddy"
        onNavigate={(page: AppPage) => pages.push(page)}
      />,
    );

    // 签到与账号卡：账号 2、今日已签 1/2；P19.2③ 拆两行——积分余额 720
    //（credits_balance 420+300）+ 本期签到累计 1200（total_credits 700+500）。
    const checkin = await screen.findByTestId("wb-overview-checkin");
    expect(checkin.textContent).toContain("签到与账号");
    expect(checkin.textContent).toContain("720");
    expect(checkin.textContent).toContain("积分余额");
    expect(checkin.textContent).toContain("1200");
    expect(checkin.textContent).toContain("本期签到累计");
    expect(screen.getByTestId("wb-overview-checkin-cta")).toHaveTextContent("去签到（余 1）");
    // 会话统计卡：库内会话/项目/账号 + 最近活跃。
    expect(screen.getByTestId("wb-overview-stats-library").textContent).toContain("42");
    expect(screen.getByTestId("wb-overview-stats-library").textContent).toContain("库内会话");
    // 主操作：查看对话库。
    fireEvent.click(screen.getByTestId("wb-overview-library-cta"));
    expect(pages).toContainEqual("master-library");
    // 管理账号入口在册。
    fireEvent.click(screen.getByTestId("wb-overview-accounts-cta"));
    expect(pages).toContainEqual("accounts");
  });

  it("降级：库统计读取失败 → 诚实提示行替代统计卡；签到数据失败 → 签到卡隐藏", async () => {
    installOverviewRoutes({ failStats: true });
    mockRoute("list_workbuddy_checkin_accounts", () => Promise.reject(new Error("down")));
    mockRoute("get_workbuddy_checkin_overview", () => Promise.reject(new Error("down")));
    render(<OverviewPage active={true} productId="workbuddy" onNavigate={() => undefined} />);

    await waitFor(() => {
      expect(screen.getByTestId("wb-overview-library-hint")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("wb-overview-checkin")).not.toBeInTheDocument();
    expect(screen.queryByTestId("wb-overview-stats-library")).not.toBeInTheDocument();
    // 主操作仍在（对话库入口是恒定导航动作）。
    expect(screen.getByTestId("wb-overview-library-cta")).toBeInTheDocument();
  });

  it("积分假 0 修复（P19.2）：全账号未获取 → 占位 + 点击刷新，禁止静默 0", async () => {
    installOverviewRoutes();
    mockRoute("get_workbuddy_checkin_overview", () => [
      errorRow("wb-uid-1", "甲账号"),
      errorRow("wb-uid-2", "乙账号"),
    ]);
    render(<OverviewPage active={true} productId="workbuddy" onNavigate={() => undefined} />);

    const unknown = await screen.findByTestId("wb-overview-credits-unknown");
    // P19.2⑤：占位注明失败账号计数（balance_error 汇总口径）。
    expect(unknown.textContent).toContain("余额查询失败");
    expect(unknown.textContent).toContain("2 个账号均未获取到余额");
    expect(unknown.textContent).not.toMatch(/积分余额\s*0/);
    // 点击刷新后重新拉取（覆盖回成功路由 → 恢复真实余额 420+300=720）。
    mockRoute("get_workbuddy_checkin_overview", () => [
      creditsRow("wb-uid-1", "甲账号", 700, 420),
      creditsRow("wb-uid-2", "乙账号", 500, 300),
    ]);
    fireEvent.click(screen.getByTestId("wb-overview-credits-refresh"));
    await waitFor(() => {
      expect(screen.queryByTestId("wb-overview-credits-unknown")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("wb-overview-checkin").textContent).toContain("720");
    expect(screen.getByTestId("wb-overview-checkin").textContent).toContain("1200");
  });

  it("积分假 0 修复（P19.2）：部分成功 → 仅合计 known 账号并注明 N/M 账号已获取", async () => {
    installOverviewRoutes();
    mockRoute("get_workbuddy_checkin_overview", () => [
      creditsRow("wb-uid-1", "甲账号", 700, 420),
      errorRow("wb-uid-2", "乙账号"),
    ]);
    render(<OverviewPage active={true} productId="workbuddy" onNavigate={() => undefined} />);

    await screen.findByTestId("wb-overview-checkin");
    // 余额/累计合计只含获取成功的账号；注明 N/M。
    expect(screen.getByTestId("wb-overview-checkin").textContent).toContain("420");
    expect(screen.getByTestId("wb-overview-checkin").textContent).toContain("700");
    expect(screen.getByTestId("wb-overview-checkin").textContent).toContain("1/2 账号已获取");
  });

  it("余额 fail-soft（P19.2③）：status ok 但余额查询失败 → 余额占位、累计照常，无错误弹窗", async () => {
    installOverviewRoutes();
    mockRoute("get_workbuddy_checkin_overview", () => [
      { ...creditsRow("wb-uid-1", "甲账号", 700, 420), credits_balance: null, credits_total: null },
      { ...creditsRow("wb-uid-2", "乙账号", 500, 300), credits_balance: null, credits_total: null },
    ]);
    render(<OverviewPage active={true} productId="workbuddy" onNavigate={() => undefined} />);

    await screen.findByTestId("wb-overview-checkin");
    // 余额全 null（error 仍空）→ 余额行占位化（合计无从谈起），不显示 0。
    expect(screen.getByTestId("wb-overview-credits-unknown")).toBeInTheDocument();
    // FIX-4：builder 给的 tone="warn" 必须透传到 Stat 根节点（否则异常指标退化为中性）。
    expect(screen.getByTestId("wb-overview-credits-unknown")).toHaveClass("overview-stat--warn");
    // 对照：正常余额卡不带 warn 类。
    expect(screen.getByTestId("wb-overview-checkin").querySelectorAll(".overview-stat--warn")).toHaveLength(1);
    // 本期签到累计照常展示（total_credits 不受余额查询失败影响）。
    expect(screen.getByTestId("wb-overview-checkin").textContent).toContain("1200");
    expect(screen.queryByTestId("wb-overview-accum-unknown")).not.toBeInTheDocument();
    // P19.2⑤：占位行注明失败账号计数（balance_error 汇总口径）。
    expect(screen.getByTestId("wb-overview-credits-unknown").textContent).toContain("2 个账号均未获取到余额");
  });
});

/** P19.2 积分占位测试构造器：全字段 null + error 码行。 */
function errorRow(profileId: string, screenName: string) {
  return {
    profile_id: profileId,
    screen_name: screenName,
    today_checked_in: null,
    streak_days: null,
    daily_credit: null,
    total_credits: null,
    credits_balance: null,
    credits_total: null,
    balance_error: null,
    masked_phone: null,
    checkin_dates: [] as string[],
    error: "workbuddy_checkin_runtime_error",
  };
}

/** P19.2 积分测试构造器：指定累计与余额的 ok 行。 */
function creditsRow(profileId: string, screenName: string, totalCredits: number, balance: number) {
  return {
    profile_id: profileId,
    screen_name: screenName,
    today_checked_in: true,
    streak_days: 6,
    daily_credit: 100,
    total_credits: totalCredits,
    credits_balance: balance,
    credits_total: balance * 2,
    balance_error: null,
    masked_phone: "138****5678",
    checkin_dates: ["2026-10-20"] as string[],
    error: null,
  };
}

// ===== P19-B6④ 设置页 WB 变体（备份诚实说明卡） =====

import { SettingsPanel } from "../src/components/SettingsPanel";

describe("SettingsPanel WB 变体（P19-B6 备份区诚实呈现 + P19.1 签到设置卡归位）", () => {
  it("WB 产品：每日自动签到真设置卡归位设置页，TRAE 备份管理面不渲染", async () => {
    mockRoute("get_workbuddy_auto_checkin_status", () => ({
      enabled: true,
      daily_time_hhmm: "09:30",
      ledger: null,
    }));
    mockRoute("list_workbuddy_checkin_accounts", () => [
      { profile_id: "wb-uid-1", screen_name: "甲账号", enabled: true },
      { profile_id: "wb-uid-2", screen_name: "乙账号", enabled: false },
    ]);
    mockRoute("list_workbuddy_backups", () => ({
      backup_dir: "C:" + String.fromCharCode(92) + "data",
      backups: [],
    }));
    render(<SettingsPanel active={true} productId="workbuddy" />);

    // P19.1 归位：真设置卡在册（总开关/触发时间/参与清单；testid 契约随卡迁移不变）。
    expect(await screen.findByTestId("workbuddy-auto-checkin-settings")).toBeInTheDocument();
    expect(screen.getByTestId("workbuddy-auto-checkin-enabled-toggle")).toBeInTheDocument();
    expect(screen.getByTestId("workbuddy-auto-checkin-time-input")).toBeInTheDocument();
    // 参与清单 = 后端有效参与语义（wb-uid-2 被显式关闭 → 未勾选）。
    expect((screen.getByTestId("workbuddy-auto-checkin-account-wb-uid-1") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId("workbuddy-auto-checkin-account-wb-uid-2") as HTMLInputElement).checked).toBe(false);
    // 旧「签到指引卡」退役（P19.1 以 Trae 真机排布为准：设置在设置页）。
    expect(screen.queryByText("WorkBuddy 的自动签到设置在「签到」页")).not.toBeInTheDocument();
    // B8 管理面（P19-B6 缺口闭环）：链/手动备份/删除入口在册。
    expect(await screen.findByTestId("workbuddy-backup-section")).toBeInTheDocument();
    expect(screen.getByTestId("workbuddy-backup-create")).toBeInTheDocument();
    // TRAE 备份管理面不渲染。
    expect(screen.queryByTestId("master-backup-section")).not.toBeInTheDocument();
  });

  it("全部参与入口（设置页）：一键把显式关闭的账号批量重新置为参与", async () => {
    mockRoute("get_workbuddy_auto_checkin_status", () => ({
      enabled: true,
      daily_time_hhmm: "09:30",
      ledger: null,
    }));
    mockRoute("list_workbuddy_checkin_accounts", () => [
      { profile_id: "wb-uid-1", screen_name: "甲账号", enabled: false },
      { profile_id: "wb-uid-2", screen_name: "乙账号", enabled: false },
    ]);
    render(<SettingsPanel active={true} productId="workbuddy" />);

    const button = await screen.findByTestId("workbuddy-auto-checkin-participate-all");
    expect(button).toHaveTextContent("全部参与（2）");
    fireEvent.click(button);
    await waitFor(() => {
      const calls = mockCoreInvoke.mock.calls.filter(([cmd]) => cmd === "set_workbuddy_account_auto_checkin");
      expect(calls).toHaveLength(2);
      expect(calls).toContainEqual(["set_workbuddy_account_auto_checkin", { profileId: "wb-uid-1", enabled: true }]);
      expect(calls).toContainEqual(["set_workbuddy_account_auto_checkin", { profileId: "wb-uid-2", enabled: true }]);
    });
  });

  it("TRAE 产品：备份管理面照常（现有行为不变）", async () => {
    render(<SettingsPanel active={true} productId="trae_cn" />);
    // WB 变体不生效：TRAE 备份分区在数据到达后渲染（此处只断言 WB 卡不存在）。
    expect(screen.queryByTestId("workbuddy-backup-note")).not.toBeInTheDocument();
  });
});
