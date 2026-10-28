import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * 2026-10-28 深度复核：**前端 DTO 必须与 Rust 结构体逐字段一致**。
 * 复核发现 `WorkBuddyRestoreDto.tail` 声明了后端不存在的 post_status/error，
 * 前端读到的是 undefined。本测试直接解析 Rust 源码比对字段，防止再次分叉。
 */
function rustTailFields(): string[] {
  const src = readFileSync("src-tauri/src/workbuddy_library_commands.rs", "utf8");
  const block = /pub struct WorkBuddyLibraryWriteTail \{([\s\S]*?)\n\}/.exec(src);
  if (block === null) throw new Error("找不到 WorkBuddyLibraryWriteTail 定义");
  return [...block[1].matchAll(/pub ([a-z_]+):/g)].map((m) => m[1]).sort();
}

function tsTailFields(): string[] {
  const src = readFileSync("src/types/workbuddyLibrary.ts", "utf8");
  const block = /export interface WorkBuddyRestoreDto \{([\s\S]*?)\n\}/.exec(src);
  if (block === null) throw new Error("找不到 WorkBuddyRestoreDto 定义");
  const tail = /readonly tail: \{([\s\S]*?)\};/.exec(block[1]);
  if (tail === null) throw new Error("找不到 tail 字段");
  return [...tail[1].matchAll(/readonly ([a-z_]+):/g)].map((m) => m[1]).sort();
}

describe("前端 DTO 与 Rust 结构体字段一致性", () => {
  it("WorkBuddyRestoreDto.tail 与 WorkBuddyLibraryWriteTail 字段完全相同", () => {
    expect(tsTailFields()).toEqual(rustTailFields());
  });

  it("tail 不含后端不存在的字段（post_status / error 曾误声明）", () => {
    const fields = tsTailFields();
    expect(fields).not.toContain("post_status");
    expect(fields).not.toContain("error");
    expect(fields).toContain("restarted");
    expect(fields).toContain("process_count_after_restart");
  });
});