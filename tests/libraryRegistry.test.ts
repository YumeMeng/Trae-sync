// 登记表契约（P4e-4a / P4e-4b + FIX-15b）：productId → builder 查表分发；未登记产品 fail-closed 到空视图。
// FIX-15b：`payloadOf` 双强转删除后分发按判别字段穷举收窄——跨支载荷（判别字段与载荷键不匹配）在类型层即被拒。
import { describe, expect, it } from "vitest";
import { EMPTY_LIBRARY_VIEW, libraryViewFor, type LibrarySnapshot } from "../src/features/library/registry";
import { LIBRARY_KNOWN_COPY_MISMATCHES, LIBRARY_TEXTS } from "../src/features/library/config";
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
    stats: null, groups: null, accounts: [], uidFilter: "", includeDeleted: false, selectedIds: [],
    loading: false, writeBusy: false, mergeBusy: false, loadError: null, checkup: null, checking: false,
    openSessionId: null, messages: null, messagesLoading: false, now: NOW, ...overrides,
  };
}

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
