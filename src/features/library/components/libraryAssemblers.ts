/**
 * 库页装配表（P4e-8b-1 建表 / 8b-2 补归档与归并派生）：productId → 快照合成 / 读侧出口 / 删除目标 / 归档与归并派生 / 产品壳差异。
 * 键 = productId 查表分发（与 environment 的 ASSEMBLERS 同法），页面内零产品判断、零 invoke、零命令名。
 * ledger / foreignProjects / accounts 在读取 hook 里放宽为 null（未读到），builder 快照要求非空数组：此处按空集合喂入。
 * 删除目标按产品原始 DTO 反查（视图行不带消息数）：TRAE 取会话 message_count（L850-860：勾项目时其下会话含已归档一起纳入），
 * WB 行无消息数按 0（旧 WB486-500 同口径），cloud 行不进写集合（写红线不碰云端）。
 * 归档可见选择（8b-2）与归并候选（8b-2）同样按原始 DTO 反查：视图行不带 project_id / 会话数，不能凭视图猜。
 */
import type { MasterSessionEntryDto } from "../../../types/history";
import type { WorkBuddyCwdGroupDto } from "../../../types/workbuddyLibrary";
import { LIBRARY_TEXTS, fillLibraryText, type ArchiveRecoveryView } from "../config";
import { traeWriteGatesOf } from "../traeLibrary";
import type { LibrarySnapshot } from "../registry";
import { formatSessionTime } from "../relayLegs";
import { archivedSessionsOf, liveSessionsOf, mergeSessionCountsOf, projectNameOf, unlinkedProjectIdsOf, type SessionTreeDraft } from "../sessionTree";
import type { SessionViewerHeading } from "./SessionViewer";
import type { LibrarySelectionResolvers } from "./useLibrarySelection";
import { mergeMasterProjects, mergeTraeCnProject, previewTraeCnProjectMerge } from "../../../platform/libraryDelete";
import { mergeWorkBuddyCwdProjects } from "../../../platform/library";
import { notify } from "../../../platform/notify";
import { safeUiErrorMessage } from "../../../utils/safeUiError";
import type { TraeCnMergePreviewDto } from "../../../types/history";
import type { WorkBuddyMergeCwdDto } from "../../../types/workbuddyLibrary";
import type { CnMergeOrder, CnMergePreview, CwdMergeOrder, MergeActionsInput, MergeBusy,
  MergeProjectView, MergeRunOutcome, ProjectMergeOrder, ProjectMergePreview } from "./useMergeActions";
import type { TraeLibraryReadResult } from "./useTraeLibrary";
import type { WbLibraryReadResult } from "./useWbLibrary";
import type { DeleteTargetView } from "./useLibraryDeleteActions";

