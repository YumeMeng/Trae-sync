import { useCallback, useRef, useState } from "react";
import { useTauriEvents } from "../../../hooks/useTauriEvents";
import { LIBRARY_TEXTS, fillLibraryText } from "../config";
import type { TraeCnMergeProgressEvent } from "../../../types/history";
import type { LibraryForceRefresh } from "./useLibraryDeleteActions";
import { createCnMergeActions, createCwdMergeActions, createProjectMergeActions } from "./libraryAssemblers";
/**
 * 库页归并动作 hook（P4e-6b，补 P4e-6 未覆盖的归并）：TRAE 项目归并 / Trae CN 跨账号归并 / WB cwd 归并三条独立链。命令一律经
 * platform（零 invoke）；确认层归调用方弹层——本 hook 只产出「预览单 / 订单」并在执行时消费它，计数与文案全由视图与后端预览算
 * 出（执行侧不重算，防确认层与执行层漂移）。纪律：成功 refresh({force:true})，刷新失败只追加警告（已提交的归并不得误报失败）；
 * 失败 notify.error 且不清数据、不刷新、不退选择。CN 进度走 trae-cn-merge-progress 独立监听链（自有代次 + env/kind 校验），不与
 * 读取链或其它动作链共用代次。旧实现对照 LibrarySessionsPanel.tsx（L）/ WorkBuddyLibraryPage.tsx（WB）：项目归并 L1069-1103、
 * CN 归并 L1117-1184、进度文案 L2522-2536、WB cwd 归并 WB162-177 / WB521-537。
 * 候选项目 / 预览单 / 订单：由视图或预览命令产出，执行侧只消费（不重算计数与文案）。
 * FIX-BUDGET-1b：三条链的执行实现已下沉到 libraryAssemblers.ts 的三个纯工厂（createProjectMergeActions /
 * createCnMergeActions / createCwdMergeActions，零 React 调用）；本文件只留类型、CN 进度订阅与 deps 组装/返回值拼装。
 */
export interface MergeProjectView { readonly projectId: string; readonly name: string; readonly sessionCount: number }
export interface ProjectMergePreview { readonly testId: string; readonly title: string; readonly body: string; readonly confirmLabel: string; readonly busyLabel: string; readonly candidates: readonly MergeProjectView[] }
export interface ProjectMergeOrder { readonly libraryId: string; readonly targetProjectId: string; readonly targetName: string; readonly sourceProjectIds: readonly string[]; readonly movedSessions: number }
export interface CnMergeRow { readonly userId: string; readonly name: string; readonly meta: string }
export interface CnMergePreview { readonly projectId: string; readonly projectName: string; readonly testId: string; readonly title: string; readonly body: string; readonly confirmLabel: string; readonly busyLabel: string; readonly rows: readonly CnMergeRow[]; readonly targetNote: string | null; readonly totalSessions: number; readonly totalMessages: number }
export interface CnMergeOrder { readonly projectId: string; readonly projectName: string; readonly libraryId: string }
export interface CwdMergeOrder { readonly canonical: string; readonly variants: readonly string[]; readonly testId: string; readonly title: string; readonly confirmLabel: string; readonly busyLabel: string; readonly lines: readonly string[] }
export interface MergeActionsInput { readonly refresh: LibraryForceRefresh; readonly refreshCheckup?: () => Promise<unknown> } // refreshCheckup 只 WB 传（旧 WB171）
/** 三条链三个忙碌位（TRAE 两条互斥、WB 独立）：同链重入 + 另一链在跑双判定，收位只收自己那一位。 */
export interface MergeBusy { readonly project: boolean; readonly traeCn: boolean; readonly cwd: boolean }
export interface MergeRunOutcome { readonly ok: boolean; readonly moved: number } // moved 取后端回执，不用视图计数冒充
export interface MergeActionsResult {
  readonly busy: MergeBusy; readonly mergeStage: string | null; // mergeStage = CN 进度文案（独立链）；null = 无进行中归并
  readonly previewProjectMerge: (projects: readonly MergeProjectView[]) => ProjectMergePreview | null;
  readonly chooseProjectMergeTarget: (preview: ProjectMergePreview | null, targetProjectId: string, libraryId: string) => ProjectMergeOrder | null;
  readonly runProjectMerge: (order: ProjectMergeOrder | null) => Promise<MergeRunOutcome>;
  readonly openCnMergePreview: (project: { readonly projectId: string; readonly name: string }, libraryId: string) => Promise<CnMergePreview | null>;
  readonly runCnMerge: (order: CnMergeOrder | null) => Promise<MergeRunOutcome>; readonly previewCwdMerge: (candidate: readonly string[] | null) => CwdMergeOrder | null;
  readonly runCwdMerge: (order: CwdMergeOrder | null) => Promise<MergeRunOutcome>;
}
const IDLE: MergeBusy = { project: false, traeCn: false, cwd: false };
// 阶段白名单：载荷 stage 是判别字段，未知阶段一律丢弃（不猜进度，与收编链同法）。
const STAGES: ReadonlySet<string> = new Set<TraeCnMergeProgressEvent["stage"]>(["backing_up", "mapping", "executing", "verifying", "done"]);
/** 后端载荷现只含 stage/current/total/label；env_id / kind 为多库多链区分预留——带则校验，缺则按事件名接受。 */
type MergeProgressPayload = TraeCnMergeProgressEvent & { readonly env_id?: string; readonly kind?: string };
const CN_KINDS: ReadonlySet<string> = new Set(["trae_cn_project_merge", "library.trae_cn_project_merge"]); // 命令名 / 操作标识同源
/** 阶段 → 按钮文案：逐字沿用旧 L2522-2536，句子取 config（本文件不自造）。 */
const STAGE_TEXT: Readonly<Record<string, string>> = { backing_up: LIBRARY_TEXTS.stageBackingUp, mapping: LIBRARY_TEXTS.stageMapping, executing: LIBRARY_TEXTS.stageExecuting, verifying: LIBRARY_TEXTS.stageVerifying, done: LIBRARY_TEXTS.stageDone };
const stageTextOf = (event: TraeCnMergeProgressEvent): string =>
  fillLibraryText(STAGE_TEXT[event.stage] ?? LIBRARY_TEXTS.stageDone, { current: event.current, total: event.total, label: event.label || "会话" });
