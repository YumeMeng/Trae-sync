import { useCallback, useState } from "react";
import { UserRound, UserPlus } from "lucide-react";
import { EmptyState } from "../../components/shared/EmptyState";
import { ProductBadge } from "../../components/shared/ProductBadge";
import type { AccountSnapshot } from "../../platform/accountAdapter";
import type { AccountRowView, AccountsView } from "./config";
import { AccountsHeader } from "./components/AccountsHeader";
import { AccountsRows, type AccountsRowView } from "./components/AccountsRows";
import { AccountsListControls } from "./components/AccountsListControls";
import { DetailViewSlot } from "./components/DetailViewSlot";
import { CredentialRefreshDialog } from "./components/CredentialRefreshDialog";
import { DetailCredentialRefreshDialog } from "./components/DetailCredentialRefreshDialog";
import { useRetainedAccountsData } from "./components/useRetainedAccountsData";
import { useAccountBatchProgress } from "./components/useAccountBatchProgress";
import { AccountBatchProgressStatus } from "./components/AccountBatchProgressStatus";
import { useCredentialRefresh } from "./components/useCredentialRefresh";
import { useDetailCredentialRefresh } from "./useDetailCredentialRefresh";
import { useAccountsSnapshot } from "./components/useAccountsSnapshot";
import { useHeaderBatchActions } from "./components/useHeaderBatchActions";
import { usePoolHeaderActions } from "./components/usePoolHeaderActions";
import { useAccountsHeaderWiring } from "./components/useAccountsHeaderWiring";
import { useAccountLoginFlow } from "./components/useAccountLoginFlow";
import { useRowActions } from "./components/useRowActions";
import { useDetailActions } from "./components/useDetailActions";
import { useDetailFieldEdits } from "./components/useDetailFieldEdits";
import { useMobileDuplicateConfirm } from "./components/useMobileDuplicateConfirm";
import { useWbTransferRetry } from "./wbTransferRetry";
import { AccountsDialogs } from "./components/AccountsDialogs";
import { SkippedRecordsNotice } from "./SkippedRecordsNotice";
import { actionWiringFor } from "./actionCommands";
import { detailActionsFor } from "./detailActionCommands";
import { accountsViewFor, type AccountsSnapshot } from "./registry";
import { buildDetailView } from "./detailView";
import { detailSnapshotFor } from "./detailSnapshot";
import { PAGE_ADAPTERS, addActionIdOf, type PageFilterKey, type PageUi } from "./pageAdapters";
import { AccountsSkeleton } from "./AccountsSkeleton";

/**
 * 账号页装配（P4c-6b/6c/7c-1/6b-2e-1：读取 + 渲染 + 详情接线）。产品差异全部来自声明式配置：
 * 数据面 useAccountsSnapshot、列表 registry.accountsViewFor、接缝 pageAdapters + detailActionCommands、
 * 详情视图 detailView 的 builder。本文件零 productId 相等判断、零 invoke(。
 */

/** 详情行内补录的成功回执（旧 AccountCenterTrae L538 逐字）。 */
const MOBILE_SAVED_COPY = "手机号已保存，账号列表与详情页都会显示完整号码。";
/** 会话内过滤档：TRAE 给「全部 / 需处理」（G14），WB 给「全部 / 在册 / 已归档」（FIX-10）；页面只持值、不判断产品。 */
type PageFilter = PageFilterKey;
/** 排序档（U-2）：WB 无「签到状态」档，builder 已裁掉该选项。 */
type PageSort = "added" | "name" | "checkin";

