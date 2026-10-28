import { invoke } from "@tauri-apps/api/core";
import type {
  WorkBuddyCheckinAccountStatusDto,
  WorkBuddyCheckinBatchItemDto,
  WorkBuddyCheckinParticipationDto,
  WorkBuddyDeepHealthDto,
  WorkBuddyGrowthAccountDto,
  WorkBuddyGrowthClaimDto,
  WorkBuddyAccountEntryDto,
  WorkBuddyAccountsListingDto,
  WorkBuddyAccountsPurgeDto,
  WorkBuddyLoginSummaryDto,
  WorkBuddyRefreshStatusDto,
  WorkBuddySessionHealthDto,
  WorkBuddySwitchDto,
  WorkBuddySwitchPreviewDto,
  WorkBuddyTransferDto,
} from "../types/product";
import type {
  WorkBuddyCwdGroupDto,
  WorkBuddyLibraryCheckupDto,
  WorkBuddyLibraryStatsDto,
  WorkBuddySessionMessagesDto,
  WorkBuddyRestoreDto,
  WorkBuddySoftDeleteDto,
  WorkBuddyPurgeDto,
  WorkBuddyMergeCwdDto,
} from "../types/workbuddyLibrary";
import type {
  WorkBuddyLoginBeginDto,
  WorkBuddyLoginCompleteDto,
  WorkBuddyBackupChainDto,
  WorkBuddyBackupCreateDto,
  WorkBuddyBackupDeleteDto,
  WorkBuddyBackupRestoreDto,
  WorkBuddyProbeInfoDto,
} from "../types/workbuddyBackup";

/**
 * WorkBuddy 域命令的前端封装（P17-T5 并列骨架）。
 *
 * 命令语义全部在组合根 workbuddy_commands.rs：本文件只做 invoke 转接，
 * 不承载任何协议逻辑（解密/签到/捕获编排）。所有命令带真实模式门禁
 * （workbuddy_real_mode_required）——演示/fixture 模式下 WorkBuddy 域
 * 不可用，错误文案经 safeUiError 词表映射（见 utils/safeUiError.ts）。
 */

/** 读取本机客户端登录会话健康（文件面只读）。 */
export function loadWorkBuddySessionHealth(): Promise<WorkBuddySessionHealthDto> {
  return invoke<WorkBuddySessionHealthDto>("get_workbuddy_session_health");
}

/**
 * 深度健康检测（P18-B3）：文件面登录态 + 客户端运行中时的 wbipc 只读
 * 会话验证（零写副作用；客户端未运行时 live_status=client_offline）。
 */
export function checkWorkBuddyLoginHealth(): Promise<WorkBuddyDeepHealthDto> {
  return invoke<WorkBuddyDeepHealthDto>("check_workbuddy_login_health");
}

/**
 * 账号池清单（P19.2④ 池摘要 + 档案旁表字段）：档案字段全量返回，归档
 * 过滤/标注由前端执行（与参与集同哲学）。
 *
 * FIX-POOL-BAD：回执从「账号数组」改为 `{ accounts, skipped_records }`——
 * 池容器里读不出来的记录必须能被界面看见（此前被静默跳过，用户只看到少
 * 了一个账号）。坏记录不进 accounts：它不是账号。
 */
export function listWorkBuddyAccounts(): Promise<WorkBuddyAccountsListingDto> {
  return invoke<WorkBuddyAccountsListingDto>("list_workbuddy_accounts");
}

// 任务 2（P2-345）死代码清理：原 `fetchWorkBuddyCheckinStatus`（workbuddy_checkin_status）
// 封装已删除——全仓零调用点，功能由 `fetchWorkBuddyCheckinOverview`
// （get_workbuddy_checkin_overview，逐账号 status 聚合，含 checkin_dates）完整覆盖。
// 后端命令保留（lib.rs 注册不动），仅前端封装不再重复一条等价入口。

