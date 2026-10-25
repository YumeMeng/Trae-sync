// 登记表契约（P4e-4a / P4e-4b + FIX-15b）：productId → builder 查表分发；未登记产品 fail-closed 到空视图。
// FIX-15b：`payloadOf` 双强转删除后分发按判别字段穷举收窄——跨支载荷（判别字段与载荷键不匹配）在类型层即被拒。
import { describe, expect, it } from "vitest";
import { EMPTY_LIBRARY_VIEW, libraryViewFor, type LibrarySnapshot } from "../src/features/library/registry";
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
