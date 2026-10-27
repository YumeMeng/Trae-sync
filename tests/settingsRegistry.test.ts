// FIX-12（Standards M-6）第一步契约：SettingsSnapshot 判别联合的两支各能构造、
// 跨支载荷不可混（类型层）、未知产品 fail-closed 到空视图；读取门表已从页面迁入 registry。
import { describe, expect, it } from "vitest";
import type { AutoCheckinStatusDto } from "../src/types/account_switch";
import type { MasterBackupChainDto } from "../src/types/masterLibrary";
import type { WorkBuddyCheckinParticipationDto } from "../src/types/product";
import type { WorkBuddyBackupChainDto } from "../src/types/workbuddyBackup";
import type { WorkBuddyAutoCheckinStatusDto } from "../src/platform/workbuddyAdapter";
import {
  EMPTY_SETTINGS_VIEW, NO_SETTINGS_READ_GATE, settingsReadGateFor, settingsViewFor,
  type SettingsSnapshot,
} from "../src/features/settings/registry";
import type { TraeSettingsSnapshot } from "../src/features/settings/traeSettings";
import type { WorkBuddySettingsSnapshot } from "../src/features/settings/workbuddySettings";

const STAMP = 1_760_001_200;

function traeAuto(overrides: Partial<AutoCheckinStatusDto> = {}): AutoCheckinStatusDto {
  return { enabled: true, daily_time_hhmm: "09:00", ledger: null, ...overrides };
}
function traeChain(overrides: Partial<MasterBackupChainDto> = {}): MasterBackupChainDto {
  return {
    backup_dir: "D:\\bak", keep_policy: 5,
    backups: [{ stamp_unix_seconds: STAMP, total_bytes: 2048, has_wal: false, has_credentials: false }],
    ...overrides,
  };
}
function traeSnapshot(overrides: Partial<TraeSettingsSnapshot> = {}): TraeSettingsSnapshot {
  return {
    autoCheckin: traeAuto(), backupChain: traeChain(), includeCredentials: false,
    busy: { autoCheckin: false, backupCreate: false, location: false, restore: false }, ...overrides,
  };
}

function wbAuto(overrides: Partial<WorkBuddyAutoCheckinStatusDto> = {}): WorkBuddyAutoCheckinStatusDto {
  return { enabled: true, daily_time_hhmm: "09:30", ledger: null, accounts: [], ...overrides };
}
function wbParticipation(overrides: Partial<WorkBuddyCheckinParticipationDto> = {}): WorkBuddyCheckinParticipationDto {
  return { profile_id: "wb-1", screen_name: "甲账号", enabled: true, ...overrides };
}
function wbChain(overrides: Partial<WorkBuddyBackupChainDto> = {}): WorkBuddyBackupChainDto {
  return {
    backup_dir: "C:\\data\\workbuddy-backups",
    backups: [{ stamp_unix_seconds: STAMP, file_count: 12, source_bytes: 2048, compressed_bytes: 1024 }],
    ...overrides,
  };
}
function wbSnapshot(overrides: Partial<WorkBuddySettingsSnapshot> = {}): WorkBuddySettingsSnapshot {
  return {
    autoCheckin: wbAuto(), participation: [wbParticipation()], backupChain: wbChain(), backupLoading: false,
    backupLoadError: null, selectedStamps: [], busy: { autoCheckin: false, backup: false }, ...overrides,
  };
}

