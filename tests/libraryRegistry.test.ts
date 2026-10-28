// 登记表契约（P4e-4a / P4e-4b + FIX-15b）：productId → builder 查表分发；未登记产品 fail-closed 到空视图。
// FIX-15b：`payloadOf` 双强转删除后分发按判别字段穷举收窄——跨支载荷（判别字段与载荷键不匹配）在类型层即被拒。
import { describe, expect, it } from "vitest";
import { EMPTY_LIBRARY_VIEW, libraryViewFor, type LibrarySnapshot } from "../src/features/library/registry";
import { LIBRARY_KNOWN_COPY_MISMATCHES, LIBRARY_TEXTS, libraryCapabilitiesFor } from "../src/features/library/config";
import type { WorkBuddyCwdGroupDto } from "../src/types/workbuddyLibrary";
import type { TraeLibrarySnapshot } from "../src/features/library/traeLibrary";
import type { WorkBuddyLibrarySnapshot } from "../src/features/library/workbuddyLibrary";

const NOW = new Date(0); // 纯函数不读时钟：时刻由快照注入

/** TRAE 库快照最小可读形态：history 未读到即空树（写能力按主库档）。 */
function traeSnapshot(overrides: Partial<TraeLibrarySnapshot> = {}): TraeLibrarySnapshot {
  return {
    libraryId: "master", libraryTitle: "主库", readOnly: false, activeTab: "sessions",
    history: null, ledger: [], operations: null, stats: null,
    verificationState: { report: null, stamp: null, loading: false, error: null },
    pluginTab: { segment: "installed", searchText: "", category: null, state: null, market: null, marketError: null, loading: false, uninstall: null },
    backupChain: null, currentAccountName: null, dataDir: null, foreignProjects: [],
    archiveDraft: { archiveSessionIds: [], restoreSessionIds: [] }, searchText: "",
    expandedIds: [], selectedProjectIds: [], selectedSessionIds: [], selectMode: false, archiveView: false,
    archiveCollapsedKeys: [], viewer: null, viewerTab: "messages", busy: false, loadError: null,
    archiveRecovery: null, draftStorageError: null, now: NOW, ...overrides,
  };
}

/** WB 库快照最小可读形态：groups 未读到即无树（WB 无归档/无插件 tab）。 */
function wbSnapshot(overrides: Partial<WorkBuddyLibrarySnapshot> = {}): WorkBuddyLibrarySnapshot {
  return {
    stats: null, groups: null, accounts: [], uidFilter: "", includeDeleted: false, selectedIds: [], searchText: "",
    loading: false, writeBusy: false, mergeBusy: false, loadError: null, checkup: null, checking: false,
    openSessionId: null, messages: null, messagesLoading: false, loadingOlder: false, now: NOW, ...overrides,
  };
}

/** WB 库分组最小形态：一组两条会话（标题可搜）。 */
function wbGroups(): readonly WorkBuddyCwdGroupDto[] {
  const row = (id: string, title: string) => ({ session_id: id, title, transport: "local", deleted: false, last_active_unix_seconds: 1_700_000_000 });
  return [{ cwd: "/repo/one", escaped_dir: "d--repo-one", session_count: 2, last_active_unix_seconds: 1_700_000_000,
    sessions: [row("s1", "登录流程排查"), row("s2", "归档策略讨论")] }];
}

/**
 * WB-ALIGN（WB 缺但 TRAE 有）：会话标题搜索。
 * 此前 WB 能力表 projectSearch=false 且 builder 恒 `search: null`（整档缺失）；
 * 对照 TRAE 的 library-search-input（sessionTree 标题子串过滤 + 空态「没有匹配的会话」）。
 */
describe("WB 库页标题搜索（WB-ALIGN）", () => {
  it("projectSearch 开启后 builder 给搜索框（testId 带 WB 前缀，文案与 TRAE 同源）", () => {
    expect(libraryCapabilitiesFor("workbuddy").projectSearch).toBe(true);
    const view = libraryViewFor({ productId: "workbuddy", workbuddy: wbSnapshot({ groups: wbGroups() }) });
    expect(view.search).toEqual({ testId: "workbuddy-library-search-input",
      placeholder: LIBRARY_TEXTS.searchPlaceholder, ariaLabel: LIBRARY_TEXTS.searchAria, value: "" });
  });

  it("搜索词非空时逐组只留命中会话，空组整组隐藏", () => {
    const view = libraryViewFor({ productId: "workbuddy", workbuddy: wbSnapshot({ groups: wbGroups(), searchText: "登录" }) });
    expect(view.tree).toHaveLength(1);
    expect(view.tree[0].sessions.map((row) => row.id)).toEqual(["s1"]);
    // 组头 meta 仍报库内真实规模（2 条），不拿命中数（1 条）冒充总数。
    expect(view.tree[0].meta).toContain("2 条会话");
  });

  it("全库无命中：空态说「没有匹配的会话」，不冒充「库中无会话」", () => {
    const view = libraryViewFor({ productId: "workbuddy", workbuddy: wbSnapshot({ groups: wbGroups(), searchText: "不存在的标题" }) });
    expect(view.tree).toEqual([]);
    expect(view.treeEmpty).toBe(LIBRARY_TEXTS.emptyNoMatch);
    expect(view.treeEmpty).not.toBe(LIBRARY_TEXTS.wbEmptyGroups);
  });

  it("搜索词清空即恢复全量（trim 后空串不过滤）", () => {
    const view = libraryViewFor({ productId: "workbuddy", workbuddy: wbSnapshot({ groups: wbGroups(), searchText: "   " }) });
    expect(view.tree[0].sessions.map((row) => row.id)).toEqual(["s1", "s2"]);
    expect(view.treeEmpty).toBe("");
  });
});