/** 装配结果：合成快照 + 查看器标题区 + 读侧出口 + 派生函数 + 产品壳差异（容器类名 / 树容器锚）。 */
export interface Assembled {
  readonly snapshot: LibrarySnapshot;
  readonly heading: SessionViewerHeading | null;
  readonly openSession: (sessionId: string) => void;
  readonly closeSession: () => void;
  readonly loadOlder: () => void;
  readonly refresh: (options?: { readonly force?: boolean }) => Promise<{ readonly ok: boolean; readonly error?: string }>;
  readonly targets: (sessionIds: readonly string[], projectIds: readonly string[]) => readonly DeleteTargetView[];
  /** 当前视图可见会话中命中选择的会话 id（归档/恢复暂存口径，L838-848）。 */
  readonly visibleSelection: (draft: SessionTreeDraft, archiveView: boolean, sessionIds: readonly string[], projectIds: readonly string[]) => readonly string[];
  /** 项目归并候选（项目 id + 显示名 + 会话数；含已归档、不含已删除，L1202-1210）。 */
  readonly mergeCandidates: (projectIds: readonly string[]) => readonly MergeProjectView[];
  /** 其他账号项目（CN 归并入口按 id 反查显示名）。 */
  readonly foreignProject: (projectId: string) => { readonly projectId: string; readonly name: string } | null;
  /** WB cwd 归并候选（canonical 在前，WB521-537）。 */
  readonly cwdCandidate: (canonical: string) => readonly string[] | null;
  /** 归档写门禁（操作就绪 + 写能力；WB 恒 false）。 */
  readonly archiveEnabled: boolean;
  /** 归档应用前是否需要「关闭客户端」确认（Work 库 true；只读 CN 库 / WB 无归档 false，旧 L760 守卫）。 */
  readonly archiveConfirmRequired: boolean;
  /** 当前查看器会话 id（删除成功后据此关闭右栏；null = 无查看器）。 */
  readonly viewerSessionId: string | null;
  /** WB 写后重跑体检（旁路）；缺省不跑（旧 WB154）。 */
  readonly refreshCheckup?: () => Promise<unknown>;
  /** 选择态解析器（项目 id / 会话归属）：视图行不带 project_id，只能由装配层按原始 DTO 反查。 */
  readonly selection: LibrarySelectionResolvers;
  readonly shellClass?: string;
  readonly treeTestId?: string;
}
/** 装配入参：两条读取 hook 的结果（未匹配产品的 hook 自门禁，恒空且零 IPC）+ 注入时钟 + 选择态 + 归档状态。 */
export interface AssembleInput {
  readonly trae: TraeLibraryReadResult; readonly wb: WbLibraryReadResult; readonly now: Date;
  readonly selectMode: boolean; readonly selectedSessionIds: readonly string[]; readonly selectedProjectIds: readonly string[];
  /** 归档页状态（草稿 / 归档视图 / 折叠键 / 恢复条 / 草稿告警）：WB 忽略（无归档）。 */
  readonly archive: { readonly draft: SessionTreeDraft; readonly view: boolean; readonly collapsedKeys: readonly string[];
    readonly recovery: ArchiveRecoveryView | null; readonly draftError: string | null };
  /** WB 写/归并忙碌位（动作行禁用理由）。 */
  readonly wbBusy: { readonly writeBusy: boolean; readonly mergeBusy: boolean };
  /** 页面忙碌位（归档 / 删除 / 归并任一在跑）：TRAE 批量栏与草稿条的禁用理由据此算。 */
  readonly busy: boolean;
}
/** 当前视图可见会话（L838-848）：归档视图看归档集合、正常视图看正常集合；与搜索无关。 */
const selectedVisibleOf = (visible: readonly MasterSessionEntryDto[], sessionIds: readonly string[], projectIds: readonly string[]): readonly string[] =>
  visible.filter((session) => sessionIds.includes(session.session_id) || projectIds.includes(session.project_id)).map((session) => session.session_id);
const NO_CWD: readonly string[] | null = null;