export interface AccountsPageProps {
  /** 页面可见才读取（后台页保持挂载但不发 IPC）。 */
  readonly active: boolean;
  /** 当前产品协议值：只用于查声明式配置，页面内不做任何产品判断。 */
  readonly productId: string;
  /** 行点击进详情的外部观察者（可选）：页面自身已按 selectedRowId 切到详情视图。 */
  readonly onOpenDetail?: (rowId: string) => void;
  /** 页头其余动作（健康检测 / 额度 / 凭据 / 添加账号 / 登录）：本票只透出，不实现。 */
  readonly onHeaderAction?: (actionId: string) => void;
  /** 行内动作（切号 / 工具账号选择）：已接（P4c-6b-2d），动作 id 仍原样透出给观察者。 */
  readonly onRowAction?: (rowId: string, actionId: string) => void;
  /** 详情页动作（P4c-7c-1）：单账号凭据刷新之外的详情动作原样透出，缺省无反应。 */
  readonly onDetailAction?: (rowId: string, actionId: string) => void;
  /** 适配器面数据（旧 adapter 注入路径，仅测试传）：注入 TRAE 快照的 traePool / poolStatusLabel。 */
  readonly adapterPool?: AccountSnapshot;
  readonly onOpenSettings?: () => void; // P1-4：存储根未初始化状态块「去设置页」（缺省不渲染按钮）
}

