// 公共格式化工具（FIX-15a）：积分数值与文案占位符的唯一实现。
// 合并前已用 31 + 21 组输入逐字对照 5 份 / 3 份旧实现，输出全等（证据见 .scratch/cmdr/FIX15a-report.md）。

/**
 * 积分数值（**1 位小数**，整数不带小数点）：TRAE 侧口径。
 *
 * TRAE 的额度/积分是本地整数统计，历史实现（旧 5 份逐字对照）就是 1 位；
 * 保持不动，避免改变 TRAE 现有显示。WB 的余额走 {@link formatCreditsPrecise}。
 */
export function formatCredits(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * 积分数值（**2 位小数**，整数不带小数点）：WB 余额口径。
 *
 * 2026-10-28 复核：官方客户端用 `Number(v)` 解析容量（完整小数，不四舍五入），
 * 显示侧大量使用 `toFixed(2)`（119 处）。WB 余额是 2103.03000072 这类值，
 * 用 1 位小数会显示成 2103.0，与客户端不一致。整数仍不带小数点。
 */
export function formatCreditsPrecise(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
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
