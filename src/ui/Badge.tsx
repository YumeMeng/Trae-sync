import type { ReactNode } from "react";

/**
 * 徽章原子（UI-DIRECTION §4/§8）：四色语义，文字 ≤6 字。
 * 绿（ok）= 确认正常 / 成功；琥珀（warn）= 需处理；红（danger）= 错误 / 失败；
 * 中性（neutral）= 未知 / 无信息量；靛蓝（accent）= 当前 / 强调。
 * FIX-19：用户明确要求账号页徽章恢复语义色（此前正常态一律中性 → 一片灰）。
 * 原则：能一眼看出好坏的才上色，不确定态仍保持中性。
 */
export type BadgeTone = "neutral" | "ok" | "warn" | "danger" | "accent";

export interface BadgeProps {
  children: ReactNode;
  tone?: BadgeTone;
  /** 悬浮说明（补充口径，不进主视野）。 */
  hint?: string;
  testId?: string;
}

/** 复用既有徽章样式族（components.css 的 status-badge 四色），不新增类名族。 */
const TONE_CLASS: Record<BadgeTone, string> = {
  neutral: "status-badge status-badge--neutral",
  ok: "status-badge status-badge--ok",
  warn: "status-badge status-badge--warning",
  danger: "status-badge status-badge--danger",
  accent: "status-badge status-badge--safe",
};

export function Badge({ children, tone = "neutral", hint, testId }: BadgeProps) {
  return (
    <span className={TONE_CLASS[tone]} title={hint} data-testid={testId}>
      {children}
    </span>
  );
}