/**
 * 逐账号签到状态批查（P19-B5；矩阵 #43 聚合 + #48 单账号刷新）。
 * profileId=null = 全池批查（后端 fail-soft：单账号失败落条目 error，不阻塞他账号）；
 * 具体 id = 单账号刷新；不在池内 → 整体 Err workbuddy_auto_checkin_account_missing。
 */
export function fetchWorkBuddyCheckinOverview(
  profileId: string | null,
): Promise<readonly WorkBuddyCheckinAccountStatusDto[]> {
  return invoke<readonly WorkBuddyCheckinAccountStatusDto[]>("get_workbuddy_checkin_overview", {
    profileId,
  });
}

/** 参与集清单（矩阵 #46）：enabled = 有效参与（未显式设置默认 true；opt-out 永久尊重）。 */
export function listWorkBuddyCheckinAccounts(): Promise<readonly WorkBuddyCheckinParticipationDto[]> {
  return invoke<readonly WorkBuddyCheckinParticipationDto[]>("list_workbuddy_checkin_accounts");
}

// 任务 2（P2-345）：原 `claimWorkBuddyCheckinProfile`（workbuddy_checkin_claim_profile）
// 封装已删除——零调用点；单账号领取语义由 `claimWorkBuddyCheckinBatch([profileId])`
// 覆盖（签到页行内单签实际即走该路径，后端 fail-soft 逐条回执，幂等语义不变）。
// 后端命令保留（lib.rs 注册不动）。

/**
 * 批量签到（矩阵 #51 一键签到）：后端顺序执行、fail-soft 逐条回执
 * （池外 id 落条目报错不整体拒绝）。批量不可中断，前端不提供取消。
 */
export function claimWorkBuddyCheckinBatch(
  profileIds: readonly string[],
): Promise<readonly WorkBuddyCheckinBatchItemDto[]> {
  return invoke<readonly WorkBuddyCheckinBatchItemDto[]>("workbuddy_checkin_claim_batch", {
    profileIds: [...profileIds],
  });
}

/**
 * 成长中心逐账号读取（P2-1；只读）：任务列表 + 进度 + 可领积分 + 连签/能量/等级。
 * profileId=null = 全池批查（后端 fail-soft：单账号失败落条目 error）。
 */
export function fetchWorkBuddyGrowthOverview(
  profileId: string | null,
): Promise<readonly WorkBuddyGrowthAccountDto[]> {
  return invoke<readonly WorkBuddyGrowthAccountDto[]>("get_workbuddy_growth_overview", {
    profileId,
  });
}

/**
 * 成长任务领奖（P2-1；写，单次确认入口）：后端先查后写——任务不在可领状态时
 * 直接回 not_claimable 且不发写请求；重复领取由服务端 already_claimed 幂等兜底。
 */
export function claimWorkBuddyGrowthTask(
  profileId: string,
  taskCode: string,
): Promise<WorkBuddyGrowthClaimDto> {
  return invoke<WorkBuddyGrowthClaimDto>("workbuddy_growth_claim_task", {
    profileId,
    taskCode,
  });
}

/**
 * 捕获当前客户端登录账号入工具账号池（单次确认入口：UI 弹窗确认后调用）。
 * 幂等可重跑：同账号再次捕获 = 整代次原子替换为最新。
 */
export function captureWorkBuddyAccount(): Promise<WorkBuddyLoginSummaryDto> {
  return invoke<WorkBuddyLoginSummaryDto>("capture_workbuddy_account");
}

/**
 * 手动续期账号池凭据（与 Trae「刷新登录凭据」同语义）：access 充裕时
 * 跳过（不轮换），临近过期自动刷新并原子写回新对。
 */
export function refreshWorkBuddyAccount(): Promise<WorkBuddyRefreshStatusDto> {
  return invoke<WorkBuddyRefreshStatusDto>("refresh_workbuddy_account");
}

/**
 * 切号影响面预览（P19.1②，只读零副作用）：选账号后、确认弹窗前调用。
 * targetAccountId = 目标账号 uid（池行 account_id）；null = 仅当前账号
 * 清单视图。统计失败降级 null，不阻塞切号入口。
 * 错误码：workbuddy_switch_same_account（目标 = 当前账号）。
 */
