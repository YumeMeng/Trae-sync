// 详情视图模型契约（P4c-8a）：六区装配顺序、能力裁剪、testid 逐字固定。
// 纯函数层直接喂快照（零 mock）；唯一渲染用例守「删除动作 id → 确认弹层 id」的对应关系。
import { createElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AccountDetailPage } from "../src/features/accounts/components/AccountDetailPage";
import { DetailDangerAction } from "../src/features/accounts/components/DetailDangerAction";
import { ACCOUNT_TEXTS, accountCapabilitiesFor, type AccountRowView, type DetailSectionView } from "../src/features/accounts/config";
import { buildDetailView, type DetailSnapshot } from "../src/features/accounts/detailView";
import type { CheckinOverviewEntryDto } from "../src/types/account_switch";
import type { WorkBuddyAccountEntryDto, WorkBuddyCheckinAccountStatusDto } from "../src/types/product";

const NOW = 1_700_000_000;
const SIX = ["basics", "credential", "checkin", "actions", "danger", "tech"] as const;
const sectionIds = (sections: readonly DetailSectionView[]) => sections.map((s) => s.id);
const fieldIds = (s: DetailSectionView) => s.fields.map((f) => f.id);
const actionIds = (s: DetailSectionView) => s.actions.map((a) => a.id);
const allIds = (sections: readonly DetailSectionView[]) => sections.flatMap((s) => [...fieldIds(s), ...actionIds(s)]);
const pick = (sections: readonly DetailSectionView[], id: DetailSectionView["id"]): DetailSectionView => {
  const found = sections.find((s) => s.id === id);
  if (found === undefined) throw new Error(`缺少分区 ${id}`);
  return found;
};
const ROW: AccountRowView = { id: "p1", displayName: "账号甲", subtitle: "", badges: [{ text: "已签", tone: "neutral" }], metrics: [], actions: [], archived: false, current: false };

function entry(overrides: Partial<CheckinOverviewEntryDto> = {}): CheckinOverviewEntryDto {
  return {
    profile_id: "p1", screen_name: "账号甲", account_id: "acc-1", created_at: "2026-08-01T00:00:00Z",
    last_verified_at: "2026-08-22T00:00:00Z", credits: null, credits_cached_at: null,
    usage_remaining_credits: 120, usage_cached_at: "2026-08-22T01:00:00Z", checked_in: true,
    access_token_expires_at_unix_seconds: NOW + 86400, refresh_token_expires_at_unix_seconds: NOW + 864000,
    device_tail: "8502", device_id: "dev-1", display_name: "备注甲", masked_mobile: "138****0000",
    mobile_full: null, auto_checkin_enabled: true, refresh_error_code: null, credential_legacy: false,
    last_attempt_outcome: null, last_attempt_date: null, ...overrides,
  };
}

const traeReal = (overrides: Partial<CheckinOverviewEntryDto> = {}): DetailSnapshot => ({
  productId: "trae_cn",
  trae: { face: "checkin", entry: entry(overrides), loginState: { profile_id: "p1", login_state: "logged_in", archive_available: false }, currentAccountStatus: "current", nowUnixSeconds: NOW },
});
const traePool = (isToolSelected: boolean): DetailSnapshot => ({
  productId: "trae_cn",
  trae: { face: "pool", toolSelectionBusy: false, account: { id: "p1", displayName: "账号甲", status: "active", lastVerifiedAt: null, isToolSelected } },
});
const overview: WorkBuddyCheckinAccountStatusDto = {
  profile_id: "wb-1", screen_name: "WB账号", today_checked_in: false, streak_days: 3, daily_credit: 10,
  total_credits: 120, credits_balance: 0, credits_total: 500, balance_error: null, checkin_dates: [], masked_phone: null, error: null,
};
const wbSnapshot = (overrides: Partial<WorkBuddyAccountEntryDto> = {}): DetailSnapshot => ({
  productId: "workbuddy",
  workbuddy: {
    account: {
      profile_id: "wb-1", account_id: "acc-wb-1", screen_name: "WB账号", domain: "workbuddy.example",
      access_token_expires_at_unix_seconds: NOW + 86400, refresh_token_expires_at_unix_seconds: NOW + 864000,
      minted_at_unix_seconds: NOW - 86400, last_updated_at_unix_seconds: NOW - 3600,
      display_name: "", archived: false, masked_phone: "133****1304", ...overrides,
    },
    overview, participating: true, isCurrentLogin: false, currentLoginKnown: true, nowUnixSeconds: NOW,
  },
});