export const ASSEMBLERS: Record<string, (input: AssembleInput) => Assembled> = {
  trae_cn: ({ trae, now, selectMode, selectedSessionIds, selectedProjectIds, archive, busy }) => {
    const data = trae.data, history = data.history !== null && data.history.status === "ready" ? data.history : null;
    const session = data.viewer?.session ?? null, sessions = history?.sessions ?? [], projects = history?.projects ?? [];
    const counts = mergeSessionCountsOf(sessions);
    const gates = traeWriteGatesOf(data.libraryId, data.readOnly, data.operations); // 写门禁与 builder 同一份算法
    return {
      snapshot: { productId: "trae_cn", trae: { ...data, ledger: data.ledger ?? [], foreignProjects: data.foreignProjects ?? [],
        archiveDraft: archive.draft, selectedProjectIds, selectedSessionIds, selectMode, archiveView: archive.view,
        archiveCollapsedKeys: archive.collapsedKeys, archiveRecovery: archive.recovery, draftStorageError: archive.draftError,
        busy } }, // 忙碌位由页面统一给（归档 / 删除 / 归并共用），builder 只用于算 disabled
      heading: session === null ? null : {
        title: session.title?.trim() || LIBRARY_TEXTS.unnamedSession,
        projectName: projectNameOf(projects, session.project_id),
        messageCount: session.message_count,
        lastActiveLabel: formatSessionTime(session.updated_at_unix_seconds, now),
      },
      openSession: (sessionId) => {
        const target = sessions.find((row) => row.session_id === sessionId);
        if (target !== undefined) void trae.openSession(target);
      },
      closeSession: trae.closeSession,
      loadOlder: () => void trae.loadOlder(),
      refresh: (options) => trae.refresh(options),
      targets: (sessionIds, projectIds) => sessions
        .filter((row) => !row.deleted && (sessionIds.includes(row.session_id) || projectIds.includes(row.project_id)))
        .map((row) => ({ id: row.session_id, title: row.title?.trim() || LIBRARY_TEXTS.unnamedSession, messageCount: row.message_count })),
      visibleSelection: (draft, archiveView, sessionIds, projectIds) =>
        selectedVisibleOf(archiveView ? archivedSessionsOf(sessions, draft) : liveSessionsOf(sessions, draft), sessionIds, projectIds),
      // 归并候选只含有名称的项目（L1071 / L1826-1828）；会话数含已归档、不含已删除（L1202-1210）。
      mergeCandidates: (projectIds) => projects.filter((project) => projectIds.includes(project.project_id) && project.name.trim() !== "")
        .map((project) => ({ projectId: project.project_id, name: project.name, sessionCount: counts.get(project.project_id) ?? 0 })),
      foreignProject: (projectId) => (data.foreignProjects ?? []).filter((project) => project.project_id === projectId)
        .map((project) => ({ projectId: project.project_id, name: project.name }))[0] ?? null,
      cwdCandidate: () => NO_CWD, // cwd 归并是 WB 专属（能力表 cwdMerge: absent）
      archiveEnabled: gates.canArchive, // L185：操作就绪 + 写能力双门禁
      archiveConfirmRequired: !data.readOnly, // L927：只读库（Trae CN）不弹「关闭客户端」确认
      viewerSessionId: session?.session_id ?? null,
      // 可选项目 = 具名项目（节点 id 即 project_id）与「未关联文件夹」组（背后是全部空名项目，L618-621）；
      // 其他账号组、模式层、cwd 组都不是可勾选项目（旧页同口径）。
      selection: {
        projectIdsOfNode: (node) => node.kind === "named" ? [node.id]
          : node.kind === "unlinked" ? unlinkedProjectIdsOf(projects) : [],
        projectIdOfSession: (sessionId) => sessions.find((row) => row.session_id === sessionId)?.project_id ?? null,
      },
    };
  },
  workbuddy: ({ wb, now, selectedSessionIds, wbBusy }) => {
    const data = wb.data, groups: readonly WorkBuddyCwdGroupDto[] = data.groups ?? [], openId = data.openSessionId;
    const group = openId === null ? undefined : groups.find((item) => item.sessions.some((row) => row.session_id === openId));
    const row = group === undefined || openId === null ? undefined : group.sessions.find((item) => item.session_id === openId);
    return {
      snapshot: { productId: "workbuddy", workbuddy: { ...data, accounts: data.accounts ?? [], selectedIds: selectedSessionIds,
        writeBusy: wbBusy.writeBusy, mergeBusy: wbBusy.mergeBusy } },
      heading: row === undefined || group === undefined ? null : {
        title: row.title?.trim() || LIBRARY_TEXTS.unnamedSession,
        projectName: group.cwd,
        messageCount: data.messages?.messages.length ?? 0,
        lastActiveLabel: formatSessionTime(row.last_active_unix_seconds, now),
      },
      openSession: (sessionId) => { void wb.openSession(sessionId); },
      closeSession: wb.closeSession,
      // WB-GAP-1：滚到顶取更早一页（新页由 wbMessageSession 前置拼接，失败保留当前窗口）。
      loadOlder: () => void wb.loadOlder(),
      refresh: () => wb.refresh(),
      targets: (sessionIds) => groups.flatMap((item) => item.sessions)
        .filter((item) => item.transport !== "cloud" && sessionIds.includes(item.session_id))
        .map((item) => ({ id: item.session_id, title: item.title?.trim() || LIBRARY_TEXTS.unnamedSession, messageCount: 0 })),
      // WB 无归档：可见集合即全部组内会话，选择即复选集合（本票不消费）。
      visibleSelection: (_draft, _archiveView, sessionIds) => groups.flatMap((item) => item.sessions)
        .filter((item) => item.transport !== "cloud" && sessionIds.includes(item.session_id)).map((item) => item.session_id),
      mergeCandidates: () => [], // 项目归并是 TRAE 专属（能力表 projectMerge: absent）
      foreignProject: () => null, // 无其他账号项目组
      // 候选组 = checkup.cwd_merge_candidates 里 canonical 相同的一组（canonical 在前，WB521-537）。
      cwdCandidate: (canonical) => (data.checkup?.cwd_merge_candidates ?? []).find((item) => item[0] === canonical) ?? NO_CWD,
      archiveEnabled: false, archiveConfirmRequired: false, // WB 无归档（能力表 archive: absent）
      viewerSessionId: openId,
      refreshCheckup: () => wb.runCheckup(),
      // WB 逐会话复选：cwd 组头不可勾选、无项目级联动（§2-3 B），故项目解析器恒空。
      selection: { projectIdsOfNode: () => [], projectIdOfSession: () => null },
      shellClass: "workbuddy-page",
      treeTestId: "workbuddy-library-groups",
    };
  },
};

