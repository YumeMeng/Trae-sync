// 登记表契约（P4d-3/4 + FIX-15b）：productId → builder 查表分发；未登记产品 fail-closed 到空视图。
// FIX-15b：`payloadOf` 双强转删除后分发按判别字段穷举收窄——跨支载荷（判别字段与载荷键不匹配）在类型层即被拒。
import { describe, expect, it } from "vitest";
import { EMPTY_ENVIRONMENT_VIEW, environmentViewFor, type EnvironmentSnapshot } from "../src/features/environment/registry";
import type { TraeEnvironmentSnapshot } from "../src/features/environment/traeEnvironment";
import type { WorkBuddyEnvironmentSnapshot } from "../src/features/environment/workbuddyEnvironment";

/** TRAE 环境快照最小可读形态：主库卡常驻（state 全 null 即「未读到」）。 */
function traeSnapshot(overrides: Partial<TraeEnvironmentSnapshot> = {}): TraeEnvironmentSnapshot {
  return {
    state: null, checkup: null, selfCheck: null, environments: null, secondaryCheckups: {},
    busy: { launching: false, launchingEnvId: null, closingEnvId: null, repairing: false, capturing: false },
    canOpenLibraryDetail: false, captureNotice: null, ...overrides,
  };
}

/** WB 环境快照最小可读形态：health 未读到即无主卡（WB 无启停/体检）。 */
function wbSnapshot(overrides: Partial<WorkBuddyEnvironmentSnapshot> = {}): WorkBuddyEnvironmentSnapshot {
  return { sessionHealth: null, deepHealth: null, probe: null, checking: false, loading: false, error: null, ...overrides };
}

describe("environmentViewFor 产品登记表", () => {
  // 契约：两支各能构造并分发到自己的 builder——载荷直接读同名键，不经字符串查表。
  it("trae_cn 支产出 TRAE 环境视图（主库卡常驻、无 WB 扩展块）", () => {
    const view = environmentViewFor({ productId: "trae_cn", trae: traeSnapshot() });
    expect(view.productId).toBe("trae_cn");
    expect(view.master?.id).toBe("master");
    expect("workbuddy" in view).toBe(false);
  });

  it("workbuddy 支产出 WB 环境视图（无主卡、带 WB 扩展块）", () => {
    const view = environmentViewFor({ productId: "workbuddy", workbuddy: wbSnapshot() });
    expect(view.productId).toBe("workbuddy");
    expect(view.master).toBeNull(); // health 未读到即无主卡
    expect("workbuddy" in view).toBe(true);
  });

  // 契约（类型层）：trae_cn 支带 workbuddy 载荷在编译期即被拒——旧 payloadOf 的字符串键绕过点。
  it("跨支载荷在类型层被拒（判别字段与载荷键绑定）", () => {
    const mislabeled = { productId: "trae_cn", workbuddy: wbSnapshot() } as const;
    // @ts-expect-error trae_cn 支只认 trae 载荷，不认 workbuddy
    const rejected: EnvironmentSnapshot = mislabeled;
    expect(rejected.productId).toBe("trae_cn");
  });

  // 契约：未登记产品 fail-closed——空视图、不抛错、不套用任一产品的卡片语义。
  it("未知产品返回空视图且不抛错", () => {
    const unknown: EnvironmentSnapshot = {
      // @ts-expect-error future_product 不在判别字段取值集合内（类型层不可构造，仅运行期兜底）
      productId: "future_product",
      trae: traeSnapshot(),
    };
    expect(() => environmentViewFor(unknown)).not.toThrow();
    expect(environmentViewFor(unknown)).toEqual(EMPTY_ENVIRONMENT_VIEW);
    expect(EMPTY_ENVIRONMENT_VIEW.unsupportedProduct).toBe(true);
    expect(EMPTY_ENVIRONMENT_VIEW.master).toBeNull();
    expect(EMPTY_ENVIRONMENT_VIEW.checkup).toBeNull();
  });
});