export function AccountsPage(props: AccountsPageProps) {
  const { active, productId, onOpenDetail, onHeaderAction, onRowAction, onDetailAction, adapterPool, onOpenSettings } = props;
  const adapter = PAGE_ADAPTERS[productId];
  const { snapshot: data, loading, error, refreshLocal } = useAccountsSnapshot(productId, active);
  const { progress, reset: progressReset } = useAccountBatchProgress(adapter?.progressId ?? productId);
  const [filter, setFilter] = useState<PageFilter>("all");
  const [sort, setSort] = useState<PageSort>("added");
  const [pending, setPending] = useState<string | null>(null); // 非空即本地刷新在跑（页头转圈 + 禁用）
  const [selectedRowId, setSelectedRowId] = useState(""); // 详情选择：非空即渲染详情（返回列表 = 清空）
  const refreshLocalActionId = adapter?.refreshLocalActionId ?? "", localRefreshBusy = pending !== null;
  // 数据面保留位：刷新失败时继续渲染上次读到的数据（首次加载失败才落错误卡）。
  const { shown } = useRetainedAccountsData(data, adapter?.payloadKey ?? "", `${productId}|${active}`, error, localRefreshBusy);
  // 纯本地刷新：只重读本机缓存（零网络命令）；失败由保留位的通知路径处理，不清数据。
  const handleRefreshLocal = useCallback(() => {
    if (localRefreshBusy) return;
    setPending(refreshLocalActionId);
    void refreshLocal().finally(() => setPending(null));
  }, [localRefreshBusy, refreshLocal, refreshLocalActionId]);

  // 数据面：按载荷键取（表内键与载荷键一一对应）；缺快照/未登记产品即 null。
  const payload = shown === null || adapter === undefined ? null : (shown as unknown as Record<string, unknown>)[adapter.payloadKey];

  const wiring = actionWiringFor(productId, payload); // 页头批量动作（P4c-6b-2b）：命令按产品查表
  const batch = useHeaderBatchActions({ wiring, targets: () => wiring?.targets(selectedRowId) ?? [], onSettled: refreshLocal, resetProgress: progressReset });
  // 池级页头四动作（P4c-9b-1 / K-04）：WB 的续期 / 健康 / 捕获 / 登录；未登记产品即全部透出。
  const pool = usePoolHeaderActions({ wiring: adapter?.poolActions ?? null, onSettled: refreshLocal });

  // 批量刷新凭据（旧 L680-729 同契约）：入口只开二次确认弹层，目标确认时才解析；缺省即无入口。
  const credential = adapter?.credentialRefresh;
  const listCredential = useCredentialRefresh({
    refresh: credential?.refresh,
    targets: () => (credential === undefined || payload === null ? [] : credential.targets(payload)),
    onRefreshed: refreshLocal,
    // 旧 L692 / L726：开批与收尾各清本链进度（残进度不得冒充本批，也不得永久禁用页头按钮）。
    onStarted: () => progressReset("credential_refresh"), onFinished: () => progressReset("credential_refresh"),
  });
  // 换发进行中：二次确认执行中，或进度事件链在跑（两者同源，任一为真即禁用页头按钮）。
  const credentialConfirmBusy = listCredential.busy || progress.credential_refresh !== undefined;

  // 产品接缝只取一次：详情动作 / 字段编辑 / 登录补录共用同一份登记表（未登记产品即 undefined）。
  const seam = detailActionsFor(productId) ?? undefined;
  // G11 查重确认层：列表补录与详情行内共用同一份弹层与判定（旧 L798-812 两视图同渲染）。
  const duplicateConfirm = useMobileDuplicateConfirm();
  // 添加账号 / 登录 + G11 补录引导：接缝登记才挂弹层（缺号才弹，WB 未登记即永不出现）。
  const login = useAccountLoginFlow({ wiring: adapter?.login ?? null, onSettled: refreshLocal, backfill: seam?.mobileBackfill, duplicateConfirm });

  // 重试会话过户（WB-GAP-1）：dry_run 预览 → 单次确认 → 执行；未登记产品即全部透出。
  const transferRetry = useWbTransferRetry({ seam: adapter?.transferRetry, onSettled: refreshLocal });
  // 行内切号：接缝登记哪种形态就跑哪种；行目标按合成数据面解析（含适配器池面）。
  const rowActions = useRowActions({ wiring: adapter?.rowSwitch, onSettled: refreshLocal, onRowAction,
    readPayload: () => (composed === null || adapter === undefined ? null : (composed as unknown as Record<string, unknown>)[adapter.payloadKey]) });

  const now = Math.floor(Date.now() / 1000); // 快照合成：数据面 + 页面自持字段（时钟/过滤/排序/忙碌位）
  const ui: PageUi = {
    filter, sort, now, localRefresh: localRefreshBusy, progress, adapterPool,
    credentialBusy: credentialConfirmBusy, creditsBusy: batch.busy.credits, healthBusy: batch.busy.health,
    loginBusy: login.busy, switchBusy: rowActions.busy.switching, toolBusy: rowActions.busy.toolSelection,
    previewBusy: rowActions.busy.preview, poolBusy: pool.busy, transferBusy: transferRetry.busy.length > 0,
  };
  const composed: AccountsSnapshot | null = payload === null || adapter === undefined ? null : adapter.compose(payload, ui);

  // 详情数据面：选择非空才装配；目标不在本产品数据面内即 null（回列表）。
  const detailSnapshot = composed === null || selectedRowId === "" ? null
    : detailSnapshotFor({ productId, payload, rowId: selectedRowId, nowUnixSeconds: now, adapterPool });
  // 详情目标行：选择非空且数据面能查到才有目标；渲染分支与凭据接缝共用这一份。
  const detailRow: AccountRowView | undefined = composed === null || selectedRowId === ""
    ? undefined : accountsViewFor(composed).rows.find((item) => item.id === selectedRowId);
  // 详情单账号刷新凭据：动作 id / 目标解析 / 命令 / 弹层文案全来自接缝（页面不判断产品）。
  const detailCredential = useDetailCredentialRefresh({
    seam: adapter?.detailCredential, readPayload: () => payload, rowId: selectedRowId,
    displayName: detailRow?.displayName ?? "", onRefreshed: refreshLocal,
  });
  // 详情动作（P4c-6b-2e-1）：额度/签到/重登/重置设备/删除；未登记命令的动作原样透出（fail-closed）。
  const detailActions = useDetailActions({
    seam, rowId: selectedRowId, readPayload: () => payload,
    onSettled: refreshLocal, onClose: () => setSelectedRowId(""), onRelogin: () => login.open(),
    reloginBusy: login.busy,
  });
  // 行内编辑与开关字段（备注名 / 手机号 / 自动签到 / 归档）：命令来自接缝；手机号命中重复号先弹层确认。
  const fieldEdits = useDetailFieldEdits({ seam, rowId: selectedRowId, readPayload: () => payload, onSettled: refreshLocal,
    confirmDuplicate: (request) => duplicateConfirm.request({ ...request, onSettled: refreshLocal, successCopy: MOBILE_SAVED_COPY }) });
  const detailCredentialId = adapter?.detailCredential?.actionId; // 详情忙碌位：单账号换发 + 五类动作 + 字段保存各自表达
  const detailBusy = [...(detailCredential.busy && detailCredentialId !== undefined ? [detailCredentialId] : []), ...detailActions.busy, ...fieldEdits.busy];

  // 页头忙碌位与分发：四路各自独立表达；本页认领的动作就地执行，其余透出。
  const { busy: headerBusy, handle: handleHeaderAction } = useAccountsHeaderWiring({
    refreshLocalActionId, localRefreshBusy, onRefreshLocal: handleRefreshLocal,
    credentialActionId: credential?.actionId, credentialBusy: credentialConfirmBusy, requestCredential: listCredential.request,
    batch: { handle: batch.handle, busy: batch.busy, actionIds: wiring?.actionIds ?? {} },
    pool: { handle: pool.handle, busyActionIds: [...pool.busyActionIds, ...transferRetry.busy] }, // 池级四动作（K-04）+ 过户重试
    transferRetryHandle: transferRetry.handle, // WB-GAP-1：过户重试入口
    loginHandle: login.handle, onHeaderAction, // 添加账号 → 登录弹层（未登记产品不动）
  });

  const handleDetailAction = useCallback((actionId: string) => { // 详情动作分发：凭据刷新 + 五类动作
    if (actionId === "") return;
    if (actionId === detailCredentialId) { detailCredential.request(); return; }
    detailActions.handle(actionId);
    // 透出契约不丢：动作 id 仍回给外部观察者（与页头/行内动作同一口径）。
    onDetailAction?.(selectedRowId, actionId);
  }, [detailActions, detailCredential, detailCredentialId, onDetailAction, selectedRowId]);

  // 详情视图：装配成功才渲染（行被删 / 数据面换产品即回列表，不展示陈旧详情）。
  if (detailSnapshot !== null && adapter !== undefined && detailRow !== undefined) {
    // 弹层槽：凭据刷新确认 + 重置设备确认 + G11 补录 + 过户重试确认。
    return (
      <DetailViewSlot
        view={buildDetailView({ productId, row: detailRow, snapshot: detailSnapshot })}
        busy={detailBusy}
        onBack={() => setSelectedRowId("")}
        onAction={handleDetailAction}
        dangerConfirm={detailActions.dangerConfirm}
        fieldEdits={fieldEdits}
        devices={adapter.devices}
        profileId={selectedRowId}
        onSignedOut={() => void refreshLocal()}
        dialogs={(
          <AccountsDialogs login={login} duplicate={duplicateConfirm.dialogs}>
            {pool.dialogs}
            {/* 详情专属层：单账号凭据换发确认 + 重置设备确认（删除确认由危险区自持，不叠层）。 */}
            {detailCredential.open && detailCredential.dialog !== null && (
              <DetailCredentialRefreshDialog copy={detailCredential.dialog} accountName={detailCredential.accountName}
                busy={detailCredential.busy} onCancel={detailCredential.cancel}
                onConfirm={() => void detailCredential.confirm()} />
            )}
            {detailActions.dialogs}
            {transferRetry.dialogs}
          </AccountsDialogs>
        )}
      />
    );
  }

  // 视图模型：有快照即查表产出；未登记产品走 registry 的 fail-closed 空视图（不猜数据面）。
  const view: AccountsView | null = composed !== null
    ? accountsViewFor(composed)
    : adapter === undefined ? accountsViewFor({ productId } as unknown as AccountsSnapshot) : null;

  // 拿不到快照（首次加载中 / 已清态 / 首次读取失败）：只渲染外壳，读取失败给错误卡
  // （带重试），绝不用空账号冒充读取失败。P1-4：存储根未初始化改渲染专用状态块。
  if (view === null) return (
    <AccountsSkeleton productId={productId} error={error} onRetry={handleRefreshLocal} retrying={loading} onOpenSettings={onOpenSettings} />
  );

  const { filters } = view;
  // 遗留档位若不在本产品选项内即回退首档，select 不出现无效值（旧控件同口径）。
  const sortValue = filters === null || filters.sortOptions.some((option) => option.key === filters.sort)
    ? filters?.sort ?? "" : filters.sortOptions[0]?.key ?? "";
  // 行锚点与「使用中」锚点由产品接缝补（builder 视图模型无 testid 字段）；视觉仍只有 accent 徽章。
  const rows: readonly AccountsRowView[] = composed === null || adapter === undefined
    ? []
    : view.rows.map((row) => {
      const ids = adapter.testIds(row, composed);
      return { ...row, testId: ids.row, selectedTestId: row.current ? ids.selected : undefined };
    });
  // 控件行只在「有账号」时出现（旧骨架 showControls 同口径）：无行但有过滤档 = 过滤空态，
  // 仍要给用户切回「全部」的入口；其余无行即真没有账号，不给空控件行。
  const showControls = filters !== null && (rows.length > 0 || filters.active !== "all");

  return (
    <section className="account-center" role="region" aria-label={view.header.title}>
      <AccountsHeader
        view={view.header}
        productBadge={<ProductBadge productId={productId} />}
        busy={headerBusy}
        onAction={handleHeaderAction}
      />
      {/* 批量逐账号进度（P4c-9c 补回 K-05）：旧状态区同一位置与文案；忙碌位收尾即归零，无进度不渲染。 */}
      <AccountBatchProgressStatus progress={progress} busy={{ credits: batch.busy.credits, credentials: listCredential.busy, health: batch.busy.health }} />
      <section className="account-center__profiles" aria-labelledby="account-mine-heading">
        <div className="account-center__section-heading">
          <h3 id="account-mine-heading"><UserRound size={16} aria-hidden="true" />我的账号</h3>
          {showControls && filters !== null && (
            <AccountsListControls
              filters={filters}
              sortValue={sortValue}
              onFilterChange={(key) => setFilter(key as PageFilter)}
              onSortChange={(key) => setSort(key as PageSort)}
            />
          )}
          {/* 计数口径 = 账号总数（builder 的 totalCount），不是本页可见行数。 */}
          <span className="section-caption">{view.totalCount} 个</span>
        </div>

        {view.skippedRecords !== null && <SkippedRecordsNotice view={view.skippedRecords} />}
        {rows.length > 0 ? (
          <AccountsRows
            rows={rows}
            listTestId={adapter?.listTestId}
            busyActionId={rowActions.busyActionId}
            busyRowId={rowActions.busyRowId}
            onRowAction={rowActions.handle}
            onOpenDetail={(rowId) => {
              setSelectedRowId(rowId);
              onOpenDetail?.(rowId);
            }}
          />
        ) : (
          // 空态：文案与锚点来自 builder；actionLabel=null 即不给动作（过滤空态不冒充「添加账号」）。
          // FIX-13（M-7）：未登记产品换独立锚点——同一条渲染路径，但一眼能区分「暂不支持」与「没有账号」。
          <EmptyState
            className={view.empty.testId}
            testId={view.unsupportedProduct === true ? "account-center__unsupported" : view.empty.testId}
            description={view.empty.description}
            action={view.empty.actionLabel === null ? undefined : (
              <button className="btn btn--primary" type="button" onClick={() => handleHeaderAction(addActionIdOf(view))}>
                <UserPlus size={15} aria-hidden="true" />
                {view.empty.actionLabel}
              </button>
            )}
          />
        )}
      </section>
      {/* 弹层槽（登录 / G11 补录 + 查重 / 行内切号 / 池级捕获确认）：接缝登记才可能挂载，关闭即卸载。 */}
      <AccountsDialogs login={login} duplicate={duplicateConfirm.dialogs}>
        {rowActions.dialogs}
        {pool.dialogs}
        {transferRetry.dialogs}
      </AccountsDialogs>
      {/* 批量刷新凭据二次确认：仅入口存在且有目标时挂载（挂载即打开，关闭即卸载）。 */}
      {listCredential.open && credential !== undefined && (
        <CredentialRefreshDialog
          count={view.totalCount}
          busy={credentialConfirmBusy}
          onCancel={listCredential.cancel}
          onConfirm={() => void listCredential.confirm()}
        />
      )}
    </section>
  );
}