describe("SettingsSnapshot 判别联合（FIX-12 第一步）", () => {
  // 契约：trae_cn 支可构造——判别字段与载荷字段同名同值，builder 拿到的就是这份载荷。
  it("trae_cn 支可构造并产出真实视图", () => {
    const snapshot: SettingsSnapshot = { productId: "trae_cn", trae: traeSnapshot() };
    const view = settingsViewFor(snapshot);
    expect(view.productId).toBe("trae_cn");
    expect(view.header).toEqual({ eyebrow: "偏好与安全", title: "设置", regionLabel: "设置", pageTitleAttr: "settings" });
    expect(view.autoCheckin?.testId).toBe("auto-checkin-settings");
    expect(view.backup?.testId).toBe("master-backup-section");
    expect(view.backup?.rows.map((row) => row.stampUnixSeconds)).toEqual([STAMP]);
    expect(view.texts.notificationPrefix).toBe("TRAE");
    // FIX-COPYSYNC：保留块字段随保留档位开关退役从视图模型删除（文案曾承诺「关闭后不自动删除」）。
    expect(view.backup !== null && "retention" in view.backup).toBe(false);
    // 恢复步骤句改为如实描述滚动单份（不再随开关两态切换）。
    expect(view.backup?.restoreHint?.text).toContain("只保留最新一份备份");
    expect(view.backup?.restoreHint?.text).not.toContain("不会被自动删除");
  });

  // 契约：workbuddy 支可构造——同一联合的另一支走 WB builder，分区壳恒在（WB 独有）。
  it("workbuddy 支可构造并产出真实视图", () => {
    const snapshot: SettingsSnapshot = { productId: "workbuddy", workbuddy: wbSnapshot() };
    const view = settingsViewFor(snapshot);
    expect(view.productId).toBe("workbuddy");
    expect(view.autoCheckin?.testId).toBe("workbuddy-auto-checkin-settings");
    expect(view.autoCheckin?.participation?.rows.map((row) => row.profileId)).toEqual(["wb-1"]);
    expect(view.backup?.testId).toBe("workbuddy-backup-section");
    expect(view.texts.notificationPrefix).toBe("WorkBuddy");
  });

  // 契约（类型层）：判别字段与载荷键必须同名同值——trae_cn 支带 workbuddy 载荷在编译期即被拒，
  // 这正是 FIX-12 要堵的「写错载荷键靠断言绕过类型」的口子（tsc 参与 typecheck 与 build）。
  it("跨支载荷在类型层被拒（判别字段与载荷键绑定）", () => {
    const mislabeled = { productId: "trae_cn", workbuddy: wbSnapshot() } as const;
    // @ts-expect-error trae_cn 支只认 trae 载荷，不认 workbuddy
    const rejected: SettingsSnapshot = mislabeled;
    expect(rejected.productId).toBe("trae_cn");
  });

  // 契约：未登记产品 fail-closed——不抛错、返回空视图、空视图不冒充任一产品。
  // FIX-12b：页面不再伪造快照（未登记产品直接取 EMPTY_SETTINGS_VIEW），但 registry 的 default 分支
  // 仍要兜住「类型外产品」的旧调用点，故此处用 @ts-expect-error 在类型层构造非法快照——
  // 若哪天联合退化成宽类型，本断言会因「无错误可期」而自身报错，测试与 typecheck 双重拦截。
  it("未知产品 fail-closed 到空视图且不抛错", () => {
    const unknown: SettingsSnapshot = {
      // @ts-expect-error future_product 不在判别字段取值集合内（类型层不可构造，仅运行期兜底）
      productId: "future_product",
      trae: traeSnapshot(),
    };
    expect(() => settingsViewFor(unknown)).not.toThrow();
    expect(settingsViewFor(unknown)).toEqual(EMPTY_SETTINGS_VIEW);
    expect(EMPTY_SETTINGS_VIEW).toEqual({
      productId: "",
      header: { eyebrow: "偏好与安全", title: "设置", regionLabel: "设置", pageTitleAttr: "settings" },
      autoCheckin: null, backup: null,
      texts: { notificationPrefix: "", fallbackFailure: "自动签到设置保存失败。" },
      // FIX-13（M-7）：空视图同时标记 unsupportedProduct，页面据此出「该产品暂不支持」占位。
      unsupportedProduct: true,
    });
  });
});

describe("settingsReadGateFor 读取门（FIX-12：页面自持表迁入 registry）", () => {
  // 契约：已登记产品各读自己那一路，另一路恒 false（不发后台 IPC）。
  it("已登记产品返回各自读取门", () => {
    expect(settingsReadGateFor("trae_cn")).toEqual({ trae: true, workbuddy: false });
    expect(settingsReadGateFor("workbuddy")).toEqual({ trae: false, workbuddy: true });
  });

  // 契约：未登记产品两路都不读（fail-closed，不猜产品）。
  it("未知产品两路都不读", () => {
    expect(settingsReadGateFor("future_product")).toBe(NO_SETTINGS_READ_GATE);
    expect(settingsReadGateFor("")).toBe(NO_SETTINGS_READ_GATE);
    expect(settingsReadGateFor("future_product")).toEqual({ trae: false, workbuddy: false });
  });
});