export function previewWorkBuddySwitch(
  targetAccountId: string | null,
): Promise<WorkBuddySwitchPreviewDto> {
  return invoke<WorkBuddySwitchPreviewDto>("preview_workbuddy_switch", { targetAccountId });
}

/**
 * 切换 WorkBuddy 客户端登录账号（P19.1② 单次确认入口：UI 弹窗确认后
 * confirmed=true 调用）。切号成功即自动执行历史会话过户（显式方向、含软删
 * 行、cloud 红线不碰）并冷启动客户端；过户失败不回滚切号（回执
 * transfer_error 如实报因，可稍后用库页兜底重试）。
 */
export function switchWorkBuddyAccount(
  targetAccountId: string,
  confirmed: boolean,
): Promise<WorkBuddySwitchDto> {
  return invoke<WorkBuddySwitchDto>("switch_workbuddy_account", { targetAccountId, confirmed });
}

// ===== P19.2④ 账号档案管理（be b962ae8 契约） =====

/**
 * 设置账号备注名（档案旁表写入，不碰 .info）：空/空白 = 清除备注（回退
 * 捕获昵称）；≤100 字符，超限 → workbuddy_account_profile_name_too_long。
 */
export function setWorkBuddyAccountDisplayName(
  accountId: string,
  displayName: string,
): Promise<WorkBuddyAccountEntryDto> {
  return invoke<WorkBuddyAccountEntryDto>("set_workbuddy_account_display_name", { accountId, displayName });
}

/**
 * 设置账号归档标记：只影响列表过滤/标注展示，不自动退出签到参与集
 * （停止自动签到请用 set_workbuddy_account_auto_checkin）。
 */
export function setWorkBuddyAccountArchived(
  accountId: string,
  archived: boolean,
): Promise<WorkBuddyAccountEntryDto> {
  return invoke<WorkBuddyAccountEntryDto>("set_workbuddy_account_archived", { accountId, archived });
}

/**
 * 账号彻底删除（单次确认入口：UI 弹窗确认后 confirmed=true 调用）。
 * 删除范围 = 工具侧池记录 + 档案旁表（备注名/归档）；不触碰客户端 .info、
 * 不做客户端登出；删除后该账号不可再切号/直连签到，重新捕获可恢复。
 */
export function purgeWorkBuddyAccounts(
  accountIds: readonly string[],
  confirmed: boolean,
): Promise<WorkBuddyAccountsPurgeDto> {
  return invoke<WorkBuddyAccountsPurgeDto>("purge_workbuddy_accounts", {
    accountIds: [...accountIds],
    confirmed,
  });
}

// ===== P18-B1 会话过户 =====

/**
 * 生成会话转移计划（dry_run，零副作用）：识别「上一个登录账号 → 当前登录
 * 账号」方向并统计待过户本地会话数；不关闭客户端、不写库。
 */
export function planWorkBuddySessionTransfer(): Promise<WorkBuddyTransferDto> {
  return invoke<WorkBuddyTransferDto>("transfer_workbuddy_sessions", { dryRun: true });
}

/**
 * 执行会话转移（单次确认入口：UI 弹窗确认后调用）。编排：完全退出
 * WorkBuddy（进程状态未知时拒绝写副作用）→ 事务内改写本地会话索引归属
 * （仅本地会话，不删除任何会话、不触碰云端会话）→ 正文抽验 → 重启客户端。
 */
export function transferWorkBuddySessions(): Promise<WorkBuddyTransferDto> {
  return invoke<WorkBuddyTransferDto>("transfer_workbuddy_sessions", { dryRun: false });
}

// ===== P17-A5 WorkBuddy 自动签到调度 =====

/** WorkBuddy 自动签到状态（设置 + 今日台账 + 账号参与清单）。 */
export interface WorkBuddyAutoCheckinStatusDto {
  readonly enabled: boolean;
  readonly daily_time_hhmm: string;
  readonly ledger: {
    readonly date: string;
    readonly running: boolean;
    readonly total: number;
    readonly completed: number;
    readonly failed: number;
    readonly skipped: number;
  } | null;
  readonly accounts: readonly {
    readonly profile_id: string;
    readonly screen_name: string;
    readonly enabled: boolean;
  }[];
}