export function useMergeActions(input: MergeActionsInput): MergeActionsResult {
  const latest = useRef(input); latest.current = input; // 入参经 ref 取最新值：动作身份稳定
  const busyRef = useRef<MergeBusy>({ ...IDLE }); // 防连点唯一真源（同一 tick 内重复点击也拦得住）
  const [busy, setBusy] = useState<MergeBusy>(IDLE), [mergeStage, setMergeStage] = useState<string | null>(null);
  // CN 进度独立链：自有代次票 + 目标库，不与读取代次 / 其它动作链共用（晚到的上一轮事件不推进本轮）。
  const cnRun = useRef<{ readonly ticket: number; readonly libraryId: string } | null>(null), cnTicket = useRef(0);
  const mark = useCallback((patch: Partial<MergeBusy>) => { busyRef.current = { ...busyRef.current, ...patch }; setBusy(busyRef.current); }, []);
  // 写后强制重读：失败只返回 false，不翻转成功回执；体检是旁路，失败不打断回执。
  const reload = useCallback(async (): Promise<boolean> => {
    try { return (await latest.current.refresh({ force: true })).ok; } catch { return false; }
  }, []), reloadCheckup = useCallback(async () => { try { await latest.current.refreshCheckup?.(); } catch { /* 体检失败不打断回执 */ } }, []);
  // 进度链起收：执行前领新代次票（并先显示确认层忙碌句，不空窗），收尾一律清票清文案。
  const begin = useCallback((libraryId: string) => { cnRun.current = { ticket: ++cnTicket.current, libraryId }; setMergeStage(LIBRARY_TEXTS.cnMergeBusy); }, []);
  const end = useCallback(() => { cnRun.current = null; setMergeStage(null); }, []);
  // 进度订阅（常挂载，不随目标重建：首个阶段事件不会丢）：无进行中归并 / 未知阶段 / 他库 env_id / 他链 kind / 上一轮残留票
  // 五种情况一律丢弃，绝不把不相关载荷当进度推进。
  useTauriEvents<{ "trae-cn-merge-progress": MergeProgressPayload }>({ "trae-cn-merge-progress": (payload) => {
    const run = cnRun.current;
    if (run === null || run.ticket !== cnTicket.current || !STAGES.has(payload.stage)) return;
    if (payload.env_id !== undefined && payload.env_id !== run.libraryId) return;
    if (payload.kind !== undefined && !CN_KINDS.has(payload.kind)) return;
    setMergeStage(stageTextOf(payload));
  } }, []);
  const deps = { latest, busy: busyRef, mark, reload, reloadCheckup };
  const project = createProjectMergeActions(deps), cn = createCnMergeActions({ ...deps, begin, end }), cwd = createCwdMergeActions(deps);
  return { busy, mergeStage, ...project, ...cn, ...cwd };
}
