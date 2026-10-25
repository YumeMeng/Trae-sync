/**
 * 环境页 builder 登记表（P4d-3/4）：产品 id → builder 的查表分发，零 if/else 产品链。
 * 未登记产品 fail-closed 到空视图（不猜能力、不套用任一产品的卡片语义）。
 *
 * FIX-15b（Standards M-5 收口）：删掉 `payloadOf<T>(snapshot, key)` 的字符串键 + `as unknown as` 双强转，
 * 与 settings/registry.ts（FIX-12）同法——分发处按判别字段 `productId` 穷举收窄一次，载荷直接
 * `snapshot.trae` / `snapshot.workbuddy` 读取；写错载荷键（如 trae_cn 支读 `workbuddy`）在编译期即报错。
 * 新增产品只在 `EnvironmentSnapshot` 联合加一支 + 在 `BUILDERS` 加一行。
 */
import { ENV_TEXTS, type EnvironmentView } from "./config";
import { buildTraeEnvironmentView, type TraeEnvironmentSnapshot } from "./traeEnvironment";
import { buildWorkBuddyEnvironmentView, type WorkBuddyEnvironmentSnapshot } from "./workbuddyEnvironment";

/** 页面读取层产出的产品快照（判别字段 productId 与载荷字段同名同值）。 */
export type EnvironmentSnapshot =
  | { readonly productId: "trae_cn"; readonly trae: TraeEnvironmentSnapshot }
  | { readonly productId: "workbuddy"; readonly workbuddy: WorkBuddyEnvironmentSnapshot };

/** 已登记产品（联合的判别字段取值集合，也是查表分发的键集合）。 */
type EnvironmentProductId = EnvironmentSnapshot["productId"];

/** 判别收窄：按产品取联合中的对应一支（builder 的入参口径）。 */
type EnvironmentSnapshotOf<P extends EnvironmentProductId> = Extract<EnvironmentSnapshot, { readonly productId: P }>;

/** 查表分发：键 = productId，值 = 该产品的 builder（新增产品只在此加一行）。 */
const BUILDERS: { readonly [P in EnvironmentProductId]: (snapshot: EnvironmentSnapshotOf<P>) => EnvironmentView } = {
  trae_cn: (snapshot) => buildTraeEnvironmentView(snapshot.trae),
  workbuddy: (snapshot) => buildWorkBuddyEnvironmentView(snapshot.workbuddy),
};

/** fail-closed 空视图：无卡、无体检、无辅助环境，文案不冒充任一产品；unsupportedProduct 让页面出「暂不支持」占位。 */
export const EMPTY_ENVIRONMENT_VIEW: EnvironmentView = {
  productId: "", header: { title: ENV_TEXTS.pageTitle, regionLabel: ENV_TEXTS.regionLabel, pageTitleAttr: "environment", badgeProductId: null, refresh: null },
  loadingNote: null, error: { title: ENV_TEXTS.pageTitle, description: ENV_TEXTS.unsupportedProduct, retryLabel: ENV_TEXTS.refresh },
  master: null, masterHint: "", checkup: null, capture: null, secondary: null,
  stats: null, backups: [], plugins: [],
  texts: { fallbackFailure: ENV_TEXTS.actionFailure, loadFailure: ENV_TEXTS.loadFailure, refreshFailedSuffix: ENV_TEXTS.refreshFailedSuffix },
  unsupportedProduct: true,
};

/**
 * 快照 → 视图模型：未知产品一律空视图（不抛错，页面按「暂不支持」占位渲染）。
 * 分发前按判别字段收窄一次——载荷键写错（如 trae_cn 支读 `workbuddy`）在编译期即报错。
 */
export function environmentViewFor(snapshot: EnvironmentSnapshot): EnvironmentView {
  switch (snapshot.productId) {
    case "trae_cn": return BUILDERS.trae_cn(snapshot);
    case "workbuddy": return BUILDERS.workbuddy(snapshot);
    // 类型外产品：运行期仍可能来自旧调用点的强转快照，如实落空视图，不抛错、不猜能力。
    default: return EMPTY_ENVIRONMENT_VIEW;
  }
}
