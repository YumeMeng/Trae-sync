// FIX-13（Standards M-7）：六张能力/视图表对未登记产品统一 fail-closed——
// 未登记产品不获得 TRAE / WB 任一份能力，视图给空视图 + unsupportedProduct 占位标记。
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_CAPABILITIES, accountCapabilitiesFor,
} from "../src/features/accounts/config";
import { accountsViewFor, type AccountsSnapshot } from "../src/features/accounts/registry";
import {
  ENV_CAPABILITIES, envCapabilitiesFor,
} from "../src/features/environment/config";
import { environmentViewFor, type EnvironmentSnapshot } from "../src/features/environment/registry";
import {
  LIBRARY_CAPABILITIES, libraryCapabilitiesFor,
} from "../src/features/library/config";
import { libraryViewFor, type LibrarySnapshot } from "../src/features/library/registry";
import {
  SETTINGS_CAPABILITIES, settingsCapabilitiesFor,
} from "../src/features/settings/config";
import { settingsViewFor, type SettingsSnapshot } from "../src/features/settings/registry";
import { overviewViewFor, UNSUPPORTED_VIEW } from "../src/features/overview/stats";
import type { OverviewSnapshot } from "../src/platform/overview";
import { checkinTextsFor, checkinViewFor, UNSUPPORTED_CHECKIN_TEXTS } from "../src/features/checkin/config";
import type { CheckinSnapshot } from "../src/platform/checkin";
import type { WorkspaceStateDto } from "../src/types/workspace";

const UNKNOWN = "future_product";
/** 未登记产品的非法快照（判别字段不在联合取值集合内，类型层不可构造）：只用于验证运行期 fail-closed。 */
const illegalSnapshotOf = <T,>(productId: string): T => ({ productId } as never);

/** 未登记产品仍可能带一份「像某产品」的快照（后端新增产品 / 旧调用点强转）：此处故意给 TRAE 形态载荷。 */
const traeOverviewSnapshot: OverviewSnapshot = {
  kind: "trae",
  trae: { checkinReal: true, checkinRows: [], environment: null, masterStats: null },
};
const traeCheckinSnapshot: CheckinSnapshot = {
  kind: "trae",
  trae: { capability: null, overview: [], fixturePool: null, auto: null, error: null },
};
/** 工作台状态（TRAE 数据面前提）：目录已选 + 有历史，TRAE builder 才会给出摘要条。 */
const workspaceState: WorkspaceStateDto = {
  platform: { platform_id: "work_cn", display_name: "TRAE", adapter_implemented: true },
  data_location: { selected: true, display_name: "C:\\TRAE\\ModularData", unavailable_reason: null },
  current_account: { detected: true, user_fingerprint: null, unavailable_reason: null },
  history: { account_count: 1, project_count: 2, session_count: 3 },
  capabilities: { scan_enabled: true, sync_enabled: false, backup_enabled: false, restore_enabled: false },
  honest_status: "RealReadPreview",
};

