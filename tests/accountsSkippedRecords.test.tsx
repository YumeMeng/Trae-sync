import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { buildWorkBuddyAccountsView } from "../src/features/accounts/workbuddyAccounts";
import { SkippedRecordsNotice } from "../src/features/accounts/SkippedRecordsNotice";
import type { WorkBuddyAccountsSnapshot } from "../src/features/accounts/workbuddyAccounts";

/**
 * FIX-POOL-BAD：池容器里读不出来的记录必须能被界面看见。
 *
 * 现场证据：真实池目录 3 个 .wbsess 其中 1 个是 0 字节空文件，旧实现用
 * `if let Ok(record)` 静默跳过 → 界面只显示 2 个账号，用户不知道第 3 个存在。
 */

const EMPTY_BUSY = { project: false, traeCn: false, cwd: false } as never;

function snapshot(over: Partial<WorkBuddyAccountsSnapshot>): WorkBuddyAccountsSnapshot {
  return {
    sessionHealth: null, pool: [], checkinOverview: [], participation: [],
    filter: "all", sort: "added", busy: EMPTY_BUSY, nowUnixSeconds: 1_700_000_000,
    ...over,
  } as WorkBuddyAccountsSnapshot;
}

describe("FIX-POOL-BAD 被跳过的池记录", () => {
  it("没有坏记录时提示为 null（不打扰）", () => {
    expect(buildWorkBuddyAccountsView(snapshot({})).skippedRecords).toBeNull();
  });

  it("有坏记录时给出数量、文件名与锚点", () => {
    const view = buildWorkBuddyAccountsView(snapshot({
      skippedRecords: [{ file_name: "wb-11e1dfbf.wbsess", reason: "empty" }],
    }));
    expect(view.skippedRecords).not.toBeNull();
    expect(view.skippedRecords?.count).toBe(1);
    expect(view.skippedRecords?.fileNames).toEqual(["wb-11e1dfbf.wbsess"]);
    expect(view.skippedRecords?.testId).toBe("account-center__skipped-records");
    expect(view.skippedRecords?.title).toContain("1 个账号记录无法读取");
  });

  it("坏记录不进账号列表（它不是账号）", () => {
    const view = buildWorkBuddyAccountsView(snapshot({
      pool: [], skippedRecords: [{ file_name: "bad.wbsess", reason: "empty" }],
    }));
    expect(view.rows).toHaveLength(0);
    expect(view.totalCount).toBe(0);
  });

  it("提示文案说明文件不会被自动删除（可能是恢复材料）", () => {
    const view = buildWorkBuddyAccountsView(snapshot({
      skippedRecords: [{ file_name: "bad.wbsess", reason: "unparsable" }],
    }));
    expect(view.skippedRecords?.description).toContain("不会被自动删除");
  });

  it("渲染后提示可见且列出文件名", () => {
    const view = buildWorkBuddyAccountsView(snapshot({
      skippedRecords: [{ file_name: "wb-11e1dfbf.wbsess", reason: "empty" }],
    }));
    render(<SkippedRecordsNotice view={view.skippedRecords!} />);
    expect(screen.getByTestId("account-center__skipped-records")).toBeTruthy();
    expect(screen.getByText(/wb-11e1dfbf\.wbsess/)).toBeTruthy();
  });
});
