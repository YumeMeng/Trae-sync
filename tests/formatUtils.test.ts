import { describe, expect, it } from "vitest";
import { fillTemplate, formatCredits, formatCreditsPrecise } from "../src/utils/format";

// FIX-15a：utils/format 是积分格式化与占位符填充的唯一实现。
// 本用例的期望值逐条来自合并前的对照证据（5 份 / 3 份旧实现的同输入同输出），
// 目的是一旦有人改动舍入口径或缺键处理，测试立刻变红。

describe("formatCredits（保留 1 位小数，整数不带小数点）", () => {
  it.each([
    [0, "0"],
    [7, "7"],
    [1.04, "1"],
    [1.05, "1.1"],
    [1.15, "1.2"],
    [1.25, "1.3"],
    [2.5, "2.5"],
    [12.345, "12.3"],
    [999.95, "1000"],
    [123456.789, "123456.8"],
    [-1.25, "-1.2"],
    [-2.5, "-2.5"],
    [0.1 + 0.2, "0.3"],
  ])("formatCredits(%s) === %s", (input, expected) => {
    expect(formatCredits(input as number)).toBe(expected);
  });

  it("非有限值原样交给 String（与旧实现一致，不做兜底改写）", () => {
    expect(formatCredits(Number.NaN)).toBe("NaN");
    expect(formatCredits(Number.POSITIVE_INFINITY)).toBe("Infinity");
    expect(formatCredits(Number.NEGATIVE_INFINITY)).toBe("-Infinity");
  });
});

describe("fillTemplate（{name} 占位替换，缺键保留原样）", () => {
  it("替换全部出现次数", () => {
    expect(fillTemplate("{a}{b}{a}", { a: "A", b: 2 })).toBe("A2A");
  });

  it("缺键保留占位符原文，不吞不空", () => {
    expect(fillTemplate("{missing} 缺键", { other: 1 })).toBe("{missing} 缺键");
  });

  it("键判定用 in（原型链键也命中，逐字保留旧行为）", () => {
    expect(fillTemplate("{toString}", {})).toBe("function toString() { [native code] }");
  });

  it("非 {name} 词字符形态（空格 / 连字符 / 中文）不匹配，原样保留", () => {
    expect(fillTemplate("{ name }", { name: "x" })).toBe("{ name }");
    expect(fillTemplate("{a-b}", { "a-b": "x" })).toBe("{a-b}");
    expect(fillTemplate("{中文}", { 中文: "x" })).toBe("{中文}");
  });

  it("无占位符与空模板原样返回", () => {
    expect(fillTemplate("无占位符", {})).toBe("无占位符");
    expect(fillTemplate("", {})).toBe("");
  });

  it("值经 String 转换（数字/布尔/null 均有确定输出）", () => {
    expect(fillTemplate("{count} 个会话", { count: 0 })).toBe("0 个会话");
    expect(fillTemplate("{v}", { v: null as unknown as string })).toBe("null");
    expect(fillTemplate("{v}", { v: true as unknown as string })).toBe("true");
  });
});

describe("formatCreditsPrecise（WB 余额 2 位小数口径）", () => {
  it("保留 2 位小数（官方客户端 toFixed(2) 口径）", () => {
    expect(formatCreditsPrecise(2103.03000072)).toBe("2103.03");
    expect(formatCreditsPrecise(1216.07000139)).toBe("1216.07");
    expect(formatCreditsPrecise(0.005)).toBe("0.01");
  });

  it("整数不带小数点", () => {
    expect(formatCreditsPrecise(100)).toBe("100");
    expect(formatCreditsPrecise(2103)).toBe("2103");
  });

  it("与 TRAE 的 1 位口径在边界值上确实不同（防止误合并回一个函数）", () => {
    // 1.05：1 位 → "1.1"，2 位 → "1.05"
    expect(formatCredits(1.05)).toBe("1.1");
    expect(formatCreditsPrecise(1.05)).toBe("1.05");
    // 2103.03：1 位会丢成 "2103"，2 位才是 "2103.03"
    expect(formatCredits(2103.03)).toBe("2103");
    expect(formatCreditsPrecise(2103.03)).toBe("2103.03");
  });
});
