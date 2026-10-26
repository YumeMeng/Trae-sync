import { ConfirmDialog } from "../../../components/shared/ConfirmDialog";
import type { DetailCredentialCommands } from "../detailCredentialCommands";

/**
 * 详情页单账号「刷新登录凭据」二次确认弹层（P4c-7c-1，P1-5 改为文案来自接缝）。
 *
 * 为什么必须确认：换发会写回该账号本机加密登录凭据（旧 AccountDetail L153-162 同一契约）。
 * 文案与 testid 逐字沿用旧实现，但**文案归产品接缝**（detailCredentialCommands）——
 * WB 的续期命令只作用于当前登录账号，弹层必须如实写明这条限制，不能照抄 TRAE 的句子。
 * 批量入口有自己的弹层（CredentialRefreshDialog，testId=account-refresh-credentials-confirm），
 * 两者不共用——e2e 与旧单测分别断言。本组件只承载弹层，执行体与忙碌位由页面注入。
 */
export interface DetailCredentialRefreshDialogProps {
  /** 本产品的弹层文案（标题 / 正文 / 按钮 / 锚点），来自 detailCredentialCommands。 */
  readonly copy: DetailCredentialCommands["dialog"];
  /** 本次换发的账号显示名（文案里的账号名）。 */
  readonly accountName: string;
  /** 换发进行中：两侧按钮禁用，防重复提交。 */
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

export function DetailCredentialRefreshDialog({
  copy, accountName, busy, onCancel, onConfirm,
}: DetailCredentialRefreshDialogProps) {
  return (
    <ConfirmDialog
      title={copy.title}
      lines={copy.lines(accountName)}
      confirmLabel={copy.confirmLabel}
      busyLabel={copy.busyLabel}
      busy={busy}
      onCancel={onCancel}
      onConfirm={onConfirm}
      testId={copy.testId}
    />
  );
}