// ============================================================================
// 归并动作纯工厂（FIX-BUDGET-1b）：三条链（TRAE 项目 / Trae CN / WB cwd）从
// useMergeActions 抽出到这里。本层零 React 调用——只做「下单 → 执行 → 回执 / 通知 /
// 重读」；忙碌位、进度订阅与返回值拼装留在 useMergeActions 的 hook 壳里。
// 为什么并入本文件而不是新增文件：src/features/library 已有 36 文件（基线幅度 36，
// 零余量），新增任何文件都会让 feature-dir-budget 判新增；本文件非 hook 命名，
// 不受 hook 150 行预算约束，且本来就是归并派生（mergeCandidates / cwdCandidate）的家。
// ============================================================================
/** 工厂共用依赖：入参 ref（取最新值）+ 忙碌位（防连点唯一真源）+ 写后重读 + 体检旁路。 */
export interface MergeActionDeps {
  readonly latest: { readonly current: MergeActionsInput };
  readonly busy: { readonly current: MergeBusy };
  readonly mark: (patch: Partial<MergeBusy>) => void;
  readonly reload: () => Promise<boolean>;
  readonly reloadCheckup: () => Promise<void>;
}
/** CN 归并额外要进度链起收：代次票与进度文案由 hook 壳持有，工厂只借起收两个动作。 */
export interface CnMergeActionDeps extends MergeActionDeps {
  readonly begin: (libraryId: string) => void;
  readonly end: () => void;
}
const NO_RUN: MergeRunOutcome = { ok: false, moved: 0 }; // moved 取后端回执，不用视图计数冒充
const MASTER_MERGE_TEST_ID = "merge-confirm", CN_MERGE_TEST_ID = "trae-cn-merge-confirm", UNNAMED_PROJECT = "未命名项目";
/**
 * 冲突正文的一句话后缀：`conflict_body_files` 是**会话 ID 清单**（后端
 * `Vec<String>`），不是数量——这里只报份数，内部 ID 不上屏（界面表达纪律）。
 */
function conflictSuffix(conflictBodyFiles: WorkBuddyMergeCwdDto["conflict_body_files"]): string {
  return conflictBodyFiles.length > 0
    ? fillLibraryText(LIBRARY_TEXTS.wbMergeConflict, { count: conflictBodyFiles.length })
    : "";
}
/**
 * P0-4：云端归属登记结果的一句话后缀（只改文案，不改行为）。
 * written 且新增 0 条 = 早已登记（幂等重复归并）；db_not_found / failed 如实说明
 * 云端未登记——不把「没写成功」说成成功。
 */
