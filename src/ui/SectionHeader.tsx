import type { ReactNode } from "react";

/**
 * 标题原子：页面标题（h1）与区块标题（h2）同构。
 * 页面标题需要被导航聚焦时传 focusAnchor（App 按 [data-page-title] 移焦）。
 *
 * DOM 契约（FIX-4）：className 落在标题元素**本身**；无右侧动作时不额外包 div，
 * 让标题保持为父容器的直接子级（旧实现的 section > h2 直系选择器依赖这一点）。
 */
export interface SectionHeaderProps {
  /** 标题文案（页面 ≤8 字 / 区块 ≤10 字）。 */
  title: string;
  level?: 1 | 2;
  /** 焦点锚点（写入 data-page-title；同时使标题可编程聚焦）。 */
  focusAnchor?: string;
  /** 右侧动作（按钮/徽章）；缺省不出，也不产生包裹层。 */
  action?: ReactNode;
  /** 落在标题元素上的样式钩子（不是包裹层）。 */
  className?: string;
  testId?: string;
}

export function SectionHeader({
  title,
  level = 2,
  focusAnchor,
  action,
  className,
  testId,
}: SectionHeaderProps) {
  const Heading = level === 1 ? "h1" : "h2";
  const heading = (
    <Heading
      className={className}
      data-page-title={focusAnchor}
      data-testid={action === undefined ? testId : undefined}
      tabIndex={focusAnchor === undefined ? undefined : -1}
    >
      {title}
    </Heading>
  );
  // 无右侧动作：直接返回标题元素（DOM 与旧实现一致，父级直系选择器照常命中）。
  if (action === undefined) return heading;
  // 需要并排动作时才加包裹层；testid 留在包裹层（锚点跟随标题组）。
  return (
    <div className="ui-section-header" data-testid={testId}>
      {heading}
      {action}
    </div>
  );
}
