/**
 * 库页 builder 登记表（P4e-4a / P4e-4b）：产品 id → builder 的查表分发，零 if/else 产品链。
 * 未登记产品 fail-closed 到空视图（不猜能力、不套用任一产品的行语义）。
 * 新增产品只在 BUILDERS 加一行 + 在 LibrarySnapshot 联合加一支，不写 === 分支。
 *
 * FIX-15b（Standards M-5 收口）：删掉 `payloadOf<T>(snapshot, key)` 的字符串键 + `as unknown as` 双强转，
 * 与 settings/registry.ts（FIX-12）同法——分发处按判别字段 `productId` 穷举收窄一次，载荷直接
 * `snapshot.trae` / `snapshot.workbuddy` 读取；写错载荷键（如 trae_cn 支读 `workbuddy`）在编译期即报错。
 */
import { LIBRARY_TEXTS, LIBRARY_VIEW_TEXTS, type LibraryView } from "./config";
import { buildTraeLibraryView, type TraeLibrarySnapshot } from "./traeLibrary";
import { buildWorkBuddyLibraryView, type WorkBuddyLibrarySnapshot } from "./workbuddyLibrary";

/** 页面读取层产出的产品快照（判别字段 productId 与载荷字段同名同值）。 */
export type LibrarySnapshot =
  | { productId: "trae_cn"; trae: TraeLibrarySnapshot }
  | { productId: "workbuddy"; workbuddy: WorkBuddyLibrarySnapshot };

/** 已登记产品（联合的判别字段取值集合，也是查表分发的键集合）。 */
type LibraryProductId = LibrarySnapshot["productId"];

/** 判别收窄：按产品取联合中的对应一支（builder 的入参口径）。 */
type LibrarySnapshotOf<P extends LibraryProductId> = Extract<LibrarySnapshot, { productId: P }>;

/** 查表分发：键 = productId，值 = 该产品的 builder（新增产品只在此加一行）。 */
const BUILDERS: { readonly [P in LibraryProductId]: (snapshot: LibrarySnapshotOf<P>) => LibraryView } = {
  trae_cn: (snapshot) => buildTraeLibraryView(snapshot.trae),
  workbuddy: (snapshot) => buildWorkBuddyLibraryView(snapshot.workbuddy),
};

/** fail-closed 空视图：无树、无查看器、无动作、无 tab；文案不冒充任一产品（同 accounts/registry 口径）。
 *  unsupportedProduct 让页面出「暂不支持」占位。 */
export const EMPTY_LIBRARY_VIEW: LibraryView = {
  productId: "", libraryId: "",
  header: { title: LIBRARY_TEXTS.unsupportedProduct, regionLabel: LIBRARY_TEXTS.detailRegionMaster, pageTitleAttr: "master-library",
    readonlyBadge: null, badgeProductId: null, back: null, refresh: null },
  tabs: [], loadingNote: null, error: null,
  empty: { title: LIBRARY_TEXTS.unsupportedProduct, hint: "", actionLabel: null, actionId: "", actionTestId: null, testId: "" },
  stats: null, filter: null, includeDeleted: null, search: null,
  tree: [], treeEmpty: LIBRARY_TEXTS.unsupportedProduct, viewer: null,
  batchBar: null, selectionEntry: null, draftBar: null, archive: null, checkup: null, plugins: null, info: null,
  notices: [], texts: LIBRARY_VIEW_TEXTS.trae_cn,
  unsupportedProduct: true,
};

/**
 * 快照 → 视图模型：未知产品一律空视图（不抛错，页面按「暂不支持」占位渲染）。
 * 分发前按判别字段收窄一次——载荷键写错（如 trae_cn 支读 `workbuddy`）在编译期即报错。
 */
export function libraryViewFor(snapshot: LibrarySnapshot): LibraryView {
  switch (snapshot.productId) {
    case "trae_cn": return BUILDERS.trae_cn(snapshot);
    case "workbuddy": return BUILDERS.workbuddy(snapshot);
    // 类型外产品：运行期仍可能来自旧调用点的强转快照，如实落空视图，不抛错、不猜能力。
    default: return EMPTY_LIBRARY_VIEW;
  }
}