describe("TRAE 真实总览详情", () => {
  // 契约：六区齐全且顺序固定 basics→credential→checkin→actions→danger→tech（旧 AccountDetail 顺序与标题）。
  it("六区齐全且顺序固定", () => {
    const view = buildDetailView({ productId: "trae_cn", row: ROW, snapshot: traeReal() });
    expect(sectionIds(view.sections)).toEqual([...SIX]);
    expect(view.sections.map((s) => s.title)).toEqual(["基础信息", "登录健康度", "自动签到", "操作", ACCOUNT_TEXTS.dangerHeading, "技术细节"]);
    expect(view.header.title).toBe("备注甲");
    expect(pick(view.sections, "danger").hint).toBe(ACCOUNT_TEXTS.dangerHintTrae);
    expect(pick(view.sections, "credential").hint).not.toBeNull();
  });

  // 契约：字段/动作 id 逐字沿用旧 testid 且顺序即渲染顺序；手机补录随 mobileBackfill=true 出现。
  it("字段与动作 id 逐字固定", () => {
    const view = buildDetailView({ productId: "trae_cn", row: ROW, snapshot: traeReal() });
    expect(fieldIds(pick(view.sections, "basics"))).toEqual([
      "account-detail-alias", "account-detail-login-status", "account-detail-current-account", "account-detail-verified",
      "account-detail-mobile", "account-detail-mobile-hint", "account-detail-usage", "account-detail-refresh-status",
      "account-detail-checked-in", "account-detail-created-at", "account-detail-device-tail",
    ]);
    expect(actionIds(pick(view.sections, "basics"))).toEqual(["account-detail-alias-save", "account-detail-mobile-save"]);
    expect(actionIds(pick(view.sections, "actions"))).toEqual([
      "account-detail-refresh-credentials", "account-detail-refresh-credits", "account-detail-checkin", "account-detail-relogin", "account-detail-reset-device",
    ]);
    expect(fieldIds(pick(view.sections, "tech"))).toEqual(["account-detail-tech-profile", "account-detail-tech-account", "account-detail-tech-device"]);
    const checkin = pick(view.sections, "actions").actions.find((a) => a.id === "account-detail-checkin");
    expect(checkin?.label).toBe("今日已签到");
    expect(checkin?.disabled?.reason).toBe("今日已签到（缓存确认），无需重复领取");
  });
});

describe("TRAE 适配器池详情", () => {
  // 契约：池面只有 basics/actions/tech 三区（旧 AdapterAccountDetail 无凭据/签到/危险区，不许硬凑六区）。
  it("只产出三区，不含 credential/checkin/danger", () => {
    const view = buildDetailView({ productId: "trae_cn", row: ROW, snapshot: traePool(false) });
    expect(sectionIds(view.sections)).toEqual(["basics", "actions", "tech"]);
    expect(fieldIds(pick(view.sections, "basics"))).toEqual(["adapter-account-detail-status", "adapter-account-detail-current", "adapter-account-detail-verified"]);
    expect(fieldIds(pick(view.sections, "tech"))).toEqual(["adapter-account-detail-tech-id"]);
    expect(actionIds(pick(view.sections, "actions"))).toEqual(["adapter-account-detail-tool-select"]);
  });

  // 契约：工具内已选时操作区整区不出现（toolSelection 能力 + 选中态双门禁，缺省不占位）。
  it("工具内已选则无操作区", () => {
    expect(sectionIds(buildDetailView({ productId: "trae_cn", row: ROW, snapshot: traePool(true) }).sections)).toEqual(["basics", "tech"]);
  });
});

