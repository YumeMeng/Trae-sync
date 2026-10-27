import { describe, expect, it } from "vitest";
import {
  isReadAuthorizationInvalidationError,
  isStorageUnavailableError,
  masterArchiveCommitFailure,
  safeUiErrorMessage,
  safeUiRecommendedAction,
  workbuddySwitchFailureCopy,
  workbuddySwitchRollbackState,
  STORAGE_UNAVAILABLE_ACTION,
  STORAGE_UNAVAILABLE_MESSAGE,
} from "../src/utils/safeUiError";

describe("读取授权失效错误映射", () => {
  it.each([
    "未授权扫描：后端未持有显式用户授权",
    "授权不匹配：请求范围与授权范围不一致",
    "TRAE 默认根目录不存在",
    "data_location_unavailable: TRAE 默认数据库不存在",
  ])("识别后端返回的中文授权错误：%s", (errorText) => {
    expect(isReadAuthorizationInvalidationError(errorText)).toBe(true);
    expect(safeUiErrorMessage(errorText, "fallback")).toContain("重新授权");
  });

  it("同时检查结构化错误的 code 和 message", () => {
    const error = {
      code: "command_error",
      message: "未授权扫描：后端未持有显式用户授权",
    };

    expect(isReadAuthorizationInvalidationError(error)).toBe(true);
    expect(safeUiErrorMessage(error, "fallback")).toContain("重新授权");
  });

  it("目录库写协议升级错误只显示固定提示和处理动作", () => {
    const error = {
      code: "catalog_write_protocol_upgrade_required",
      message: String.raw`D:\private\catalog.db raw-key-secret`,
    };

    expect(safeUiErrorMessage(error, "fallback")).toBe(
      "当前目录库采用了此版本不支持的写入协议，未写入新的历史或修改目录库。",
    );
    expect(safeUiRecommendedAction(error, "fallback")).toBe(
      "保留目录库及其 sidecar；不要手动删除 WAL/SHM，等待后续目录库旁路升级功能。",
    );
  });

  it.each([
    ["account_profile_store_busy", "另一实例正在更新账号档案，请稍后重试。"],
    ["account_fingerprint_salt_unavailable", "账号安全摘要暂不可用，请检查本地存储权限后重试。"],
    [
      "account_profile_store_salt_mismatch",
      "账号档案与当前安装不匹配，已停止读取；请保留现有档案后重试。",
    ],
    [
      "account_profile_store_salt_binding_required",
      "账号档案需要在当前安装中重新绑定，现有记录未被覆盖。",
    ],
    ["account_profile_store_invalid", "账号档案校验失败，已停止读取；请保留现有档案后重试。"],
    ["account_profile_store_path_invalid", "账号档案校验失败，已停止读取；请保留现有档案后重试。"],
    ["account_fingerprint_salt_invalid", "账号档案校验失败，已停止读取；请保留现有档案后重试。"],
  ])("账号档案错误 %s 使用稳定脱敏提示", (code, message) => {
    const error = { code, message: String.raw`D:\private\account-profile.json secret` };
    expect(safeUiErrorMessage(error, "fallback")).toBe(message);
    expect(safeUiErrorMessage(error, "fallback")).not.toContain("private");
    expect(safeUiRecommendedAction(error, "fallback")).not.toContain("private");
  });

  it("签到能力未开放时使用明确提示", () => {
    expect(safeUiErrorMessage("checkin_http_disabled", "fallback")).toBe(
      "真实签到当前未启用；历史扫描和账号切换仍可正常使用。",
    );
    expect(safeUiRecommendedAction("checkin_http_disabled", "fallback")).toContain(
      "独立能力 Gate",
    );
  });

  it("主库当前账号未确认时不暴露内部错误码", () => {
    expect(safeUiErrorMessage("master_current_account_unavailable", "fallback")).toBe(
      "主库当前登录账号未确认，请先在环境页确认账号后重试。",
    );
  });

  it("写入租约冲突显示脱敏提示", () => {
    // 后端附带的路径/锁细节不能泄露到错误提示。
    const error = String.raw`operation_lease_unavailable:数据位置锁忙 D:\private\TRAE`;
    expect(safeUiErrorMessage(error, "fallback")).toBe(
      "同一数据目录的另一个写入操作正在进行，请稍后重试。",
    );
    expect(safeUiRecommendedAction(error, "fallback")).toBe("等待当前操作结束后再重试。");
    expect(safeUiErrorMessage(error, "fallback")).not.toContain("private");
  });

  it("较新的账号选择意图覆盖切号时显示当前账号提示", () => {
    expect(
      safeUiErrorMessage("trae_cn_account_selection_superseded", "fallback"),
    ).toBe("另一个较新的账号操作正在处理，本次切换没有生效；请刷新后查看当前账号。");
  });

  // ===== P11-5 环境实例关闭 + 删除残留路径 + 归档草稿存储 =====

  it.each([
    ["environment_close_failed", "TRAE 实例未能关闭，请稍后重试，或在 TRAE 窗口内直接退出。"],
    [
      "archive_draft_store_invalid",
      "归档草稿存储不可读（文件可能损坏），草稿已暂存在本机浏览器存储，未丢失。",
    ],
    [
      "archive_draft_store_unavailable",
      "归档草稿存储暂不可用，草稿已暂存在本机浏览器存储，未丢失。",
    ],
  ])("%s 使用稳定提示", (code, message) => {
    expect(safeUiErrorMessage(code, "fallback")).toBe(message);
  });

  it("删除副环境的残留目录错误带出完整路径供手动清理", () => {
    const error = "environment_delete_failed_residue:D:\\store\\environments\\env-1-a";
    expect(safeUiErrorMessage(error, "fallback")).toBe(
      "环境已移除，但目录删除失败，请手动清理：D:\\store\\environments\\env-1-a",
    );
  });

  it.each([
    [
      "process_state_unknown",
      "无法确认 TRAE 的运行状态，本次操作已停止以保护数据；请关闭相关客户端后重试。",
    ],
    ["master_archive_busy", "主库正在生成回复，归档设置需等它完成；稍后重试即可。"],
    ["master_archive_close_failed", "主库实例未能关闭，归档设置尚未写入；请关闭 TRAE 后重试。"],
    ["master_archive_conflict", "同一会话同时出现在归档和恢复设置中，请调整后再应用。"],
    ["master_archive_join_failed", "归档设置提交未完成，草稿仍保留；请稍后重试。"],
  ])("归档批次错误 %s 使用稳定提示", (code, message) => {
    expect(safeUiErrorMessage(code, "fallback")).toBe(message);
  });

  it.each([
    [
      "master_archive_commit_outcome_unknown",
      "unknown",
      "会话操作的提交结果无法确认。请保留当前草稿和数据备份，检查数据库状态后再决定下一步，不要直接重试。",
    ],
    [
      "master_archive_committed_needs_attention",
      "committed",
      "会话操作已提交，但写后校验未通过。请保留数据备份，不要重复应用；检查数据库状态后再继续。",
    ],
  ] as const)("归档提交状态 %s 有明确文案并要求先核对", (code, state, message) => {
    expect(masterArchiveCommitFailure({ code, message: "database detail" })).toBe(state);
    expect(safeUiErrorMessage(code, "fallback")).toBe(message);
  });

  it("凭据维护状态不可用时显示可执行提示而不暴露错误码", () => {
    expect(safeUiErrorMessage("credential_maintenance_state_unavailable", "fallback")).toBe(
      "凭据维护状态暂时不可读取，本次未发起自动刷新；请检查本地存储后重试。",
    );
  });

  it.each([
    ["login_real_mode_required", "当前运行模式不支持账号登录。"],
    ["login_begin_failed", "登录会话创建失败，请重新发起登录。"],
    ["login_join_failed", "登录会话创建失败，请重新发起登录。"],
    ["login_not_started", "没有进行中的登录，请先点击添加账号。"],
    ["login_callback_invalid", "浏览器登录回调无效，请重新发起登录。"],
    [
      "login_exchange_failed",
      "登录凭证换取失败（服务端拒绝）；详细原因已记录在当前产品的数据目录中，可重新发起登录再试一次。",
    ],
    [
      "login_exchange_device_limit",
      "该账号在服务端的登录设备数量已达上限，登录暂时被拒；可打开该账号的详情页，在「登录设备」中退出不用的设备后重试。",
    ],
    ["login_token_invalid", "服务端返回的登录凭证无效，请重新登录。"],
    ["login_storage_failed", "登录信息保存失败，请重试。"],
    ["checkin_storage_unavailable", "本机登录存储不可用，请检查磁盘后重试。"],
  ])("登录错误 %s 使用稳定脱敏提示", (code, message) => {
    // 后端登录失败以稳定错误码字符串返回，不含 Token 或回调正文。
    expect(safeUiErrorMessage(code, "fallback")).toBe(message);
  });

  // ===== P1-4（WB-AUDIT-A 附注 b）：storage_root 为空 → 全部 WB 命令失败 =====
  it("workbuddy_storage_unavailable 映射为可操作文案，不与通用存储根提示混淆", () => {
    expect(safeUiErrorMessage("workbuddy_storage_unavailable", "fallback")).toBe(STORAGE_UNAVAILABLE_MESSAGE);
    expect(safeUiErrorMessage("workbuddy_storage_unavailable", "fallback")).toContain("存储根未初始化");
    // 指引必须是真实修复入口：说明应用内暂无初始化/迁移入口，指向设置页备份与恢复步骤。
    expect(safeUiRecommendedAction("workbuddy_storage_unavailable", "fallback")).toBe(STORAGE_UNAVAILABLE_ACTION);
    expect(STORAGE_UNAVAILABLE_ACTION).toContain("设置页的「备份」区");
    expect(STORAGE_UNAVAILABLE_ACTION).not.toContain("设置 → 存储");
    // 不能落进通用 storage_root_unavailable 那句「检查磁盘后重试」。
    expect(safeUiErrorMessage("workbuddy_storage_unavailable", "fallback")).not.toBe(
      safeUiErrorMessage("storage_root_unavailable", "fallback"),
    );
    // 映射后的文案仍可被页面判定为「本错误」（状态块判定用）。
    expect(isStorageUnavailableError("workbuddy_storage_unavailable")).toBe(true);
    expect(isStorageUnavailableError(STORAGE_UNAVAILABLE_MESSAGE)).toBe(true);
    expect(isStorageUnavailableError("boom")).toBe(false);
  });

  // ===== FIX-19R（DIFF-1 #19）：切号验证失败的回滚两态必须分档 =====
  // 后端在验证失败时先恢复 .info 再给码：rolled_back = 登录态确未改动；
  // rollback_failed = 可能已改动，必须让用户去客户端核对。两态共用一句
  // 「登录态未被改动」正是本票要修的双重误导。
  it.each([
    [
      "workbuddy_switch_rolled_back",
      "rolled_back",
      "切号未完成，已自动还原客户端登录记录：客户端登录态未被改动，可安全重试。",
      "客户端登录态未被改动，可直接重试切号。",
    ],
    [
      "workbuddy_switch_rollback_failed",
      "rollback_failed",
      "切号未完成，且自动还原客户端登录记录失败——客户端当前可能已登录到目标账号，请打开 WorkBuddy 核对当前登录账号（如已切换，可再切回或重新登录）。",
      "打开 WorkBuddy 核对当前登录账号；如已切到目标账号，可再切回原账号或重新登录。",
    ],
  ] as const)("切号回滚两态 %s 分档提示", (code, state, message, action) => {
    expect(workbuddySwitchRollbackState(code)).toBe(state);
    expect(workbuddySwitchRollbackState({ code, message: "database detail" })).toBe(state);
    expect(safeUiErrorMessage(code, "fallback")).toBe(message);
    expect(safeUiRecommendedAction(code, "fallback")).toBe(action);
    expect(safeUiErrorMessage(code, "fallback")).not.toContain("workbuddy_switch");
  });

  it("回滚失败文案绝不声称登录态未被改动，回滚成功才可声称", () => {
    const rolledBack = workbuddySwitchFailureCopy("workbuddy_switch_rolled_back");
    const rollbackFailed = workbuddySwitchFailureCopy("workbuddy_switch_rollback_failed");
    expect(rolledBack).toContain("客户端登录态未被改动");
    expect(rollbackFailed).not.toContain("客户端登录态未被改动");
    expect(rollbackFailed).toContain("可能已登录到目标账号");
    expect(rollbackFailed).toContain("核对");
    expect(rolledBack).not.toBe(rollbackFailed);
    // 兜底（未知错误）也不得声称未改动：旧实现正是在这里谎报。
    const fallback = workbuddySwitchFailureCopy("some_unknown_switch_error");
    expect(fallback).not.toContain("客户端登录态未被改动");
    expect(fallback).toContain("请稍后重试");
  });

  it("回滚两态与普通校验失败不共用文案（专码优先）", () => {
    const verifyFailed = safeUiErrorMessage("workbuddy_switch_verify_failed", "fallback");
    expect(verifyFailed).toBe("切号后校验未通过（客户端登录账号与目标不符），请重试；反复失败请反馈。");
    expect(safeUiErrorMessage("workbuddy_switch_rolled_back", "fallback")).not.toBe(verifyFailed);
    expect(safeUiErrorMessage("workbuddy_switch_rollback_failed", "fallback")).not.toBe(verifyFailed);
    // 复合错误串（Tauri 包装）同样命中专码。
    expect(
      workbuddySwitchRollbackState({ code: "command_error", message: "workbuddy_switch_rollback_failed" }),
    ).toBe("rollback_failed");
    expect(workbuddySwitchRollbackState("workbuddy_switch_verify_failed")).toBeNull();
  });

  // P0-3：refresh 失效链熔断（自动刷新已停止）与普通刷新失败必须区分——
  // 前者引导重新登录，后者只是稍后重试。
  it.each([
    "workbuddy_refresh_circuit_open",
    "workbuddy_checkin_refresh_circuit_open",
    "workbuddy_pool_record_missing:workbuddy_refresh_circuit_open",
  ])("熔断错误 %s 引导重新登录且不与普通刷新失败混淆", (code) => {
    const message = safeUiErrorMessage(code, "fallback");
    expect(message).toContain("自动刷新已暂停");
    expect(message).toContain("重新登录");
    expect(message).not.toBe(safeUiErrorMessage("workbuddy_refresh_request_failed", "fallback"));
  });
});
