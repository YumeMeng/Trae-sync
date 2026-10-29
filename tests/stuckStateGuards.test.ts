import { describe, expect, it } from "vitest";
import { isStaleProgress, STALE_PROGRESS_MS } from "../src/features/accounts/components/useAccountBatchProgress";
import { readFileSync } from "node:fs";

/**
 * 2026-10-29 AUDIT-STATE 回归守卫。
 *
 * 审计发现 5 处状态会永久卡住，其中「批量进度跨链残留」是用户实测 bug 的直接成因，
 * 而我上一轮加的 isStaleProgress **零生产调用点**（只被测试引用），修复形同不存在。
 * 本文件同时验证：逻辑正确 + **真的接线了**（源码级检查，防止再次写而不用）。
 */

describe("批量进度陈旧判定", () => {
  it("新鲜进度不算陈旧", () => {
    const now = Date.now();
    expect(isStaleProgress({ completed: 1, total: 2, name: "账号", at: now }, now)).toBe(false);
  });

  it("超阈值算陈旧", () => {
    const now = Date.now();
    expect(isStaleProgress({ completed: 1, total: 2, name: "账号", at: now - STALE_PROGRESS_MS - 1 }, now)).toBe(true);
  });
});

describe("接线守卫（源码级，防止写而不用）", () => {
  it("useAccountBatchProgress 必须在生产代码里调用 isStaleProgress", () => {
    const src = readFileSync("src/features/accounts/components/useAccountBatchProgress.ts", "utf8");
    expect(src).toContain("isStaleProgress(entry, now)");
  });

  it("useHeaderBatchActions 收尾必须清全部链（不传 kind）", () => {
    const src = readFileSync("src/features/accounts/components/useHeaderBatchActions.ts", "utf8");
    // 健康检测内部会触发 credits 链事件，只清本条链会跨链残留并自锁。
    expect(src).toMatch(/resetProgress\(\);/);
  });

  it("签到批次必须用 busyRef 防重入（state 异步，同 tick 拦不住）", () => {
    const src = readFileSync("src/features/checkin/components/useCheckinRun.ts", "utf8");
    expect(src).toContain("busyRef.current");
    expect(src).toContain("CHECKIN_WATCHDOG_MS");
  });

  it("登录收尾必须有前端看门狗（后端 300s 之外再兜一层）", () => {
    // 2026-10-29：看门狗逻辑抽到 accountLoginSettle（hook 回到行数预算），
    // 断言落在实现文件而非 hook——防止「写而不用」的检查仍然有效。
    const src = readFileSync("src/features/accounts/accountLoginSettle.ts", "utf8");
    expect(src).toContain("COMPLETE_WATCHDOG_MS");
    expect(src).toContain("login_complete_timeout");
    expect(src).toContain("withWatchdog");
  });
});