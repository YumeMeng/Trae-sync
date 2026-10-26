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

/** 接单状态 → 状态文案（服务端枚举；未知状态诚实显示「状态未知」）。 */
const STATUS_LABELS: Record<string, string> = {
  not_accepted: "去完成",
  accepted: "进行中",
  in_progress: "进行中",
  completed: "可领取",
  claimed: "已领取",
};

/** 任务状态文案（锁定优先；未知状态不猜）。 */
export function growthTaskStatusLabel(task: {
  readonly accept_status: string;
  readonly locked: boolean;
}): string {
  if (task.locked) return "未解锁";
  return STATUS_LABELS[task.accept_status] ?? "状态未知";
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
  if (account.streak_days !== null) parts.push(`连签 ${account.streak_days} 天`);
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
