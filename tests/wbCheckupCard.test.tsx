// 任务 3（P2-345 / WB-AUDIT-B §二.6）：WbCheckupCard 归并入口必须消费 builder 产出的
// mergeEntries[].disabledReason——此前只渲染 candidates，归并进行中按钮不转禁用、
// 也没有悬浮说明。本文件锁住「有 disabledReason → 按钮禁用且带 title」与「无理由 → 可点且 title 取 hint」。
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { WbCheckupCard } from "../src/features/library/components/WbCheckupCard";
import { buildWorkBuddyLibraryView } from "../src/features/library/workbuddyLibrary";
import type { WorkBuddyLibrarySnapshot } from "../src/features/library/workbuddyLibrary";
import type { CheckupView } from "../src/features/library/config";

const NOW = new Date(0);
/** 体检报告夹具：一组 cwd 归并候选（转义目录名，canonical 在前）。 */
const CHECKUP = {
  orphan_body_files: ["a.jsonl"], missing_body_count: 0, missing_body_samples: [],
  soft_deleted_session_count: 0, foreign_dirs: [],
  cwd_merge_candidates: [["d--work-proj-a", "d--work-proj-a-v2"]],
};
function snapshot(overrides: Partial<WorkBuddyLibrarySnapshot> = {}): WorkBuddyLibrarySnapshot {
  return {
    stats: null, groups: [], accounts: [], uidFilter: "", includeDeleted: false, selectedIds: [], searchText: "",
    loading: false, writeBusy: false, mergeBusy: false, loadError: null,
    checkup: CHECKUP, checking: false, openSessionId: null, messages: null, messagesLoading: false, loadingOlder: false,
    now: NOW, ...overrides,
  };
}
/** builder 产出的体检视图（mergeEntries 在此，disabledReason 由 mergeBusy 决定）。 */
const viewOf = (mergeBusy: boolean): CheckupView => {
  const checkup = buildWorkBuddyLibraryView(snapshot({ mergeBusy })).checkup;
  if (checkup === null) throw new Error("WB 能力表应产出体检卡");
  return checkup;
};

describe("WbCheckupCard 归并入口：disabledReason 生效", () => {
  it("归并进行中（disabledReason 非空）→ 按钮禁用且 title 给理由", () => {
    const onAction = vi.fn();
    render(<WbCheckupCard view={viewOf(true)} onAction={onAction} />);
    const merge = screen.getByTestId("workbuddy-library-merge-2");
    expect(merge).toBeDisabled();
    expect(merge).toHaveAttribute("title", "归并中…");
    // 禁用按钮点击不派发动作（不是靠 onClick 内部再判）。
    fireEvent.click(merge);
    expect(onAction).not.toHaveBeenCalled();
  });
  it("空闲时按钮可点，title 取 hint（变体目录数量说明）", () => {
    const onAction = vi.fn();
    render(<WbCheckupCard view={viewOf(false)} onAction={onAction} />);
    const merge = screen.getByTestId("workbuddy-library-merge-2");
    expect(merge).toBeEnabled();
    expect(merge).toHaveAttribute("title", "把 1 个变体目录归并到 d--work-proj-a");
    fireEvent.click(merge);
    expect(onAction).toHaveBeenCalledWith("merge-d--work-proj-a");
  });
  it("体检按钮的 disabledReason 同样落到 disabled + title（与其它按钮同口径）", () => {
    const checkup = viewOf(false);
    const busyView: CheckupView = { ...checkup, action: { ...checkup.action, disabledReason: "体检中…" } };
    render(<WbCheckupCard view={busyView} onAction={() => undefined} />);
    const run = screen.getByTestId("workbuddy-library-checkup-button");
    expect(run).toBeDisabled();
    expect(run).toHaveAttribute("title", "体检中…");
  });
  it("视图未给 mergeEntries 时按 candidates 派生（旧锚点口径保持）", () => {
    const checkup = viewOf(false);
    const legacy: CheckupView = { ...checkup, mergeEntries: undefined };
    render(<WbCheckupCard view={legacy} onAction={() => undefined} />);
    expect(screen.getByTestId("workbuddy-library-merge-2")).toHaveTextContent("归并：d--work-proj-a");
  });
});
