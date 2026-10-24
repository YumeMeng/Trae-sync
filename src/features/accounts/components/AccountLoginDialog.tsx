import type { AccountLoginPhase } from "./useAccountLogin";

/**
 * 添加账号 / OAuth 登录弹层（P4c-6b-2c；FIX-1 恢复自动收尾）：承接 useAccountLogin 的返回，
 * 只渲染、不发命令。
 *
 * 形态对齐旧 AccountCenterTrae（L444-499 / L1094-1138）：选浏览器方式 → 打开浏览器 → 等待回调
 * 自动收尾。旧实现等待区只有「取消登录」一个动作，**没有**「我已完成登录」按钮（Spec B-1），
 * 故 begun 之后只给等待说明 + 取消入口；授权完成由 startLogin 内部自动 await complete 收尾。
 *
 * testid：account-cancel-login / login-browser-mode 逐字沿用旧实现；其余为本票新增
 * （旧实现无弹层，等待态挂在页头 status 区），清单见 P4c-6b-2c 报告。
 */
export interface AccountLoginDialogProps {
  /** 能力表 loginBrowser === "isolated-or-system"：两模式可选；false 即只走本机浏览器。 */
  readonly browserModes: boolean;
  readonly useSystemBrowser: boolean;
  readonly phase: AccountLoginPhase;
  /** begin 回执里的登录页地址；只用作「已发起」信号（null = 尚未发起，此时给「打开浏览器」）。
   *  FIX-1：旧实现既不展示地址也不提供复制（Spec B-1 指出的新增能力已删）。 */
  readonly loginUrl: string | null;
  /** 等待态文案（旧 L1122-1125 逐字，由页面按浏览器模式给）。 */
  readonly waitingHint: string;
  readonly onBrowserModeChange: (useSystemBrowser: boolean) => void;
  readonly onOpenBrowser: () => void;
  readonly onCancel: () => void;
}

export function AccountLoginDialog(props: AccountLoginDialogProps) {
  const { browserModes, useSystemBrowser, phase, loginUrl, waitingHint } = props;
  const begun = loginUrl !== null; // 已发起：等待态只留取消（旧实现等待区唯一动作）
  const beginning = phase === "beginning";

  return (
    <div
      className="switch-veil"
      role="presentation"
      // 点遮罩取消只在「未发起」时生效：等待期取消必须走显式「取消登录」按钮
      // （旧实现等待区唯一动作，误触遮罩不得中止正在进行的授权）。
      onClick={(event) => { if (event.target === event.currentTarget && !begun) props.onCancel(); }}
    >
      <div className="switch-dialog" role="dialog" aria-modal="true" aria-label="添加账号" data-testid="account-login-dialog">
        <div className="switch-dialog__title">添加账号</div>
        <div className="switch-dialog__body">
          <p className="account-center__meta" role="status">
            {begun ? waitingHint : "选择登录浏览器后打开授权页，登录成功后账号会自动保存到本机。"}
          </p>
          {begun ? null : browserModes ? (
            <select
              aria-label="登录浏览器方式"
              className="page-header__select"
              value={useSystemBrowser ? "system" : "isolated"}
              disabled={beginning}
              onChange={(event) => props.onBrowserModeChange(event.target.value === "system")}
              data-testid="login-browser-mode"
            >
              <option value="isolated">隔离浏览器</option>
              <option value="system">本机浏览器</option>
            </select>
          ) : null}
        </div>
        <div className="switch-dialog__actions">
          {/* 等待期只有「取消登录」（旧实现等待区唯一动作）；未发起时才给「打开浏览器」。
              旧实现没有「我已完成登录」按钮：授权完成由 startLogin 自动 await complete 收尾。 */}
          <button className="btn btn--quiet" type="button" onClick={props.onCancel} data-testid="account-cancel-login">取消登录</button>
          {begun ? null : (
            <button
              className="btn btn--primary"
              type="button"
              onClick={props.onOpenBrowser}
              disabled={beginning}
              data-testid="account-login-open-browser"
            >
              {beginning ? "正在打开浏览器…" : "打开浏览器"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