/** 读取 WorkBuddy 自动签到状态。 */
export function fetchWorkBuddyAutoCheckinStatus(): Promise<WorkBuddyAutoCheckinStatusDto> {
  return invoke<WorkBuddyAutoCheckinStatusDto>("get_workbuddy_auto_checkin_status");
}

/** 保存 WorkBuddy 自动签到设置（总开关 + 每日触发时间）。 */
export function setWorkBuddyAutoCheckinSettings(
  enabled: boolean,
  dailyTimeHhmm: string,
): Promise<void> {
  return invoke("set_workbuddy_auto_checkin_settings", {
    enabled,
    dailyTimeHhmm,
  });
}

/** 设置单个账号的自动签到参与状态。 */
export function setWorkBuddyAccountAutoCheckin(
  profileId: string,
  enabled: boolean,
): Promise<void> {
  return invoke("set_workbuddy_account_auto_checkin", { profileId, enabled });
}

// ===== P19-B3/B6 WB 对话库域（workbuddy_library 命令面；工具只读 + 单次确认写） =====

/** WB 对话库聚合统计（矩阵 #64：总览库统计卡 + 库页统计卡）。 */
export function fetchWorkBuddyLibraryStats(): Promise<WorkBuddyLibraryStatsDto> {
  return invoke<WorkBuddyLibraryStatsDto>("get_workbuddy_library_stats");
}

/**
 * 会话分组列表（矩阵 #63 视图面）：cwd 分组；userId=null 全库视图；
 * includeDeleted 控制软删行（常规浏览隐藏，体检/恢复视图可见）。
 */
export function fetchWorkBuddyLibraryHistory(
  userId: string | null,
  includeDeleted: boolean,
): Promise<readonly WorkBuddyCwdGroupDto[]> {
  return invoke<readonly WorkBuddyCwdGroupDto[]>("get_workbuddy_library_history", {
    userId,
    includeDeleted,
  });
}

/**
 * 会话消息读取（矩阵 #66；jsonl 正文解析，正文缺失落 body_missing）。
 * offset = 已加载的最近条数（缺省/0 = 最新一页），回执的 message_offset 下次原样回传；
 * has_more 决定「加载更早」出口是否出现（WB-GAP-1）。
 */
export function fetchWorkBuddySessionMessages(
  sessionId: string,
  userId: string | null,
  offset?: number,
): Promise<WorkBuddySessionMessagesDto> {
  return invoke<WorkBuddySessionMessagesDto>("get_workbuddy_session_messages", {
    sessionId,
    userId,
    ...(offset === undefined ? {} : { offset }),
  });
}

/** 库体检（矩阵 #62：孤儿正文/缺失正文/软删规模/外部目录/归并候选）。 */
export function fetchWorkBuddyLibraryCheckup(): Promise<WorkBuddyLibraryCheckupDto> {
  return invoke<WorkBuddyLibraryCheckupDto>("get_workbuddy_library_checkup");
}

/** 会话软删除（单次确认入口；UPDATE deleted_at 可逆；cloud/他人账号行自动跳过）。 */
export function deleteWorkBuddySessions(
  sessionIds: readonly string[],
  userId: string,
): Promise<WorkBuddySoftDeleteDto> {
  return invoke<WorkBuddySoftDeleteDto>("delete_workbuddy_sessions", {
    sessionIds: [...sessionIds],
    userId,
  });
}

/**
 * 恢复软删除会话（2026-10-28 补齐）：`wbSoftDeletedHint` 文案承诺「可恢复」，
 * 而此前全仓无任何恢复命令。与软删同纪律：先关停客户端再写库，归属重校验。
 */
export function restoreWorkBuddySessions(
  sessionIds: readonly string[],
  userId: string,
): Promise<WorkBuddyRestoreDto> {
  return invoke<WorkBuddyRestoreDto>("restore_workbuddy_sessions", {
    sessionIds: [...sessionIds],
    userId,
  });
}

