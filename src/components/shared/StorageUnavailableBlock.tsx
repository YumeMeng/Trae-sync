import { DatabaseZap, Settings2 } from "lucide-react";
import { EmptyState } from "./EmptyState";
import {
  STORAGE_UNAVAILABLE_ACTION,
  STORAGE_UNAVAILABLE_MESSAGE,
  STORAGE_UNAVAILABLE_TITLE,
} from "../../utils/safeUiError";

/**
 * 「存储根未初始化」专用状态块（P1-4 / 审计 WB-AUDIT-A 附注 b）。
 *
 * 为什么需要它：生产目录库启动失败时后端 storage_root 为空（lib.rs 启动失败分支），
 * **全部** WorkBuddy 命令都会报 workbuddy_storage_unavailable。只弹一条 toast 或
 * 落一张通用「读取失败」卡，用户看不出这是全局性故障、也不知道下一步做什么。
 *
 * 文案与按钮都指向**真实**的修复路径（核实见 .scratch/cmdr/P1-4-report.md）：
 * 设置页没有「存储」分区、存储根迁移命令仍被 Gate L 禁用，所以这里给的是
 * 「关闭其它实例后重启 + 人工修复数据目录 + 设置页查看备份恢复步骤」，
 * 按钮只做「去设置页看备份与恢复步骤」，不假装能一键初始化。
 *
 * 与通用错误卡的区别：固定标题 + 固定指引 + 专用锚点（storage-unavailable-block），
 * 页面据此可断言「这不是通用错误卡」。
 */
export interface StorageUnavailableBlockProps {
  /** 页面上下文（如「账号信息」「环境状态」），拼在标题后说明影响面。 */
  readonly scope?: string;
  /** 跳转到设置页（看备份位置与恢复步骤）；缺省不渲染按钮（页面未接导航能力）。 */
  readonly onOpenSettings?: () => void;
}

export function StorageUnavailableBlock({ scope, onOpenSettings }: StorageUnavailableBlockProps) {
  const title = scope === undefined ? STORAGE_UNAVAILABLE_TITLE : `${STORAGE_UNAVAILABLE_TITLE}：${scope}暂不可用`;
  return (
    <EmptyState
      panel
      role="alert"
      icon={<DatabaseZap size={26} strokeWidth={1.6} />}
      className="storage-unavailable"
      testId="storage-unavailable-block"
      title={title}
      description={(
        <>
          <span data-testid="storage-unavailable-message">{STORAGE_UNAVAILABLE_MESSAGE}</span>
          <span className="storage-unavailable__action" data-testid="storage-unavailable-guidance">
            {STORAGE_UNAVAILABLE_ACTION}
          </span>
        </>
      )}
      action={onOpenSettings === undefined ? undefined : (
        <button className="btn btn--primary" type="button" onClick={onOpenSettings}
          data-testid="storage-unavailable-open-settings">
          <Settings2 size={15} aria-hidden="true" />
          去设置页查看备份与恢复步骤
        </button>
      )}
    />
  );
}
