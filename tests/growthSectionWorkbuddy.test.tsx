import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeInvoke, mockRoute, mockCoreInvoke, resetRoutes } from "./helpers/fakeInvoke";
import { workbuddyGrowthView } from "../src/features/checkin/workbuddyGrowth";

/**
 * P2-1 成长中心区块（WB 签到页）：
 * - 区块渲染（任务列表 + 进度 + 可领积分合计）；
 * - 领取按钮状态（可领 = 按钮；不可领 = 状态文案且无按钮）；
 * - 领取成功 / 已领过 / 未完成 / 失败 四类结果与失败提示。
 *
 * 断言口径对齐 features/checkin/workbuddyGrowth.ts 的视图映射与
 * components/GrowthSection.tsx 的渲染契约（测试钩子 growth-*）。
 */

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

import { CheckinPage } from "../src/features/checkin/CheckinPage";
import { notify } from "../src/platform/notify";
import { WORKBUDDY_PRODUCT_ID } from "../src/types/product";

/** 签到行（最小契约；成长区块断言不依赖其字段细节）。 */
const overviewRow = (profileId: string, screenName: string) => ({
  profile_id: profileId,
  screen_name: screenName,
  today_checked_in: false,
  streak_days: 6,
  daily_credit: 100,
  total_credits: 700,
  credits_balance: 420,
  credits_total: 840,
  balance_error: null,
  masked_phone: null,
  checkin_dates: [],
  error: null,
});

/** 成长任务（后端 DTO 形状；claimable 由后端给，前端不推断）。 */
const task = (
  taskCode: string,
  over: Partial<Record<string, unknown>> = {},
) => ({
  task_code: taskCode,
  title: `任务 ${taskCode}`,
  description: "",
  reward_credit: 100,
  reward_energy: 2,
  accept_status: "completed",
  progress_current: 1,
  progress_target: 1,
  locked: false,
  claimable: true,
  ...over,
});

const growthAccount = (
  profileId: string,
  screenName: string,
  over: Partial<Record<string, unknown>> = {},
) => ({
  profile_id: profileId,
  screen_name: screenName,
  tasks: [task("first_buddy")],
  streak_days: 9,
  next_tier: "14d",
  makeup_cards: 2,
  energy: 7,
  level: 3,
  level_name: "进阶探索者",
  claimable_credits: 100,
  degraded: [],
  error: null,
  ...over,
});

/** 签到页 + 成长中心所需路由（growth 缺省 = 一条可领任务）。 */
function installRoutes(options?: {
  growth?: readonly Record<string, unknown>[];
  growthError?: string;
  claim?: () => unknown;
}) {
  mockRoute("get_workbuddy_checkin_overview", () => [overviewRow("wb-uid-1", "甲账号")]);
  mockRoute("workbuddy_checkin_claim_profile", () => ({ credit: 10, streak_days: 7, verified: true }));
  mockRoute("workbuddy_checkin_claim_batch", () => []);
  mockRoute("list_workbuddy_checkin_accounts", () => [
    { profile_id: "wb-uid-1", screen_name: "甲账号", enabled: true },
  ]);
  mockRoute("get_workbuddy_auto_checkin_status", () => ({
    enabled: true,
    daily_time_hhmm: "09:30",
    ledger: null,
    accounts: [{ profile_id: "wb-uid-1", screen_name: "甲账号", enabled: true }],
  }));
  mockRoute("get_workbuddy_growth_overview", () => {
    if (options?.growthError) throw new Error(options.growthError);
    return options?.growth ?? [growthAccount("wb-uid-1", "甲账号")];
  });
  mockRoute("workbuddy_growth_claim_task", () =>
    options?.claim?.() ?? { profile_id: "wb-uid-1", task_code: "first_buddy", outcome: "claimed", credit: 100, energy: 2, detail: null });
}

function renderPage() {
  return render(
    <CheckinPage productId={WORKBUDDY_PRODUCT_ID} active={true} onNavigate={() => undefined} />,
  );
}

beforeEach(() => {
  resetRoutes();
  installFakeInvoke();
  window.localStorage.clear();
  vi.mocked(notify.success).mockClear();
  vi.mocked(notify.error).mockClear();
  vi.mocked(notify.info).mockClear();
});

afterEach(() => {
  window.localStorage.clear();
});

