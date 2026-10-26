import type { ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import type { CheckinView } from "../config";

/**
 * 页头刷新按钮（P2-1 从 CheckinPage 抽出：页面主体超行数预算，该块只决定
 * 「有没有 / 可不可点」，不持有任何状态）。
 */
export function CheckinRefreshAction({
  view,
  refreshing,
  onRefresh,
}: {
  readonly view: CheckinView;
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
}): ReactNode {
  if (view.refresh === null || view.error !== null) return undefined;
  return (
    <div className="page-header__actions">
      <button
        className="btn"
        type="button"
        onClick={onRefresh}
        disabled={refreshing || !view.refresh.enabled}
        data-testid={view.refresh.testId}
        title={view.refresh.hint}
      >
        <RefreshCw size={15} className={refreshing ? "icon-spin" : undefined} aria-hidden="true" />
        {view.refresh.label}
      </button>
    </div>
  );
}
