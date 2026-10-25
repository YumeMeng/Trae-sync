import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Badge, type BadgeTone } from "../src/ui/Badge";
import { SectionHeader } from "../src/ui/SectionHeader";
import { Stat } from "../src/ui/Stat";
import { StatStrip } from "../src/ui/StatStrip";
import { EmptyState } from "../src/components/shared/EmptyState";

// ============================================================================
// FIX-6：ui 原子样式归属断言（Standards blocker S-2）
//
// 现象：src/ui/EmptyState 及其 .ui-empty / .ui-stat / .ui-section-header 在
// src/styles 四层里 0 命中 → 签到页加载态与空态裸渲染。
//
// 本文件做两件事：
//   1) 静态断言「原子输出的每个类名在 CSS 里真有规则」——jsdom 不应用外部 CSS，
//      所以用读取生产样式表 + 选择器命中的方式等价验证（与 uiDesignTokens.test.ts 同法）；
//   2) 渲染断言：真实组件渲染出的类名必须落在命中集合内，且不得再输出孤儿默认类名。
// ============================================================================

/** 收集 src/styles 下全部层（L1-L4）与聚合入口里出现过的类名选择器。 */
function cssClassTokens(): Set<string> {
  const tokens = new Set<string>();
  const files = ["src/styles.css"];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.name.endsWith(".css")) files.push(child);
    }
  };
  walk("src/styles");

  for (const file of files) {
    const source = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    // 只取选择器位置的类名：行首/逗号/花括号/空白之后出现的 .class
    for (const match of source.matchAll(/(?:^|[,{}\s])\.([A-Za-z0-9_-]+)/gm)) {
      tokens.add(match[1]);
    }
  }
  return tokens;
}

const CSS_CLASSES = cssClassTokens();

/** 断言给定类名全部在样式表里有规则；返回缺失清单便于失败时定位。 */
function expectStyled(classes: ReadonlyArray<string | undefined | null>) {
  const missing = classes.filter((name): name is string => Boolean(name)).filter(
    (name) => !CSS_CLASSES.has(name),
  );
  expect(missing).toEqual([]);
}

describe("ui 原子输出的类名必须在 CSS 中存在（FIX-6）", () => {
  // FIX-19：增加 ok（绿）语义档；五档都必须落在既有 status-badge 家族里。
  it("Badge 五档复用既有 status-badge 家族", () => {
    const tones: BadgeTone[] = ["neutral", "ok", "warn", "danger", "accent"];
    for (const tone of tones) {
      const { unmount } = render(<Badge tone={tone}>待处理</Badge>);
      const badge = screen.getByText("待处理");
      expectStyled(badge.className.split(/\s+/));
      unmount();
    }
  });

  it("SectionHeader 带右侧动作时产生的包裹层有规则", () => {
    render(
      <SectionHeader
        title="签到"
        action={<button type="button">刷新</button>}
        testId="section-with-action"
      />,
    );
    const wrapper = screen.getByTestId("section-with-action");
    expect(wrapper).toHaveClass("ui-section-header");
    expectStyled(["ui-section-header"]);
  });

  it("共享 EmptyState 家族（含 panel 修饰）全部有规则", () => {
    render(
      <EmptyState
        panel
        icon={<span>i</span>}
        title="暂无对话"
        description="到环境页启动主库"
        action={<button type="button">去环境页</button>}
        testId="empty-state-panel"
      />,
    );
    const root = screen.getByTestId("empty-state-panel");
    expect(root).toHaveClass("empty-state", "empty-state--panel");
    expectStyled([
      "empty-state",
      "empty-state--panel",
      "empty-state__icon",
      "empty-state__title",
      "empty-state__desc",
      "empty-state__action",
    ]);
  });
});

describe("ui 原子不再输出无样式的默认类名（FIX-6 回归守卫）", () => {
  // 关键点：Stat / StatStrip 的样式钩子由调用方按域传入。历史上它们有
  // .ui-stat / .ui-stat-strip 默认值，而 CSS 里从未写过这些类——默认值即裸渲染。
  // 现在把钩子改成必传，这里守住「渲染结果只含调用方给的类名」。
  const HOOKS = {
    root: "overview-stat",
    value: "overview-stat__value",
    label: "overview-stat__label",
    note: "overview-stat__note",
  } as const;

  it("Stat 只输出调用方钩子，异常态后缀挂在根类上", () => {
    const { unmount } = render(
      <Stat value="12" label="对话" note="1/2 账号已获取" classes={HOOKS} testId="stat-normal" />,
    );
    expect(screen.getByTestId("stat-normal").className).toBe("overview-stat");
    expect(document.querySelector(".ui-stat")).toBeNull();
    unmount();

    render(<Stat value="—" label="积分" tone="warn" classes={HOOKS} testId="stat-warn" />);
    expect(screen.getByTestId("stat-warn").className).toBe("overview-stat overview-stat--warn");
    expect(document.querySelector(".ui-stat--warn")).toBeNull();
  });

  it("StatStrip 只输出调用方栅格钩子", () => {
    render(
      <StatStrip className="overview-page__stats" label="摘要">
        <Stat value="1" label="对话" classes={HOOKS} />
      </StatStrip>,
    );
    const group = screen.getByRole("group", { name: "摘要" });
    expect(group.className).toBe("overview-page__stats");
    expect(document.querySelector(".ui-stat-strip")).toBeNull();
    expectStyled(["overview-page__stats", "overview-stat"]);
  });

  it("src/ui 下不再存在第二套 EmptyState 实现", () => {
    // 二选一已定：删除 src/ui/EmptyState，统一到 components/shared/EmptyState。
    // 类名侧的证据是 .ui-empty 家族不该再出现在任何样式或源码里。
    expect(CSS_CLASSES.has("ui-empty")).toBe(false);
    expect(CSS_CLASSES.has("ui-stat")).toBe(false);
    expect(CSS_CLASSES.has("ui-stat-strip")).toBe(false);
  });
});