describe("签到页成长中心区块（P2-1）", () => {
  it("区块渲染：任务标题 + 进度 + 奖励 + 可领积分合计", async () => {
    installRoutes();
    renderPage();

    expect(await screen.findByTestId("growth-account-wb-uid-1")).toBeInTheDocument();
    expect(screen.getByTestId("growth-task-first_buddy")).toHaveTextContent("任务 first_buddy");
    expect(screen.getByTestId("growth-task-first_buddy")).toHaveTextContent("进度 1/1");
    expect(screen.getByTestId("growth-task-first_buddy")).toHaveTextContent("+100 积分 +2 能量");
    // 可领积分合计（区块标题右侧 + 账号行内）。
    expect(screen.getByTestId("growth-total-claimable")).toHaveTextContent("可领 100 积分");
    expect(screen.getByTestId("growth-credits-wb-uid-1")).toHaveTextContent("可领 100 积分");
    // 概览行：成长连续 / 能量 / 等级（缺项不显示占位）。
    // 2026-10-28 真机：成长域 streak.days 与签到域连签天数不同口径（7 vs 1），
    // 文案必须写「成长连续」，不能直接叫「连签」误导用户。
    expect(screen.getByTestId("growth-account-wb-uid-1")).toHaveTextContent(
      "成长连续 9 天 · 能量 7 · 进阶探索者（Lv.3）",
    );
  });

  it("领取按钮状态：可领任务给按钮，不可领任务只给状态文案", async () => {
    installRoutes({
      growth: [
        growthAccount("wb-uid-1", "甲账号", {
          tasks: [
            task("first_buddy"),
            task("chat_more", { accept_status: "in_progress", claimable: false, progress_current: 1, progress_target: 3 }),
            task("claimed_one", { accept_status: "claimed", claimable: false }),
            task("locked_one", { accept_status: "not_accepted", claimable: false, locked: true }),
          ],
          claimable_credits: 100,
        }),
      ],
    });
    renderPage();

    await screen.findByTestId("growth-claim-first_buddy");
    expect(screen.getByTestId("growth-task-chat_more")).toHaveTextContent("进行中");
    expect(screen.queryByTestId("growth-claim-chat_more")).not.toBeInTheDocument();
    expect(screen.getByTestId("growth-task-claimed_one")).toHaveTextContent("已领取");
    expect(screen.queryByTestId("growth-claim-claimed_one")).not.toBeInTheDocument();
    expect(screen.getByTestId("growth-task-locked_one")).toHaveTextContent("未解锁");
    expect(screen.queryByTestId("growth-claim-locked_one")).not.toBeInTheDocument();
  });

  it("领取成功：调用写命令（profileId + taskCode）并提示实发积分", async () => {
    installRoutes();
    renderPage();

    fireEvent.click(await screen.findByTestId("growth-claim-first_buddy"));
    await waitFor(() => {
      expect(mockCoreInvoke.mock.calls).toContainEqual([
        "workbuddy_growth_claim_task",
        { profileId: "wb-uid-1", taskCode: "first_buddy" },
      ]);
    });
    await waitFor(() => {
      expect(vi.mocked(notify.success)).toHaveBeenCalledWith("已领取成长奖励（+100 积分）。");
    });
  });

  it("幂等：已领过（already_claimed）提示「已领过」，不报成功也不加积分", async () => {
    installRoutes({
      claim: () => ({ profile_id: "wb-uid-1", task_code: "first_buddy", outcome: "already_claimed", credit: 0, energy: 0, detail: null }),
    });
    renderPage();

    fireEvent.click(await screen.findByTestId("growth-claim-first_buddy"));
    await waitFor(() => {
      expect(vi.mocked(notify.info)).toHaveBeenCalledWith("这个任务奖励已经领过了。");
    });
    expect(vi.mocked(notify.success)).not.toHaveBeenCalled();
  });

  it("未完成（not_claimable）：提示完成后才能领，不发第二次写请求", async () => {
    installRoutes({
      claim: () => ({ profile_id: "wb-uid-1", task_code: "first_buddy", outcome: "not_claimable", credit: 0, energy: 0, detail: null }),
    });
    renderPage();

    fireEvent.click(await screen.findByTestId("growth-claim-first_buddy"));
    await waitFor(() => {
      expect(vi.mocked(notify.info)).toHaveBeenCalledWith("这个任务还没完成，完成后才能领取。");
    });
    const writes = mockCoreInvoke.mock.calls.filter(([cmd]) => cmd === "workbuddy_growth_claim_task");
    expect(writes).toHaveLength(1);
  });

  it("失败提示：写命令报错时区块内出现可读原因 + 全局错误通知", async () => {
    installRoutes({ claim: () => { throw new Error("workbuddy_growth_auth_mismatch"); } });
    renderPage();

    fireEvent.click(await screen.findByTestId("growth-claim-first_buddy"));
    const alert = await screen.findByTestId("growth-claim-error");
    // 稳定码不进界面：映射为人话（含重新登录指引）。
    expect(alert.textContent).toContain("重新登录");
    expect(alert.textContent).not.toContain("workbuddy_growth_auth_mismatch");
    await waitFor(() => expect(vi.mocked(notify.error)).toHaveBeenCalled());
  });

  it("读取失败（命令整体失败）：成长区块不渲染，签到页其余部分不受影响", async () => {
    installRoutes({ growthError: "workbuddy_growth_request_failed" });
    renderPage();

    await screen.findByTestId("checkin-run-all");
    expect(screen.queryByTestId("growth-account-wb-uid-1")).not.toBeInTheDocument();
    expect(screen.queryByText("成长中心")).not.toBeInTheDocument();
  });

  it("单账号读取失败：该账号显示可读原因，他账号任务照常", async () => {
    installRoutes({
      growth: [
        growthAccount("wb-uid-1", "甲账号", {
          tasks: [],
          claimable_credits: null,
          streak_days: null,
          energy: null,
          level: null,
          level_name: null,
          error: "workbuddy_growth_auth_mismatch",
        }),
      ],
    });
    renderPage();

    const account = await screen.findByTestId("growth-account-wb-uid-1");
    expect(account.textContent).toContain("重新登录");
    expect(account.textContent).not.toContain("workbuddy_growth_auth_mismatch");
    expect(screen.queryByTestId("growth-total-claimable")).not.toBeInTheDocument();
  });

  // 2026-10-28 真机取证：成长域 streak.days 与签到域连签天数不同口径。
  // 真机数据：签到域 streak_days=7、成长域 streak.days=1；文案若写「连签」
  // 会让用户以为是同一个数，必须写「成长连续」。
  it("成长连续天数文案不得混用「连签」", () => {
    const view = workbuddyGrowthView([{
      profile_id: "wb-uid-1", screen_name: "甲", streak_days: 1, next_tier: "", makeup_cards: 0,
      energy: 8, level: 1, level_name: "养虾尝试", claimable_credits: 0, degraded: [], error: null,
      tasks: [],
    } as never]);
    const summary = view?.accounts[0]?.summary ?? "";
    expect(summary).toContain("成长连续 1 天");
    expect(summary).not.toContain("连签");
  });
});
