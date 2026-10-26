import { useCredentialRefresh, type CredentialRefreshResult, type CredentialRefreshTarget } from "./components/useCredentialRefresh";
import type { DetailCredentialCommands } from "./detailCredentialCommands";

/**
 * 详情页单账号「刷新登录凭据」接线（P1-5 从 AccountsPage 抽出）。
 *
 * 两产品共用同一个二次确认弹层与忙碌位，但**回执形态不同**：
 * - TRAE：逐账号命令（refresh_checkin_credentials 单账号调用）→ 逐账号 refreshed/error_code；
 * - WB：命令只作用于当前登录账号（P1-2）→ 单条三档回执（已更新 / 仍充裕未轮换 / 失败）。
 * 差异全部由注入的接缝给出，本文件零产品判断、零 platform 命令、零 invoke。
 *
 * 抽出动机：AccountsPage 的单函数行数预算已顶格（UI-CHARTER §3），单账号续期的
 * 目标解析 + 弹层文案 + 双形态回执不宜再挤进页面函数。
 */

/** 二次确认弹层文案（detailCredentialCommands 的 dialog 同形，此处只取类型）。 */
type DetailCredentialDialogCopy = DetailCredentialCommands["dialog"];

export interface DetailCredentialRefreshInput {
  /** 本产品登记；undefined = 无入口（不执行、不开弹层、不渲染弹层）。 */
  readonly seam: DetailCredentialCommands | undefined;
  /** 本产品数据面（确认时才取，保证用最新快照解析目标）。 */
  readonly readPayload: () => unknown;
  readonly rowId: string;
  /** 当前行展示名（弹层正文与回执文案里的账号名）。 */
  readonly displayName: string;
  /** 成功后重读本机缓存（旧 AccountDetail L201 后 refresh 同法）。 */
  readonly onRefreshed?: () => Promise<void>;
}

export interface DetailCredentialRefreshResult extends CredentialRefreshResult {
  /** 弹层文案；null = 本产品无入口（页面不渲染弹层）。 */
  readonly dialog: DetailCredentialDialogCopy | null;
  /** 本次要刷新的账号展示名（弹层正文用）。 */
  readonly accountName: string;
}

export function useDetailCredentialRefresh(input: DetailCredentialRefreshInput): DetailCredentialRefreshResult {
  const { seam } = input;
  // 目标解析：未选行 / 数据面还没读到（payload=null）时一律 null —— 不把 null 数据面
  // 交给产品的 targetOf（那会当成「本产品没有这个账号」，也读不到 payload 里的池）。
  const resolve = (): CredentialRefreshTarget | null =>
    seam === undefined || input.rowId === "" || input.readPayload() === null
      ? null : seam.targetOf(input.readPayload(), input.rowId, input.displayName);
  const refresh = useCredentialRefresh({
    refresh: seam?.refresh,
    single: seam?.single,
    successMessage: seam?.successMessage,
    onRefreshed: input.onRefreshed,
    targets: (): readonly CredentialRefreshTarget[] => {
      const target = resolve();
      return target === null ? [] : [target];
    },
  });
  return {
    ...refresh,
    dialog: seam?.dialog ?? null,
    // 弹层正文的账号名：接缝解析出的展示名优先（WB 走备注名），否则退回当前行展示名。
    accountName: resolve()?.displayName ?? input.displayName,
  };
}