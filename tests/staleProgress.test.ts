import { describe, expect, it } from "vitest";
import { isStaleProgress, STALE_PROGRESS_MS } from "../src/features/accounts/components/useAccountBatchProgress";

/**
 * 2026-10-29 用户报：TRAE 账号页「健康检测 / 刷新额度」点击后按钮灰掉不再恢复。
 *
 * 根因：进度事件由后端批处理发出；若命令从别的入口触发或后端中途退出，
 * 本页收不到收尾信号 → progress 永久残留 → builder 的 wait 判定恒为真。
 * 修复：进度带时间戳，超过 STALE_PROGRESS_MS 未更新即视为无进度。
 */

describe("批量进度陈旧判定", () => {
  it("刚更新的进度不算陈旧", () => {
    const now = Date.now();
    expect(isStaleProgress({ completed: 1, total: 2, name: "账号", at: now }, now)).toBe(false);
  });

  it("超过阈值未更新的进度算陈旧（按钮必须恢复可用）", () => {
    const now = Date.now();
    const old = now - STALE_PROGRESS_MS - 1000;
    expect(isStaleProgress({ completed: 1, total: 2, name: "账号", at: old }, now)).toBe(true);
  });

  it("无进度不算陈旧（缺省即可用）", () => {
    expect(isStaleProgress(undefined, Date.now())).toBe(false);
  });

  it("阈值是 5 分钟（批处理不会静默超过这个时长）", () => {
    expect(STALE_PROGRESS_MS).toBe(5 * 60 * 1000);
  });
});