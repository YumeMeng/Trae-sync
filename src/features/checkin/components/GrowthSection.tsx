import { Sparkles } from "lucide-react";
import { safeUiErrorMessage } from "../../../utils/safeUiError";
import type { GrowthAccountView, GrowthTaskView, GrowthView } from "../workbuddyGrowth";
import { useGrowthClaim } from "./useGrowthClaim";

/**
 * P2-1 成长中心区块（WB 签到页）：任务列表 + 进度 + 可领积分 + 领取按钮。
 *
 * 产品差异全部来自 features/checkin 的视图模型（GrowthView 由 builder 给出，
 * 本组件不做任何产品判断）；数据一律经 platform/checkin 的写通道。
 * 领取是**单次确认入口**：按钮即确认，前端只发一次（幂等由后端兜底）。
 */
export interface GrowthSectionProps {
  /** 区块视图（null = 该产品无成长中心，整块不渲染）。 */
  readonly growth: GrowthView | null;
  /** 领取后重读签到快照（成长状态与积分一起刷新）。 */
  readonly onReload: () => void;
}

/** 单条任务行：标题 + 进度 + 奖励 + 状态/领取按钮。 */
function GrowthTaskRow({
  task,
  pending,
  onClaim,
}: {
  readonly task: GrowthTaskView;
  readonly pending: boolean;
  readonly onClaim: () => void;
}) {
  return (
    <li className="growth-task" data-testid={`growth-task-${task.taskCode}`}>
      <div className="growth-task__main">
        <span className="growth-task__title">{task.title}</span>
        {task.progressLabel !== null && (
          <span className="growth-task__progress">进度 {task.progressLabel}</span>
        )}
      </div>
      <div className="growth-task__aside">
        {task.rewardLabel !== "" && (
          <span className="growth-task__reward">{task.rewardLabel}</span>
        )}
        {task.claimable ? (
          <button
            className="btn btn--primary growth-task__action"
            type="button"
            disabled={pending}
            onClick={onClaim}
            data-testid={`growth-claim-${task.taskCode}`}
          >
            {pending ? "领取中…" : "领取"}
          </button>
        ) : (
          <span className="growth-task__state">{task.statusLabel}</span>
        )}
      </div>
    </li>
  );
}

/** 单账号区块：展示名 + 概览 + 任务行（或读取失败原因）。 */
function GrowthAccountBlock({
  account,
  pendingTask,
  onClaim,
}: {
  readonly account: GrowthAccountView;
  readonly pendingTask: string | null;
  readonly onClaim: (profileId: string, taskCode: string) => void;
}) {
  return (
    <div className="growth-account" data-testid={`growth-account-${account.profileId}`}>
      <div className="growth-account__head">
        <span className="growth-account__name">{account.displayName}</span>
        {account.summary !== "" && (
          <span className="growth-account__summary">{account.summary}</span>
        )}
        {account.claimableCredits > 0 && (
          <span className="growth-account__credits" data-testid={`growth-credits-${account.profileId}`}>
            可领 {account.claimableCredits} 积分
          </span>
        )}
      </div>
      {account.error !== null ? (
        <p className="growth-account__error" role="alert">
          {safeUiErrorMessage(account.error, "成长中心暂时不可读取，请稍后重试。")}
        </p>
      ) : account.tasks.length === 0 ? (
        <p className="growth-account__empty">暂时没有成长任务。</p>
      ) : (
        <ul className="growth-tasks">
          {account.tasks.map((task) => (
            <GrowthTaskRow
              key={task.taskCode}
              task={task}
              pending={pendingTask === `${account.profileId}:${task.taskCode}`}
              onClaim={() => onClaim(account.profileId, task.taskCode)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

export function GrowthSection({ growth, onReload }: GrowthSectionProps) {
  const { pendingTask, failure, claim } = useGrowthClaim(onReload);
  if (growth === null) return null;
  return (
    <section className="growth-section" aria-labelledby="growth-section-heading">
      <div className="account-center__section-heading">
        <h2 id="growth-section-heading">
          <Sparkles size={15} aria-hidden="true" /> 成长中心
        </h2>
        {growth.totalClaimable > 0 && (
          <span className="section-caption" data-testid="growth-total-claimable">
            可领 {growth.totalClaimable} 积分
          </span>
        )}
      </div>
      {failure !== null && (
        <p className="workbench__error" role="alert" data-testid="growth-claim-error">
          {failure}
        </p>
      )}
      {growth.accounts.map((account) => (
        <GrowthAccountBlock
          key={account.profileId}
          account={account}
          pendingTask={pendingTask}
          onClaim={claim}
        />
      ))}
    </section>
  );
}
