// 公共格式化工具（FIX-15a）：积分数值与文案占位符的唯一实现。
// 合并前已用 31 + 21 组输入逐字对照 5 份 / 3 份旧实现，输出全等（证据见 .scratch/cmdr/FIX15a-report.md）。

/** 积分数值：保留 1 位小数，整数不带小数点（Math.round 半值向 +∞ 舍入，与旧实现逐字等价）。 */
export function formatCredits(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * 文案占位符填充：只替换 {\w+} 形式的键。
 * 缺键保留原样（不吞占位符）；键判定用 `in`，因此原型链上的键（如 {toString}）也会被取到——
 * 这是旧三份实现的既有行为，逐字保留。
 */
export function fillTemplate(
  template: string,
  values: Readonly<Record<string, string | number>>,
): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in values ? String(values[key]) : match,
  );
}
