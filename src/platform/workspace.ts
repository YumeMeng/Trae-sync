import { invoke } from "@tauri-apps/api/core";
import type { WorkspaceStateDto } from "../types/workspace";

/**
 * 工作台状态读取封装（FIX-9 / Standards M-13）：App 壳层只引用本文件，
 * 壳内不出现 invoke( 与命令名（ui-guard component-invoke 规则）。
 * 只做 invoke 转接——不实现编排、不吞错误（失败原样抛出，由 App 按
 * safeUiError 词表映射文案）。
 */

/** 读取工作台聚合状态（平台上下文 / 数据位置 / 当前账号 / 历史摘要 / 能力开关）。 */
export function readWorkspaceState(): Promise<WorkspaceStateDto> {
  return invoke<WorkspaceStateDto>("get_workspace_state");
}
