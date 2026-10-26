// ============================================================================
// P1-67（审计 WB-AUDIT-B #4/#5）契约：
// #4 conflict_body_files 是**会话 ID 字符串清单**（Rust Vec<String>），不是数量；
// #5 delete_workbuddy_backups 的 confirmed 由**调用方**传入，适配器不再写死 true。
// 口径：类型层用 @ts-expect-error 钉住字段类型（tsc 参与 typecheck 与 build），
// 运行层断言适配器原样透传调用方给的值（不做二次加工）。
// ============================================================================
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeInvoke, mockCoreInvoke, mockRoute, resetRoutes } from "./helpers/fakeInvoke";

vi.mock("@tauri-apps/api/core", async () => {
  const fake = await import("./helpers/fakeInvoke");
  return { invoke: fake.mockCoreInvoke };
});

import type { WorkBuddyMergeCwdDto } from "../src/types/workbuddyLibrary";
import { deleteWorkBuddyBackups, mergeWorkBuddyCwdProjects } from "../src/platform/workbuddyAdapter";

/** cwd 归并回执（后端形态：conflict_body_files 是会话 ID 清单）。 */
function mergeReceipt(overrides: Partial<WorkBuddyMergeCwdDto> = {}): WorkBuddyMergeCwdDto {
  return {
    moved_sessions: 2,
    moved_body_files: 2,
    missing_body_files: 0,
    conflict_body_files: [],
    canonical_cwd: "D:\\work\\proj-a",
    edge_sync: { status: "written", error_code: null, inserted: 2, kept: 0, skipped_no_owner: 0, db_path: "edge-sync-mapping-v4.db" },
    tail: { restarted: true, process_count_after_restart: 1 },
    ...overrides,
  };
}

describe("WB 归并回执 DTO（WB-AUDIT-B #4：conflict_body_files 类型对齐后端）", () => {
  beforeEach(() => { resetRoutes(); installFakeInvoke(); });

  // 契约（类型层）：字段收字符串数组——会话 ID 清单按字符串处理。
  it("conflict_body_files 接受会话 ID 字符串数组", () => {
    const receipt = mergeReceipt({ conflict_body_files: ["s-7", "s-8"] });
    expect(receipt.conflict_body_files).toEqual(["s-7", "s-8"]);
    expect(receipt.conflict_body_files.every((id) => typeof id === "string")).toBe(true);
  });

  // 契约（类型层）：数字数组在编译期即被拒——正是「类型声明是假的」那个口子。
  it("conflict_body_files 拒绝数字数组（旧声明为 number）", () => {
    // @ts-expect-error 会话 ID 是字符串；旧类型 number 会让「按数字处理」的消费点静默拿到数组
    const rejected: WorkBuddyMergeCwdDto = mergeReceipt({ conflict_body_files: [7, 8] });
    expect(rejected.moved_sessions).toBe(2);
  });

  // 契约（运行层）：适配器原样透传后端回执，不把清单折成数字。
  it("适配器原样透传冲突清单（不折成计数）", async () => {
    mockRoute("merge_workbuddy_cwd_projects", () => mergeReceipt({ conflict_body_files: ["s-7"] }));
    const receipt = await mergeWorkBuddyCwdProjects("d--work-proj-a", ["d--work-proj-a-v2"]);
    expect(receipt.conflict_body_files).toEqual(["s-7"]);
    expect(mockCoreInvoke).toHaveBeenCalledWith("merge_workbuddy_cwd_projects", {
      canonicalCwd: "d--work-proj-a",
      variantCwds: ["d--work-proj-a-v2"],
    });
  });
});

describe("WB 备份删除（WB-AUDIT-B #5：confirmed 来自调用方）", () => {
  beforeEach(() => {
    resetRoutes();
    installFakeInvoke();
    mockRoute("delete_workbuddy_backups", (args: { stamps: number[]; confirmed: boolean }) => ({
      deleted_stamps: args.confirmed ? args.stamps : [], missing_stamps: [],
      remaining: 0, backup_dir: "C:\\data\\workbuddy-backups",
    }));
  });

  // 契约：确认后调用方传 true——命令参数照实透传（不再由适配器替用户背书）。
  it("确认路径：调用方传 true，命令参数为 true", async () => {
    await deleteWorkBuddyBackups([1760001200], true);
    expect(mockCoreInvoke).toHaveBeenCalledWith("delete_workbuddy_backups", {
      stamps: [1760001200], confirmed: true,
    });
  });

  // 契约：未确认传 false 时同样透传——后端 workbuddy_backup_delete_not_confirmed 兜底仍可达。
  it("未确认路径：调用方传 false 时命令参数为 false", async () => {
    await deleteWorkBuddyBackups([1760001200], false);
    expect(mockCoreInvoke).toHaveBeenCalledWith("delete_workbuddy_backups", {
      stamps: [1760001200], confirmed: false,
    });
  });
});
