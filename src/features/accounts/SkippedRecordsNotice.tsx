import { AlertTriangle } from "lucide-react";
import type { AccountsSkippedRecordsView } from "./config";

/**
 * FIX-POOL-BAD：池容器里读不出来的记录提示（独立组件，避免页面文件超预算）。
 *
 * 坏记录**不是账号**：不进列表、不提供删除动作，只如实报告文件名与原因方向，
 * 让用户知道「池里还有 N 个记录读不出来」而不是以为账号莫名少了一个。
 */
export function SkippedRecordsNotice({ view }: { view: AccountsSkippedRecordsView }) {
  return (
    <div className="account-center__skipped" data-testid={view.testId}>
      <AlertTriangle size={15} aria-hidden="true" />
      <div>
        <strong>{view.title}</strong>
        <p>{view.description}</p>
        <p className="account-center__skipped-files">{view.fileNames.join("、")}</p>
      </div>
    </div>
  );
}