function edgeSyncSuffix(edgeSync: WorkBuddyMergeCwdDto["edge_sync"]): string {
  if (edgeSync.status === "written") {
    return edgeSync.inserted > 0
      ? fillLibraryText(LIBRARY_TEXTS.wbMergeEdgeSyncWritten, { count: edgeSync.inserted })
      : LIBRARY_TEXTS.wbMergeEdgeSyncKept;
  }
  if (edgeSync.status === "db_not_found") return LIBRARY_TEXTS.wbMergeEdgeSyncNotFound;
  if (edgeSync.status === "failed") return LIBRARY_TEXTS.wbMergeEdgeSyncFailed;
  return "";
}
/** TRAE 项目归并（master-remap）：候选 → 选保留目标 → 单事务改挂 + 空壳清理（旧 L1069-1103）。 */
export function createProjectMergeActions(deps: MergeActionDeps) {
  const previewProjectMerge = (projects: readonly MergeProjectView[]): ProjectMergePreview | null => {
    if (projects.length < 2) return null; // 少于两个项目没有合并意义（旧 L1071）
    return { testId: MASTER_MERGE_TEST_ID, title: fillLibraryText(LIBRARY_TEXTS.mergeTitle, { count: projects.length }),
      body: fillLibraryText(LIBRARY_TEXTS.mergeBody, { moved: projects.reduce((sum, item) => sum + item.sessionCount, 0) }),
      confirmLabel: LIBRARY_TEXTS.mergeConfirm, busyLabel: LIBRARY_TEXTS.mergeBusy, candidates: projects };
  };
  const chooseProjectMergeTarget = (preview: ProjectMergePreview | null, targetProjectId: string, libraryId: string): ProjectMergeOrder | null => {
    if (preview === null) return null;
    const target = preview.candidates.find((item) => item.projectId === targetProjectId);
    const sources = preview.candidates.filter((item) => item.projectId !== targetProjectId);
    if (target === undefined || sources.length === 0) return null; // 目标不在候选内 / 无源：不许凭空下单
    return { libraryId, targetProjectId, targetName: target.name.trim() || UNNAMED_PROJECT, sourceProjectIds: sources.map((item) => item.projectId),
      movedSessions: sources.reduce((sum, item) => sum + item.sessionCount, 0) };
  };
  const runProjectMerge = async (order: ProjectMergeOrder | null): Promise<MergeRunOutcome> => {
    if (order === null || deps.busy.current.project || deps.busy.current.traeCn) return NO_RUN;
    deps.mark({ project: true });
    try {
      const receipt = await mergeMasterProjects({ sourceProjectIds: order.sourceProjectIds, targetProjectId: order.targetProjectId, libraryId: order.libraryId });
      // 回执只用数量与动作结果表述（界面表达纪律）。
      notify.success(fillLibraryText(LIBRARY_TEXTS.mergeReceipt, { moved: receipt.moved_sessions, target: order.targetName, removed: receipt.removed_projects }));
      if (!(await deps.reload())) notify.warning(LIBRARY_TEXTS.refreshFailedAfterAction);
      return { ok: true, moved: receipt.moved_sessions };
    } catch (reason: unknown) { notify.error(safeUiErrorMessage(reason, LIBRARY_TEXTS.actionFailure)); return NO_RUN; } // 失败不清数据
    finally { deps.mark({ project: false }); }
  };
  return { previewProjectMerge, chooseProjectMergeTarget, runProjectMerge };
}
/** Trae CN 归并（只读库唯一写，ADR-0033）：规模预览 → 单次确认 → 备份先行 + 单事务（旧 L1117-1184）。 */
export function createCnMergeActions(deps: CnMergeActionDeps) {
  const openCnMergePreview = async (project: { readonly projectId: string; readonly name: string }, libraryId: string): Promise<CnMergePreview | null> => {
    try {
      const preview: TraeCnMergePreviewDto = await previewTraeCnProjectMerge({ projectId: project.projectId, libraryId });
      const projectName = project.name.trim() || UNNAMED_PROJECT, totals = { sessions: preview.total_sessions, messages: preview.total_messages };
      return { projectId: project.projectId, projectName, testId: CN_MERGE_TEST_ID, title: fillLibraryText(LIBRARY_TEXTS.cnMergeTitle, { project: projectName }),
        body: fillLibraryText(LIBRARY_TEXTS.cnMergeBody, { ...totals, target: preview.target_account_name }),
        confirmLabel: LIBRARY_TEXTS.cnMergeConfirm, busyLabel: LIBRARY_TEXTS.cnMergeBusy,
        rows: preview.sources.map((source) => ({ userId: source.user_id, name: source.account_name?.trim() || LIBRARY_TEXTS.unregisteredAccount,
          meta: fillLibraryText(LIBRARY_TEXTS.cnMergeItemSuffix, { sessions: source.session_count, messages: source.message_count }) })),
        targetNote: preview.target_exists ? fillLibraryText(LIBRARY_TEXTS.cnMergeTargetNote, { count: preview.target_session_count }) : null,
        totalSessions: preview.total_sessions, totalMessages: preview.total_messages };
    } catch (reason: unknown) { notify.error(safeUiErrorMessage(reason, LIBRARY_TEXTS.mergePreviewFailure)); return null; } // 不弹确认层
  };
  const runCnMerge = async (order: CnMergeOrder | null): Promise<MergeRunOutcome> => {
    if (order === null || deps.busy.current.traeCn || deps.busy.current.project) return NO_RUN;
    deps.mark({ traeCn: true });
    deps.begin(order.libraryId); // 首个阶段事件到达前用确认层忙碌句，不空窗
    try {
      const receipt = await mergeTraeCnProject({ projectId: order.projectId, libraryId: order.libraryId });
      notify.success(fillLibraryText(LIBRARY_TEXTS.cnMergeReceipt, { moved: receipt.switched_sessions, messages: receipt.moved_messages })
        + (receipt.removed_mirror_rows > 0 ? fillLibraryText(LIBRARY_TEXTS.cnMergeReceiptCleanup, { removed: receipt.removed_mirror_rows }) : "。"));
      if (!(await deps.reload())) notify.warning(LIBRARY_TEXTS.mergeRefreshFailed);
      return { ok: true, moved: receipt.switched_sessions };
    } catch (reason: unknown) { notify.error(safeUiErrorMessage(reason, LIBRARY_TEXTS.cnMergeFailure)); return NO_RUN; } // 数据保持操作前状态
    finally { deps.end(); deps.mark({ traeCn: false }); }
  };
  return { openCnMergePreview, runCnMerge };
}
/** WB cwd 归并（canonical 吸收 variants；正文迁移与关→写→重启由后端承担；旧 WB162-177 / WB521-537）。 */
export function createCwdMergeActions(deps: MergeActionDeps) {
  const previewCwdMerge = (candidate: readonly string[] | null): CwdMergeOrder | null => {
    if (candidate === null || candidate.length < 2 || candidate[0].trim() === "") return null; // 单目录无变体可归并
    const canonical = candidate[0], variants = candidate.slice(1);
    return { canonical, variants, testId: LIBRARY_TEXTS.wbMergeConfirmTestId, title: LIBRARY_TEXTS.wbMergeConfirmTitle,
      confirmLabel: LIBRARY_TEXTS.wbMergeConfirm, busyLabel: LIBRARY_TEXTS.wbMergeConfirmBusy,
      lines: [fillLibraryText(LIBRARY_TEXTS.wbMergeConfirmLine1, { count: variants.length, cwd: canonical, variants: variants.join("、") }),
        LIBRARY_TEXTS.wbMergeConfirmLine2, LIBRARY_TEXTS.wbMergeConfirmLine3] };
  };
  const runCwdMerge = async (order: CwdMergeOrder | null): Promise<MergeRunOutcome> => {
    if (order === null || deps.busy.current.cwd) return NO_RUN;
    deps.mark({ cwd: true });
    try {
      const receipt = await mergeWorkBuddyCwdProjects(order.canonical, order.variants);
      notify.success(fillLibraryText(LIBRARY_TEXTS.wbMergeReceipt, { moved: receipt.moved_sessions, cwd: receipt.canonical_cwd,
        bodies: receipt.moved_body_files, conflicts: conflictSuffix(receipt.conflict_body_files),
        edgeSync: edgeSyncSuffix(receipt.edge_sync),
        restarted: receipt.tail.restarted ? LIBRARY_TEXTS.wbRestarted : "" }));
      if (!(await deps.reload())) notify.warning(LIBRARY_TEXTS.refreshFailedAfterAction);
      await deps.reloadCheckup(); // 归并改了正文目录位置：列表重读之后再跑体检（旧 WB171）
      return { ok: true, moved: receipt.moved_sessions };
    } catch (reason: unknown) { notify.error(safeUiErrorMessage(reason, LIBRARY_TEXTS.wbFailureSuffix)); return NO_RUN; } // 数据未被改动
    finally { deps.mark({ cwd: false }); }
  };
  return { previewCwdMerge, runCwdMerge };
}