describe("FIX-13 未登记产品 fail-closed（六处各一例）", () => {
  // ① 账号能力表：空能力档，且与任一已登记产品的能力档不同源。
  it("accounts：未登记产品拿不到 TRAE/WB 能力档", () => {
    const caps = accountCapabilitiesFor(UNKNOWN);
    expect(caps.supported).toBe(false);
    expect(caps.badgeSlots).toBe(0);
    expect(caps.creditsColumn).toBe(false);
    expect(caps.devices).toBe(false);
    expect(caps.toolSelection).toBe(false);
    expect(caps).not.toBe(ACCOUNT_CAPABILITIES.trae_cn);
    expect(caps).not.toBe(ACCOUNT_CAPABILITIES.workbuddy);
  });

  // ② 环境能力表：无启停、无多实例、无体检、无生命周期。
  it("environment：未登记产品拿不到 TRAE/WB 环境能力", () => {
    const caps = envCapabilitiesFor(UNKNOWN);
    expect(caps.supported).toBe(false);
    expect(caps.instanceControl).toBe(false);
    expect(caps.multiInstance).toBe("none");
    expect(caps.liveStats).toBe("none");
    expect(caps.environmentLifecycle).toBe(false);
    // FIX-COPYSYNC：#28 把 WB 的 incorporate 由错登的 "cwd-merge" 改 "absent"（库页能力误登环境页）；
    // 未登记产品仍 fail-closed 到 "none"（未登记档，不借 WB 的 absent）。
    expect(caps.incorporate).toBe("none");
    expect(caps).not.toBe(ENV_CAPABILITIES.trae_cn);
    expect(caps).not.toBe(ENV_CAPABILITIES.workbuddy);
  });

  // ③ 库能力表：无搜索、无归档、无删除语义、无插件/体检。
  it("library：未登记产品拿不到 TRAE/WB 库能力", () => {
    const caps = libraryCapabilitiesFor(UNKNOWN);
    expect(caps.supported).toBe(false);
    expect(caps.projectSearch).toBe(false);
    expect(caps.archive).toBe("none");
    expect(caps.deleteMode).toBe("none");
    expect(caps.pluginTab).toBe("none");
    expect(caps.checkupItems).toBe(0);
    expect(caps).not.toBe(LIBRARY_CAPABILITIES.trae_cn);
    expect(caps).not.toBe(LIBRARY_CAPABILITIES.workbuddy);
  });

  // ④ 设置能力表：无签到区、无备份区、无批量参与。
  it("settings：未登记产品拿不到 TRAE/WB 设置能力", () => {
    const caps = settingsCapabilitiesFor(UNKNOWN);
    expect(caps.supported).toBe(false);
    expect(caps.autoCheckin).toBe("none");
    expect(caps.participateAll).toBe(false);
    expect(caps.backup.deletion).toBe(false);
    // FIX-COPYSYNC：retention「保留档位开关」随 P17-A3 退役从能力表移除，改断言其余三项仍 fail-closed。
    expect(caps.backup.location).toBe(false);
    expect(caps.backup.safetyChain).toBe("none");
    expect(caps.backup.credentials).toBe("always-included");
    expect(caps).not.toBe(SETTINGS_CAPABILITIES.trae_cn);
    expect(caps).not.toBe(SETTINGS_CAPABILITIES.workbuddy);
  });

  // ⑤ 总览视图：占位视图（无指标/无证据/无动作），不再回退 TRAE builder。
  it("overview：未登记产品得到占位视图，不套用 TRAE 指标", () => {
    const view = overviewViewFor(UNKNOWN, traeOverviewSnapshot, workspaceState);
    expect(view).toEqual(UNSUPPORTED_VIEW);
    expect(view.unsupportedProduct).toBe(true);
    expect(view.groups).toEqual([]);
    expect(view.evidence).toBeNull();
    expect(view.primary).toBeNull();
    // TRAE builder 会产出摘要条与主行动——此处必须一个都没有。
    expect(overviewViewFor("trae_cn", traeOverviewSnapshot, workspaceState).groups.length).toBeGreaterThan(0);
  });

  // ⑥ 签到视图 + 文案：空行空动作、通知前缀不借任一产品名。
  it("checkin：未登记产品得到占位视图，不套用 TRAE 签到行与动作", () => {
    const view = checkinViewFor(UNKNOWN, traeCheckinSnapshot, { selection: [], busy: false });
    expect(view.unsupportedProduct).toBe(true);
    expect(view.rows).toEqual([]);
    expect(view.actions).toEqual([]);
    expect(view.defaultSelection).toEqual([]);
    expect(checkinTextsFor(UNKNOWN)).toBe(UNSUPPORTED_CHECKIN_TEXTS);
    expect(checkinTextsFor(UNKNOWN).notificationPrefix).toBe("");
    expect(checkinTextsFor("trae_cn").notificationPrefix).toBe("TRAE");
  });
});

describe("FIX-13 六处视图登记表：未登记产品出占位视图（unsupportedProduct）", () => {
  it("accounts/environment/library/settings 的空视图都带 unsupportedProduct 标记", () => {
    // 未登记产品的快照在类型层不可构造（判别字段不在取值集合内），本组只验运行期兜底：
    // 由非法快照构造器按 never 传入，不再用 `as unknown as` 双强转绕过联合约束（FIX-15b）。
    const accounts = accountsViewFor(illegalSnapshotOf<AccountsSnapshot>(UNKNOWN));
    const environment = environmentViewFor(illegalSnapshotOf<EnvironmentSnapshot>(UNKNOWN));
    const library = libraryViewFor(illegalSnapshotOf<LibrarySnapshot>(UNKNOWN));
    const settings = settingsViewFor(illegalSnapshotOf<SettingsSnapshot>(UNKNOWN));
    for (const view of [accounts, environment, library, settings]) {
      expect(view.unsupportedProduct).toBe(true);
    }
    expect(accounts.rows).toEqual([]);
    expect(environment.master).toBeNull();
    expect(library.tree).toEqual([]);
    expect(settings.autoCheckin).toBeNull();
  });
});