describe("WorkBuddy 详情", () => {
  // 契约：WB 六区齐全；devices=false 时全视图零设备相关字段/动作（设备只在页面插槽，builder 不臆造）。
  it("六区齐全且零设备相关动作", () => {
    const view = buildDetailView({ productId: "workbuddy", row: ROW, snapshot: wbSnapshot() });
    expect(sectionIds(view.sections)).toEqual([...SIX]);
    expect(view.sections.map((s) => s.title)).toEqual(["基础信息", "凭据健康度", "签到与积分", "档案管理", ACCOUNT_TEXTS.dangerHeading, "技术细节"]);
    expect(allIds(view.sections).filter((id) => id.includes("device"))).toEqual([]);
    expect(accountCapabilitiesFor("workbuddy").devices).toBe(false);
    // 对照：TRAE devices=true → 重置签到设备动作在操作区。
    const trae = buildDetailView({ productId: "trae_cn", row: ROW, snapshot: traeReal() });
    expect(actionIds(pick(trae.sections, "actions"))).toContain("account-detail-reset-device");
  });

  // 契约（P1-5）：WB 详情凭据健康度区出现单账号「刷新登录凭据」动作，testid 逐字固定；
  // 非当前登录账号给禁用原因（命令只刷当前登录账号，不给点了必然刷错号的按钮）。
  it("凭据健康度区出现单账号刷新动作，非当前账号给禁用原因", () => {
    // 只替换 WB 数据面的两个判定字段：快照其余字段与既有构造同源。
    const wb = (isCurrentLogin: boolean, currentLoginKnown: boolean): DetailSnapshot => {
      const base = wbSnapshot() as Extract<DetailSnapshot, { productId: "workbuddy" }>;
      return { productId: "workbuddy", workbuddy: { ...base.workbuddy, isCurrentLogin, currentLoginKnown } };
    };
    const current = buildDetailView({ productId: "workbuddy", row: ROW, snapshot: wb(true, true) });
    const currentAction = pick(current.sections, "credential").actions[0];
    expect(currentAction.id).toBe("workbuddy-detail-refresh-credentials");
    expect(currentAction.label).toBe("刷新登录凭据");
    expect(currentAction.disabled?.reason).toBeUndefined();

    const other = buildDetailView({ productId: "workbuddy", row: ROW, snapshot: wb(false, true) });
    const otherSection = pick(other.sections, "credential");
    expect(actionIds(otherSection)).toEqual(["workbuddy-detail-refresh-credentials"]);
    expect(otherSection.actions[0].disabled?.reason).toBe("该账号不是 WorkBuddy 当前登录的账号，无法在这里刷新它的凭据");
    expect(otherSection.hint).toContain("只支持刷新当前登录的这个账号");

    // 当前登录账号是否已知为 false（health 读不到）时不禁用：不臆测「不是当前账号」。
    const unknown = buildDetailView({ productId: "workbuddy", row: ROW, snapshot: wb(false, false) });
    expect(pick(unknown.sections, "credential").actions[0].disabled?.reason).toBeUndefined();
  });

  // 契约：签到与积分区字段顺序固定 + 余额 0 照实显示（0 不是「未获取」）。
  it("签到与积分区字段逐字且余额 0 照实", () => {
    const checkin = pick(buildDetailView({ productId: "workbuddy", row: ROW, snapshot: wbSnapshot() }).sections, "checkin");
    expect(fieldIds(checkin)).toEqual([
      "workbuddy-detail-credits", "workbuddy-detail-accumulated", "workbuddy-detail-streak", "workbuddy-detail-today", "workbuddy-detail-participation-toggle",
    ]);
    expect(checkin.fields.map((f) => f.value)).toEqual(["0", "120", "3", "未签到", "参与每日自动签到"]);
  });

  /**
   * WB-ALIGN（WB 缺但 TRAE 有）：详情内「刷新额度 / 立即签到」两动作。
   * 此前 WB 详情签到区 actions 恒空数组、只留一句「签到动作在「签到」页」——
   * 对照 TRAE 的 account-detail-refresh-credits / account-detail-checkin，属纯接线缺口。
   */
  it("签到与积分区出现刷新额度与立即签到（对齐 TRAE 详情两动作）", () => {
    const checkin = pick(buildDetailView({ productId: "workbuddy", row: ROW, snapshot: wbSnapshot() }).sections, "checkin");
    expect(actionIds(checkin)).toEqual(["workbuddy-detail-refresh-credits", "workbuddy-detail-checkin"]);
    const run = checkin.actions.find((a) => a.id === "workbuddy-detail-checkin");
    expect(run?.label).toBe("立即签到");
    expect(run?.disabled).toBeUndefined();
  });

  // 今日已签：按钮改成「今日已签到」并给禁用原因——与 TRAE 侧同一套口径（缓存确认，不重复领取）。
  it("今日已签时立即签到按钮改文案并给禁用原因", () => {
    const signed = { ...overview, today_checked_in: true };
    const base = wbSnapshot() as Extract<DetailSnapshot, { productId: "workbuddy" }>;
    const checkin = pick(buildDetailView({ productId: "workbuddy", row: ROW,
      snapshot: { productId: "workbuddy", workbuddy: { ...base.workbuddy, overview: signed } } }).sections, "checkin");
    const run = checkin.actions.find((a) => a.id === "workbuddy-detail-checkin");
    expect(run?.label).toBe("今日已签到");
    expect(run?.disabled?.reason).toBe("今日已签到（缓存确认），无需重复领取");
  });

  // 副本发现账号（未入池、无可用令牌）：两动作都不出——不给点了必然报错的按钮。
  it("副本发现账号不出刷新额度与立即签到", () => {
    const view = buildDetailView({ productId: "workbuddy", row: ROW,
      snapshot: wbSnapshot({ discovered_from: "session-copy" }) });
    expect(allIds(view.sections).filter((id) => id === "workbuddy-detail-checkin" || id === "workbuddy-detail-refresh-credits")).toEqual([]);
  });
});