/**
 * 会话彻底删除（决策 7 单独确认；纪律：先关停客户端 → 安全备份 → 删除 →
 * 重启。安全备份落在 `workbuddy-backups/purge-safety/` 独立保留位，不动
 * 用户手动备份链；备份失败整单拒绝——不出现无备份的破坏性终点）。
 */
export function purgeWorkBuddySessions(
  sessionIds: readonly string[],
  userId: string,
): Promise<WorkBuddyPurgeDto> {
  return invoke<WorkBuddyPurgeDto>("purge_workbuddy_sessions", {
    sessionIds: [...sessionIds],
    userId,
  });
}

/** cwd 归并（单次确认；canonical 吸收 variants，同一 cwd 多转义形态收敛）。 */
export function mergeWorkBuddyCwdProjects(
  canonicalCwd: string,
  variantCwds: readonly string[],
): Promise<WorkBuddyMergeCwdDto> {
  return invoke<WorkBuddyMergeCwdDto>("merge_workbuddy_cwd_projects", {
    canonicalCwd,
    variantCwds: [...variantCwds],
  });
}

// ===== P19-B8 WB 备份链（be-engineer 契约：storage_root/workbuddy-backups 同域） =====

/**
 * 备份链枚举（只读）。顺序 = 后端 `list_workbuddy_backups` 的 stamp **升序**
 * （最早在前），前端不重排；manifest 不可读条目如实呈现。
 */
export function fetchWorkBuddyBackupChain() {
  return invoke<WorkBuddyBackupChainDto>("list_workbuddy_backups");
}

/** 手动备份（单次确认入口；进程纪律：完全退出 → 写 → 重启）。 */
export function createWorkBuddyBackup() {
  return invoke<WorkBuddyBackupCreateDto>("create_workbuddy_backup");
}

/** 从备份恢复（单次确认入口；恢复前自动保链备份当前态，safety_backup_stamp 为回退点）。 */
export function restoreWorkBuddyBackup(stamp: number) {
  return invoke<WorkBuddyBackupRestoreDto>("restore_workbuddy_backup", { stamp });
}

/**
 * 删除备份条目（单次确认；链外 stamp 落 missing_stamps）。
 * `confirmed` 由调用方传入：UI 确认层的「确认」分支传 true，未确认路径不调用
 * 本函数——后端 `workbuddy_backup_delete_not_confirmed` 兜底因此仍然可达。
 */
export function deleteWorkBuddyBackups(stamps: readonly number[], confirmed: boolean) {
  return invoke<WorkBuddyBackupDeleteDto>("delete_workbuddy_backups", {
    stamps: [...stamps],
    confirmed,
  });
}

/** 客户端探针信息（只读 fail-soft；环境页连接卡数据源）。 */
export function fetchWorkBuddyProbeInfo() {
  return invoke<WorkBuddyProbeInfoDto>("get_workbuddy_probe_info");
}

// ===== P19-B4 WB 登录编排（begin/complete/cancel；单槽 attempt） =====

/** 发起登录：后端自动拉起系统浏览器打开授权页；auth_url 同时返回（手动复制兜底）。 */
export function beginWorkBuddyLogin(): Promise<WorkBuddyLoginBeginDto> {
  return invoke<WorkBuddyLoginBeginDto>("begin_workbuddy_login");
}

/**
 * 等待授权完成（阻塞直到轮询命中，1s×5min）：acceptance 语义与 Trae 登录
 * 回执一致——failed 不回滚、前端如实展示、不自动重试、不发起第二次授权。
 */
export function completeWorkBuddyLogin(attemptId: number): Promise<WorkBuddyLoginCompleteDto> {
  return invoke<WorkBuddyLoginCompleteDto>("complete_workbuddy_login", { attemptId });
}

/** 取消等待（complete 会立即以 workbuddy_login_cancelled 返回）。 */
export function cancelWorkBuddyLogin(attemptId: number): Promise<null> {
  return invoke<null>("cancel_workbuddy_login", { attemptId });
}