describe("libraryViewFor 产品登记表", () => {
  // 契约：两支各能构造并分发到自己的 builder——载荷直接读同名键，不经字符串查表。
  it("trae_cn 支产出 TRAE 库视图（无 WB 扩展块）", () => {
    const view = libraryViewFor({ productId: "trae_cn", trae: traeSnapshot() });
    expect(view.productId).toBe("trae_cn");
    expect(view.libraryId).toBe("master");
    expect(view.tree).toEqual([]); // history 未读到即空树
    expect("workbuddy" in view).toBe(false);
  });

  it("workbuddy 支产出 WB 库视图（无归档、无插件/库信息 tab）", () => {
    const view = libraryViewFor({ productId: "workbuddy", workbuddy: wbSnapshot() });
    expect(view.productId).toBe("workbuddy");
    expect(view.archive).toBeNull();
    expect(view.plugins).toBeNull();
    expect(view.texts.receiptPrefix).toBe("WorkBuddy：");
  });

  // 契约（类型层）：trae_cn 支带 workbuddy 载荷在编译期即被拒——旧 payloadOf 的字符串键绕过点。
  it("跨支载荷在类型层被拒（判别字段与载荷键绑定）", () => {
    const mislabeled = { productId: "trae_cn", workbuddy: wbSnapshot() } as const;
    // @ts-expect-error trae_cn 支只认 trae 载荷，不认 workbuddy
    const rejected: LibrarySnapshot = mislabeled;
    expect(rejected.productId).toBe("trae_cn");
  });

  // 契约：未登记产品 fail-closed——空视图、不抛错、不套用任一产品的行语义。
  it("未知产品返回空视图且不抛错", () => {
    const unknown: LibrarySnapshot = {
      // @ts-expect-error future_product 不在判别字段取值集合内（类型层不可构造，仅运行期兜底）
      productId: "future_product",
      trae: traeSnapshot(),
    };
    expect(() => libraryViewFor(unknown)).not.toThrow();
    expect(libraryViewFor(unknown)).toEqual(EMPTY_LIBRARY_VIEW);
    expect(EMPTY_LIBRARY_VIEW.unsupportedProduct).toBe(true);
    expect(EMPTY_LIBRARY_VIEW.tree).toEqual([]);
  });
});

/**
 * FIX-COPYSYNC（原 DIFF-1 #41）：归并文案不再承诺自动备份。
 * 后端事实：library_archive.rs L3054-3055 backup_path「字段保留为前端契约兼容，恒空串」；
 * CN 归并同（LA L1499-1502 原 backing_up 阶段与 backup_path 一并退役）。
 */
describe("库页归并文案与后端行为一致（FIX-COPYSYNC）", () => {
  it("mergeBody / cnMergeBody 明写不会自动创建备份，不再承诺旧行为", () => {
    for (const text of [LIBRARY_TEXTS.mergeBody, LIBRARY_TEXTS.cnMergeBody]) {
      expect(text).toContain("不会自动创建备份");
      expect(text).not.toContain("会自动备份");
    }
    // 旧句里的「误合并可用备份人工恢复」依赖不存在的自动备份，一并删除。
    expect(LIBRARY_TEXTS.mergeBody).not.toContain("误合并可用备份人工恢复");
  });

  it("两句已登记进 LIBRARY_KNOWN_COPY_MISMATCHES（与 ENV_KNOWN_COPY_MISMATCHES 同族）", () => {
    expect(LIBRARY_KNOWN_COPY_MISMATCHES.mergeAutoBackup.textKeys).toEqual(["mergeBody"]);
    expect(LIBRARY_KNOWN_COPY_MISMATCHES.mergeAutoBackup.auditLine).toBe(218);
    expect(LIBRARY_KNOWN_COPY_MISMATCHES.cnMergeAutoBackup.textKeys).toEqual(["cnMergeBody"]);
    expect(LIBRARY_KNOWN_COPY_MISMATCHES.cnMergeAutoBackup.auditLine).toBe(220);
    // 登记行号必须指向真实存在的文案键（防止登记表随文件漂移变成死注释）。
    expect(LIBRARY_TEXTS[LIBRARY_KNOWN_COPY_MISMATCHES.mergeAutoBackup.textKeys[0]]).toBe(LIBRARY_TEXTS.mergeBody);
    expect(LIBRARY_TEXTS[LIBRARY_KNOWN_COPY_MISMATCHES.cnMergeAutoBackup.textKeys[0]]).toBe(LIBRARY_TEXTS.cnMergeBody);
    // 同根因但超出本票边界的两处（错误词表 / 用户指南）必须留痕，不得静默消失。
    expect(LIBRARY_KNOWN_COPY_MISMATCHES.mergeAutoBackupOutsideScope.locations.length).toBe(2);
  });
});