describe("能力裁剪", () => {
  // 契约：mobileBackfill=false（WB）时手机补录字段与保存动作整组不出现；TRAE 有该能力则出现。
  it("mobileBackfill=false 无手机补录字段与动作", () => {
    const wb = buildDetailView({ productId: "workbuddy", row: ROW, snapshot: wbSnapshot() });
    expect(allIds(wb.sections).filter((id) => id.includes("mobile"))).toEqual([]);
    const trae = buildDetailView({ productId: "trae_cn", row: ROW, snapshot: traeReal() });
    expect(actionIds(pick(trae.sections, "basics"))).toContain("account-detail-mobile-save");
    expect(accountCapabilitiesFor("workbuddy").mobileBackfill).toBe(false);
  });

  // 契约：archiveTag=true 时归档字段进档案管理区，且行徽章（已归档）原样进详情页头。
  it("archiveTag=true 时归档字段与行徽章同源", () => {
    const row: AccountRowView = { ...ROW, archived: true, badges: [{ text: "已归档", tone: "neutral" }] };
    const view = buildDetailView({ productId: "workbuddy", row, snapshot: wbSnapshot({ archived: true }) });
    const actions = pick(view.sections, "actions");
    expect(fieldIds(actions)).toEqual(["workbuddy-detail-alias", "workbuddy-detail-archived-toggle"]);
    expect(actions.fields[1].value).toBe("已归档");
    expect(view.header.badges.map((b) => b.text)).toEqual(["已归档"]);
    expect(actionIds(actions)).toEqual(["workbuddy-detail-alias-save"]);
  });
});

describe("危险动作与确认弹层 testid 契约", () => {
  // 契约：DetailDangerAction 把 action.id 原样透传为弹层容器 testid，取消/确认按钮追加 -cancel/-confirm；
  // 故容器 testid 与按钮同值（不是 id + "-dialog"），两产品删除动作 id 分别固定。
  it("删除动作 id 与弹层 testid 对应关系", () => {
    const danger = pick(buildDetailView({ productId: "trae_cn", row: ROW, snapshot: traeReal() }).sections, "danger");
    expect(actionIds(danger)).toEqual(["account-detail-remove"]);
    expect(danger.actions[0].label).toBe("删除账号");
    expect(danger.actions[0].kind).toBe("danger");
    render(createElement(DetailDangerAction, { action: danger.actions[0], hint: danger.hint, busy: false, onAction: () => undefined }));
    fireEvent.click(screen.getByTestId("account-detail-remove"));
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("data-testid")).toBe("account-detail-remove");
    expect(dialog.textContent).toContain("删除账号");
    expect(screen.getByTestId("account-detail-remove-cancel")).toBeInTheDocument();
    expect(screen.getByTestId("account-detail-remove-confirm").tagName).toBe("BUTTON");
    expect(actionIds(pick(buildDetailView({ productId: "workbuddy", row: ROW, snapshot: wbSnapshot() }).sections, "danger"))).toEqual(["workbuddy-detail-purge"]);
  });
});
describe("详情页标题渲染（FIX-4）", () => {
  // 契约：SectionHeader 的 className 落在 h2 本身且不额外包 div —— 标题必须是
  // section 的直接子级，旧 .account-detail__section > h2 与危险区红色语义才不失效。
  it("六区标题全部渲染且为 section 直系 h2，危险区标题带 danger 类", () => {
    const view = buildDetailView({ productId: "trae_cn", row: ROW, snapshot: traeReal() });
    const { container } = render(
      createElement(AccountDetailPage, { view, onBack: () => undefined, onAction: () => undefined }),
    );
    // 六区标题存在（tech 区标题在 summary 里，故只断言其余五区的 h2 文案）。
    const headings = Array.from(container.querySelectorAll(".account-detail__section > h2"));
    expect(headings.map((h) => h.textContent)).toEqual([
      "基础信息", "登录健康度", "自动签到", "操作", ACCOUNT_TEXTS.dangerHeading,
    ]);
    // 直系：每个 h2 的父节点就是 section（中间没有包装 div）。
    for (const heading of headings) {
      expect(heading.parentElement?.className).toContain("account-detail__section");
    }
    // 第六区（技术细节）标题在折叠摘要里，同样在册。
    expect(container.querySelector(".account-detail__tech > summary")?.textContent).toBe("技术细节");
    // 危险区：h2 带显式 danger 类（红色语义由该类承担，不再依赖层级选择器）。
    const dangerHeading = container.querySelector(".account-detail__section--danger > h2");
    expect(dangerHeading).not.toBeNull();
    expect(dangerHeading?.className).toBe("account-detail__section-heading--danger");
  });
});