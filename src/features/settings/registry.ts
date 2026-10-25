/**
 * 设置页 builder 登记表（P4f-2 / P4f-3，FIX-12 第一步）：产品 id → builder 的查表分发，零 if/else 产品链。
 * 未登记产品 fail-closed 到空视图（无签到区、无备份区、不套用任一产品的分区语义）。
 *
 * FIX-12（Standards M-6）：① `SettingsSnapshot` 收敛为判别联合（判别字段 `productId` + 同名载荷键，
 * 与 accounts 的 `AccountsSnapshot` 同构），并由 `SettingsSnapshotOf<P>` 给出按产品的收窄视图；
 * ② 原 `SettingsPage.READ_GATES` 这份页面自持产品表迁入本文件（`SETTINGS_READ_GATES` +
 * `settingsReadGateFor`），产品事实此后只在本文件登记；③ 删掉 `payloadOf<T>(snapshot, key)` 的
 * 字符串键 + 双强转：TS 无法在「按键查表」时保持「键 ↔ 载荷」相关性，故分发处按判别字段穷举收窄
 * 一次，载荷直接 `snapshot.trae` / `snapshot.workbuddy` 读取——写错载荷键由编译器报错。
 * FIX-12b 收口：SettingsPage 已改用 `settingsReadGateFor` + `settingsViewFor`，两 hook 各返回合法的
 * 一支快照；未登记产品由页面直接渲染 `EMPTY_SETTINGS_VIEW`，页面自持产品表与伪造快照均已删除。
 * 新增产品只在 `SettingsSnapshot` 联合加一支 + 在 `BUILDERS`/`SETTINGS_READ_GATES` 各加一行。
 */
import { SETTINGS_TEXTS, type SettingsView } from "./config";
import { buildTraeSettingsView, type TraeSettingsSnapshot } from "./traeSettings";
import { buildWorkBuddySettingsView, type WorkBuddySettingsSnapshot } from "./workbuddySettings";

/** 已登记产品（联合的判别字段取值集合，也是读取门表的键）。 */
export type SettingsProductId = "trae_cn" | "workbuddy";

/**
 * 页面读取层产出的产品快照（判别字段 `productId` 与载荷字段同名同值，accounts 同构）。
 * 两支各自只带自己那份载荷：读错产品的字段在类型层即不可达。
 */
export type SettingsSnapshot =
  | { readonly productId: "trae_cn"; readonly trae: TraeSettingsSnapshot }
  | { readonly productId: "workbuddy"; readonly workbuddy: WorkBuddySettingsSnapshot };

/** 判别收窄：按产品取联合中的对应一支（builder 与读取门的入参口径）。 */
export type SettingsSnapshotOf<P extends SettingsProductId> =
  Extract<SettingsSnapshot, { readonly productId: P }>;

/**
 * 读取门：两路产品 hook 是否该读（页面按产品查表，不做产品相等判断）。
 * 原 SettingsPage.READ_GATES 的内层形状，语义不变。
 */
export interface SettingsReadGate { readonly trae: boolean; readonly workbuddy: boolean }

/** 每产品读取门（原页面自持表迁入；键集合由联合判别字段约束，漏登产品即编译报错）。 */
const SETTINGS_READ_GATES: { readonly [P in SettingsProductId]: SettingsReadGate } = {
  trae_cn: { trae: true, workbuddy: false },
  workbuddy: { trae: false, workbuddy: true },
};

/** 未登记产品：两路都不读（fail-closed，页面按空视图渲染）。 */
export const NO_SETTINGS_READ_GATE: SettingsReadGate = { trae: false, workbuddy: false };

/**
 * 按产品取读取门：未登记产品两路都不读。
 * TS 无法用字符串键索引联合的判别字段（键 ↔ 载荷相关性会丢），故此处穷举收窄，不做键断言。
 */
export function settingsReadGateFor(productId: string): SettingsReadGate {
  switch (productId) {
    case "trae_cn": return SETTINGS_READ_GATES.trae_cn;
    case "workbuddy": return SETTINGS_READ_GATES.workbuddy;
    default: return NO_SETTINGS_READ_GATE;
  }
}

/** 查表分发：键 = productId，值 = 该产品的 builder（新增产品只在此加一行）。 */
const BUILDERS: { readonly [P in SettingsProductId]: (snapshot: SettingsSnapshotOf<P>) => SettingsView } = {
  trae_cn: (snapshot) => buildTraeSettingsView(snapshot.trae),
  workbuddy: (snapshot) => buildWorkBuddySettingsView(snapshot.workbuddy),
};

/**
 * fail-closed 空视图：只有页头契约，无签到/备份分区、无动作；文案不冒充任一产品。
 * 导出给调用点用：产品未登记时页面直接渲染它，**不必伪造一份非法快照强转成 SettingsSnapshot**
 * （FIX-12 第一步预留的出口，FIX-12b 已把 SettingsPage 的伪造点删掉）。
 */
export const EMPTY_SETTINGS_VIEW: SettingsView = {
  productId: "",
  header: { eyebrow: SETTINGS_TEXTS.eyebrow, title: SETTINGS_TEXTS.pageTitle, regionLabel: SETTINGS_TEXTS.regionLabel, pageTitleAttr: "settings" },
  autoCheckin: null, backup: null,
  // 通知前缀留空：未登记产品没有展示名可借，不冒充任一产品（页面级兜底句仍用通用文案）。
  texts: { notificationPrefix: "", fallbackFailure: SETTINGS_TEXTS.fallbackFailure },
  // FIX-13（M-7）：标记未登记产品，页面据此渲染「该产品暂不支持」占位，不套用任一产品能力。
  unsupportedProduct: true,
};

/**
 * 快照 → 视图模型：未知产品一律空视图（不抛错，页面按空页头渲染）。
 * 分发前按判别字段收窄一次——载荷键写错（如 trae_cn 支读 `workbuddy`）在编译期即报错。
 */
export function settingsViewFor(snapshot: SettingsSnapshot): SettingsView {
  switch (snapshot.productId) {
    case "trae_cn": return BUILDERS.trae_cn(snapshot);
    case "workbuddy": return BUILDERS.workbuddy(snapshot);
    // 类型外产品：运行期仍可能来自旧调用点的强转快照，如实落空视图，不抛错、不猜能力。
    default: return EMPTY_SETTINGS_VIEW;
  }
}
