import type { WorkBuddyGrowthAccountDto } from "../../types/product";

/**
 * P2-1 成长中心视图模型（WB 签到页区块）：只做「后端 DTO → 展示行」纯映射。
 *
 * 与 features/checkin/config.ts 的登记表同哲学：页面不判断产品，只渲染
 * builder 给出的 `growth` 区块；本文件不读数据、不碰 DOM。
 */

/** 单条成长任务的展示行。 */
export interface GrowthTaskView {
  readonly taskCode: string;
  readonly title: string;
  /** 进度文案（如「1/3」）；null = 该任务无进度条。 */
  readonly progressLabel: string | null;
  /** 奖励文案（如「+100 积分 +2 能量」）；空串 = 无奖励。 */
  readonly rewardLabel: string;
  /** 状态文案（去完成/进行中/可领取/已领取/未解锁）。 */
  readonly statusLabel: string;
  /** 当前可领（服务端 claimable 口径，前端不推断）。 */
  readonly claimable: boolean;
}

/** 单账号成长中心展示行。 */
export interface GrowthAccountView {
  readonly profileId: string;
  readonly displayName: string;
  /** 可领积分合计（仅可领任务）。 */
  readonly claimableCredits: number;
  /** 概览行（连签/能量/等级，缺项不显示）。 */
  readonly summary: string;
  readonly tasks: readonly GrowthTaskView[];
  /** 读取失败原因（fail-soft：非空时该账号只显示原因，不显示任务）。 */
  readonly error: string | null;
}

/** 成长中心区块（null = 该产品无成长中心，页面不渲染此区块）。 */
export interface GrowthView {
  readonly accounts: readonly GrowthAccountView[];
  /** 全部账号可领积分合计（区块标题右侧摘要）。 */
  readonly totalClaimable: number;
}

/**
 * 任务状态文案。
 *
 * **2026-10-28 真机取证**：服务端 19 条任务里 18 条 accept_status 都是
 * `not_accepted`、1 条 `claimed`——`not_accepted` 是**默认态而非"待接单"**，
 * 直接映射成"去完成"会让 18 个任务全显示同一句。真正的完成度只在 progress：
 * progress 达标 → 可领取；已 claimed → 已领取；其余按进度显示"进行中/去完成"。
 */
export function growthTaskStatusLabel(task: {
  readonly accept_status: string;
  readonly locked: boolean;
  readonly progress_current?: number;
  readonly progress_target?: number;
}): string {
  if (task.locked) return "未解锁";
  if (task.accept_status === "claimed") return "已领取";
  const target = task.progress_target ?? 0;
  const current = task.progress_current ?? 0;
  if (target > 0 && current >= target) return "可领取";
  if (target > 0) return `进行中 ${Math.min(current, target)}/${target}`;
  return "去完成";
}

/** 奖励文案（积分/能量，均为 0 时给空串）。 */
function rewardLabel(credit: number, energy: number): string {
  const parts: string[] = [];
  if (credit > 0) parts.push(`+${credit} 积分`);
  if (energy > 0) parts.push(`+${energy} 能量`);
  return parts.join(" ");
}

/** 账号概览行：连签 / 能量 / 等级（缺项跳过，不显示「--」占位）。 */
function summaryOf(account: WorkBuddyGrowthAccountDto): string {
  const parts: string[] = [];
  // 成长域的 streak.days 是**成长任务**连续天数，与签到域的连签天数不同口径
  // （2026-10-28 真机：签到域 7 天 / 成长域 1 天）。文案必须点明，否则误导。
  if (account.streak_days !== null) parts.push(`成长连续 ${account.streak_days} 天`);
  if (account.energy !== null) parts.push(`能量 ${account.energy}`);
  if (account.level !== null) {
    parts.push(account.level_name ? `${account.level_name}（Lv.${account.level}）` : `Lv.${account.level}`);
  }
  return parts.join(" · ");
}

/** 单账号映射。 */
function accountView(account: WorkBuddyGrowthAccountDto): GrowthAccountView {
  return {
    profileId: account.profile_id,
    displayName: account.screen_name || "WorkBuddy 账号",
    claimableCredits: account.claimable_credits ?? 0,
    summary: summaryOf(account),
    tasks: account.tasks.map((task) => ({
      taskCode: task.task_code,
      title: task.title,
      progressLabel: task.progress_target > 0
        ? `${Math.min(task.progress_current, task.progress_target)}/${task.progress_target}`
        : null,
      rewardLabel: rewardLabel(task.reward_credit, task.reward_energy),
      statusLabel: growthTaskStatusLabel(task),
      claimable: task.claimable,
    })),
    error: account.error,
  };
}

/**
 * 快照行 → 区块视图（null = 无成长中心数据，页面不渲染区块）。
 * 全池读取失败（rows 为 null）也按「无区块」处理：页面已有读取失败态，
 * 不重复报错。
 */
export function workbuddyGrowthView(
  rows: readonly WorkBuddyGrowthAccountDto[] | null,
): GrowthView | null {
  if (rows === null || rows.length === 0) return null;
  const accounts = rows.map(accountView);
  return {
    accounts,
    totalClaimable: accounts.reduce((sum, account) => sum + account.claimableCredits, 0),
  };
}
