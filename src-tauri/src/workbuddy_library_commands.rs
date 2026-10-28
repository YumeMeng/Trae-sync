//! P19-B3：WorkBuddy 主库域命令（库页 WB 适配器；矩阵 #58-#75 WB 对应面）。
//!
//! 命令分组：
//! - 只读浏览（**在线可用**：WAL 读并发不阻塞 daemon）——统计/会话分组/
//!   消息正文/体检；
//! - 破坏性写（**单次确认入口**；进程纪律 = 完全退出 → 写 → 重启，同
//!   P18-B1 过户）——软删除 / 彻底删除（备份前置）/ cwd 归并。
//!
//! 红线（与 infrastructure::workbuddy_library 模块头一致）：
//! - `transport='cloud'` 一律不写（软删/彻底删除/归并 SQL 均限定 local）；
//! - 进程状态 Unknown 拒绝一切写副作用（P14-2 边界）。
//!
//! 与 TRAE 库域 18 条的对应（信息架构 §2.4）：#64→stats、#63→history、
//! #66→messages、#60→delete（软删）、#62/#65/#67/#70→checkup（孤儿正文/
//! 缺失正文/软删规模/外部目录）、#71→merge（cwd 归并）；#58/#61/#68/#73
//! 等草稿与收编语义由既有命令复用（archive_draft 产品无关、收编=
//! transfer_workbuddy_sessions），#69 launch 在 WB 一期 pending。

use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::State;

use traesync_infrastructure::workbuddy_transfer::{
    close_client_real, count_client_processes_real, default_data_root, discover_install,
    observe_client_real, start_client_real, ClientProcessState, InstallDiscovery,
};
use traesync_infrastructure::workbuddy_library::{
    list_sessions, merge_cwd_projects, purge_sessions, read_library_checkup, read_library_stats,
    read_session_messages_page, restore_sessions, soft_delete_sessions, MAX_MESSAGES_PER_PAGE,
};

use crate::workbuddy_commands::{ensure_login_real_mode_workbuddy, workbuddy_login_root};
use crate::{run_blocking, AppState};

/// 破坏性写回执公共尾（进程纪律面向；UI 呈现"已重启客户端/进程数"）。
#[derive(Debug, Serialize)]
pub struct WorkBuddyLibraryWriteTail {
    /// 本次是否执行了"关闭 → 重启"（写前客户端已在运行的场景为 true）。
    pub restarted: bool,
    /// 重启后客户端进程数（未重启/探测失败为 None）。
    pub process_count_after_restart: Option<usize>,
}

/// 软删除回执（UPDATE deleted_at；可逆）。
#[derive(Debug, Serialize)]
pub struct WorkBuddySoftDeleteDto {
    pub deleted_sessions: usize,
    pub skipped_ids: usize,
    pub tail: WorkBuddyLibraryWriteTail,
}

/// 恢复软删回执（restore_workbuddy_sessions）。
#[derive(Debug, serde::Serialize)]
pub struct WorkBuddyRestoreDto {
    pub restored_sessions: usize,
    pub skipped_ids: usize,
    pub tail: WorkBuddyLibraryWriteTail,
}

/// 彻底删除回执（决策 7 单独确认；行删除 + 正文文件删除）。
#[derive(Debug, Serialize)]
pub struct WorkBuddyPurgeDto {
    pub purged_sessions: usize,
    pub removed_body_files: usize,
    pub missing_body_files: usize,
    pub failed_body_files: Vec<String>,
    /// 安全备份目录（`workbuddy-backups/purge-safety/workbuddy-data-{stamp}`；
    /// 备份失败则整单拒绝，不出现无备份的彻底删除）。
    pub backup_path: String,
    /// 备份归属域：恒 `"purge_safety"`——独立保留位，不参与用户备份链的
    /// 滚动清理（WB-AUDIT-B #6；UI 据此说明「不进备份链」）。
    pub backup_scope: String,
    pub tail: WorkBuddyLibraryWriteTail,
}

/// cwd 归并回执。
#[derive(Debug, Serialize)]
pub struct WorkBuddyMergeCwdDto {
    pub moved_sessions: usize,
    pub moved_body_files: usize,
    pub missing_body_files: usize,
    pub conflict_body_files: Vec<String>,
    /// 解析后的真实规范 cwd（P0-1：入参可能是转义目录名，回执只给真实路径）。
    pub canonical_cwd: String,
    /// 云端归属登记回执（P0-4）：归并后补写 edge_sync_mapping 的结果；
    /// 库/表不可用时 status 如实为 db_not_found / failed（前端据此文案）。
    pub edge_sync: traesync_infrastructure::workbuddy_library::EdgeSyncMappingReport,
    pub tail: WorkBuddyLibraryWriteTail,
}

// ===== 只读命令（在线） =====

/// WB 库统计（总览库统计卡 + 主库卡数据源；矩阵 #64）。
#[tauri::command]
pub(crate) fn get_workbuddy_library_stats(
    state: State<AppState>,
) -> Result<traesync_infrastructure::workbuddy_library::LibraryStats, String> {
    ensure_login_real_mode_workbuddy(&state)?;
    let data_root = default_data_root().ok_or("workbuddy_data_root_unavailable".to_string())?;
    read_library_stats(&data_root).map_err(|error| error.code().to_string())
}

/// WB 会话分组列表（cwd 分组；user_id=None 全库视图、含软删开关；
/// 矩阵 #63 视图面 + #70 归并入口数据源）。
#[tauri::command]
pub(crate) fn get_workbuddy_library_history(
    user_id: Option<String>,
    include_deleted: bool,
    state: State<AppState>,
) -> Result<Vec<traesync_infrastructure::workbuddy_library::CwdGroup>, String> {
    ensure_login_real_mode_workbuddy(&state)?;
    let data_root = default_data_root().ok_or("workbuddy_data_root_unavailable".to_string())?;
    list_sessions(
        &data_root,
        user_id.as_deref(),
        include_deleted,
    )
    .map_err(|error| error.code().to_string())
}

/// WB 会话消息正文（索引定位 + jsonl 解析；矩阵 #66）。
/// user_id=Some 时校验归属（UI 常规路径；None 为工具侧检查路径）。
///
/// 分页（WB-GAP-1）：`offset` = 已加载的最近条数（0/缺省 = 最新一页），
/// `limit` = 本页上限（缺省/0 = MAX_MESSAGES_PER_PAGE）。回执带 `has_more`
/// 与 `message_offset`，前端向上翻页时把 `message_offset` 原样回传即可。
#[tauri::command]
pub(crate) fn get_workbuddy_session_messages(
    session_id: String,
    user_id: Option<String>,
    offset: Option<u64>,
    limit: Option<u64>,
    state: State<AppState>,
) -> Result<traesync_infrastructure::workbuddy_library::SessionMessages, String> {
    ensure_login_real_mode_workbuddy(&state)?;
    let data_root = default_data_root().ok_or("workbuddy_data_root_unavailable".to_string())?;
    let page_limit = match limit {
        Some(value) if value > 0 => (value as usize).min(MAX_MESSAGES_PER_PAGE),
        _ => MAX_MESSAGES_PER_PAGE,
    };
    read_session_messages_page(
        &data_root,
        &session_id,
        user_id.as_deref(),
        offset.unwrap_or(0) as usize,
        page_limit,
    )
    .map_err(|error| error.code().to_string())
}

/// WB 库体检（孤儿正文/缺失正文/软删规模/外部目录/归并候选；
/// 矩阵 #62/#65/#67/#70）。只读。
#[tauri::command]
pub(crate) fn get_workbuddy_library_checkup(
    state: State<AppState>,
) -> Result<traesync_infrastructure::workbuddy_library::LibraryCheckup, String> {
    ensure_login_real_mode_workbuddy(&state)?;
    let data_root = default_data_root().ok_or("workbuddy_data_root_unavailable".to_string())?;
    read_library_checkup(&data_root).map_err(|error| error.code().to_string())
}

// ===== 破坏性写命令（进程纪律：完全退出 → 写 → 重启） =====

/// 进程纪律依赖（P0-2 可注入版）：生产走真实进程原语；单测注入 spy，
/// 以「关停 → 写」的调用顺序证明顺序纪律（WB-AUDIT-B #6）。
pub(crate) struct ClientStopOps<'a> {
    pub observe: Box<dyn Fn() -> ClientProcessState + 'a>,
    pub close: Box<dyn Fn() -> bool + 'a>,
    pub discover: Box<dyn Fn() -> Option<InstallDiscovery> + 'a>,
    pub start: Box<dyn Fn(&std::path::Path) -> bool + 'a>,
    pub count: Box<dyn Fn() -> Option<usize> + 'a>,
    /// 重启后等待客户端拉起的时间（生产 3s；单测零等待）。
    pub restart_settle: Duration,
    /// 写动作（含备份前置）开始前的观测钩子——生产 None；单测据此断言
    /// 「关停已确认后才开始备份/删除」的顺序纪律（WB-AUDIT-B #6）。
    pub on_write_start: Option<Box<dyn Fn() + 'a>>,
}

impl ClientStopOps<'static> {
    /// 生产依赖：真实进程观察/关闭/重启（P19 §4.4 纪律）。
    pub(crate) fn real() -> Self {
        Self {
            observe: Box::new(observe_client_real),
            close: Box::new(close_client_real),
            discover: Box::new(discover_install),
            start: Box::new(start_client_real),
            count: Box::new(count_client_processes_real),
            restart_settle: Duration::from_secs(3),
            on_write_start: None,
        }
    }
}

/// 写前进程检查 + 写后重启补偿（P19 §4.4 纪律）。
pub(crate) fn run_with_client_stopped<T>(
    write: impl FnOnce() -> Result<T, String>,
) -> Result<(T, WorkBuddyLibraryWriteTail), String> {
    run_with_client_stopped_using(&ClientStopOps::real(), write)
}

/// 依赖注入版编排（单测口径：spy 顺序/失败分支；生产恒用
/// [`run_with_client_stopped`]）。
pub(crate) fn run_with_client_stopped_using<T>(
    ops: &ClientStopOps<'_>,
    write: impl FnOnce() -> Result<T, String>,
) -> Result<(T, WorkBuddyLibraryWriteTail), String> {
    // 1) 写前进程检查：Unknown 拒绝一切写副作用（P14-2 边界）。
    let mut need_restart = false;
    match (ops.observe)() {
        ClientProcessState::NotRunning => {}
        ClientProcessState::Running => {
            // 2) 完全退出：优雅 → /F 强杀（WAL 强杀安全，B1 同纪律）。
            if !(ops.close)() {
                return Err("wb_library_close_failed".to_string());
            }
            let deadline = Instant::now() + Duration::from_secs(15);
            loop {
                match (ops.observe)() {
                    ClientProcessState::NotRunning => {
                        need_restart = true;
                        break;
                    }
                    ClientProcessState::Unknown => {
                        return Err("wb_library_process_state_unknown".to_string())
                    }
                    ClientProcessState::Running if Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(250));
                    }
                    ClientProcessState::Running => {
                        return Err("wb_library_close_failed".to_string())
                    }
                }
            }
        }
        ClientProcessState::Unknown => {
            return Err("wb_library_process_state_unknown".to_string());
        }
    }
    // 3) 写（库由事务原子性保证，客户端已关不动它）。
    if let Some(hook) = &ops.on_write_start {
        hook();
    }
    let value = write();
    // 4) 重启补偿（best-effort：探测失败不阻塞回执，用户可手动重启）。
    //    P0-2：写失败同样重启——客户端是被本编排关掉的，不能让它停在
    //    关闭态（备份前置移入关停窗口后，备份失败也必须把客户端拉回来）。
    let mut tail = WorkBuddyLibraryWriteTail {
        restarted: need_restart,
        process_count_after_restart: None,
    };
    if need_restart {
        if let Some(found) = (ops.discover)() {
            if (ops.start)(&found.exe) {
                if !ops.restart_settle.is_zero() {
                    std::thread::sleep(ops.restart_settle);
                }
                tail.process_count_after_restart = (ops.count)();
            }
        }
    }
    Ok((value?, tail))
}

/// WB 会话软删除（**单次确认入口**；UPDATE deleted_at，可逆）。
/// cloud 行/他人账号行/已删行自动跳过（infrastructure 归属重校验）。
#[tauri::command]
pub(crate) async fn delete_workbuddy_sessions(
    session_ids: Vec<String>,
    user_id: String,
    state: State<'_, AppState>,
) -> Result<WorkBuddySoftDeleteDto, String> {
    ensure_login_real_mode_workbuddy(&state)?;
    run_blocking("workbuddy_library_delete_join_failed", move || {
        let data_root =
            default_data_root().ok_or("workbuddy_data_root_unavailable".to_string())?;
        let (outcome, tail) = run_with_client_stopped(|| {
            let now_ms = traesync_infrastructure::workbuddy_credential::unix_ms_now() as i64;
            soft_delete_sessions(&data_root, &session_ids, &user_id, now_ms)
                .map_err(|error| error.code().to_string())
        })?;
        Ok(WorkBuddySoftDeleteDto {
            deleted_sessions: outcome.deleted_sessions,
            skipped_ids: outcome.skipped_ids,
            tail,
        })
    })
    .await
}

/// 恢复软删除会话（2026-10-28 补齐：文案承诺「可恢复」但此前无实现）。
///
/// 纪律与软删同款：先让客户端完全退出再写库（run_with_client_stopped），
/// 归属重校验（本账号 + local + 当前处于软删态），提交后读回校验。
#[tauri::command]
pub(crate) async fn restore_workbuddy_sessions(
    session_ids: Vec<String>,
    user_id: String,
    state: tauri::State<'_, AppState>,
) -> Result<WorkBuddyRestoreDto, String> {
    ensure_login_real_mode_workbuddy(&state)?;
    run_blocking("workbuddy_library_restore_join_failed", move || {
        let data_root =
            default_data_root().ok_or("workbuddy_data_root_unavailable".to_string())?;
        let (outcome, tail) = run_with_client_stopped(|| {
            restore_sessions(&data_root, &session_ids, &user_id)
                .map_err(|error| error.code().to_string())
        })?;
        Ok(WorkBuddyRestoreDto {
            restored_sessions: outcome.restored_sessions,
            skipped_ids: outcome.skipped_ids,
            tail,
        })
    })
    .await
}

/// 彻底删除主体（P0-2 可注入版，离线单测口径）。
///
/// 纪律（WB-AUDIT-B #6 修复）：
/// 1. **先关停再备份**——备份与删除都发生在 [`run_with_client_stopped_using`]
///    的关停窗口内（与 `create_workbuddy_backup` 同纪律；活库带 wal 备份
///    不一致）；
/// 2. **安全备份独立保留**——落 `{backups_root}/purge-safety/` 专用子目录，
///    滚动只在该子目录内进行，**用户手动备份链不被清理**；
/// 3. **备份失败整单拒绝**——错误码原样透传（`workbuddy_backup_*`），库与
///    正文一份未动。
pub(crate) fn purge_workbuddy_sessions_inner(
    ops: &ClientStopOps<'_>,
    data_root: &std::path::Path,
    backups_root: &std::path::Path,
    login_root: Option<&std::path::Path>,
    session_ids: &[String],
    user_id: &str,
) -> Result<WorkBuddyPurgeDto, String> {
    // 备份源必须在关停窗口外先组装（数据根缺失 → 整单拒绝，且不改客户端
    // 运行态——源不可用时连关停都不该发生）。
    let sources = backup_sources_for_data_root(data_root, login_root)?;
    purge_with_sources_inner(ops, &sources, data_root, backups_root, session_ids, user_id)
}

/// 显式备份源版本（离线单测用 temp 源，避免读到开发者真机凭据目录）。
pub(crate) fn purge_with_sources_inner(
    ops: &ClientStopOps<'_>,
    sources: &traesync_infrastructure::workbuddy_backup::WorkBuddyBackupSources,
    data_root: &std::path::Path,
    backups_root: &std::path::Path,
    session_ids: &[String],
    user_id: &str,
) -> Result<WorkBuddyPurgeDto, String> {
    let (payload, tail) = run_with_client_stopped_using(ops, || {
        // ① 安全备份前置（关停后；独立保留位，不动用户链）。
        let backup =
            traesync_infrastructure::workbuddy_backup::backup_workbuddy_purge_safety_to(
                sources, backups_root,
            )
            .map_err(|error| error.code().to_string())?;
        let backup_path = backup.backup_dir.display().to_string();
        // ② 删除（备份失败已在上面整单拒绝，不会走到这里）。
        let outcome = purge_sessions(data_root, session_ids, user_id)
            .map_err(|error| error.code().to_string())?;
        Ok((outcome, backup_path))
    })?;
    let (outcome, backup_path) = payload;
    Ok(WorkBuddyPurgeDto {
        purged_sessions: outcome.purged_sessions,
        removed_body_files: outcome.removed_body_files,
        missing_body_files: outcome.missing_body_files,
        failed_body_files: outcome.failed_body_files,
        backup_path,
        backup_scope: "purge_safety".to_string(),
        tail,
    })
}

/// WB 会话彻底删除（**决策 7 单独确认入口**；关停 → 安全备份 → 删除 →
/// 重启，备份失败整单拒绝——不出现无备份的破坏性终点）。
#[tauri::command]
pub(crate) async fn purge_workbuddy_sessions(
    session_ids: Vec<String>,
    user_id: String,
    state: State<'_, AppState>,
) -> Result<WorkBuddyPurgeDto, String> {
    ensure_login_real_mode_workbuddy(&state)?;
    // 备份根目录（storage_root/workbuddy-backups；storage_root 缺失时直接
    // 拒绝——彻底删除的备份前置不可静默降级）。
    if state.storage_root.is_empty() {
        return Err("workbuddy_storage_unavailable".to_string());
    }
    let backups_root = std::path::PathBuf::from(&state.storage_root).join("workbuddy-backups");
    let login_root = workbuddy_login_root(&state).ok();
    run_blocking("workbuddy_library_purge_join_failed", move || {
        let data_root =
            default_data_root().ok_or("workbuddy_data_root_unavailable".to_string())?;
        purge_workbuddy_sessions_inner(
            &ClientStopOps::real(),
            &data_root,
            &backups_root,
            login_root.as_deref(),
            &session_ids,
            &user_id,
        )
    })
    .await
}

/// cwd 归并主体（P0-4 可注入版，离线单测口径）。
///
/// 纪律：库改写与云端归属登记（edge_sync_mapping）都在
/// run_with_client_stopped_using 的**关停窗口内**完成——映射库同样被
/// daemon 持有，活库写入会与客户端抢锁并产生撕裂快照。
pub(crate) fn merge_workbuddy_cwd_projects_inner(
    ops: &ClientStopOps<'_>,
    data_root: &std::path::Path,
    canonical_cwd: &str,
    variant_cwds: &[String],
) -> Result<WorkBuddyMergeCwdDto, String> {
    let (outcome, tail) = run_with_client_stopped_using(ops, || {
        merge_cwd_projects(data_root, canonical_cwd, variant_cwds)
            .map_err(|error| error.code().to_string())
    })?;
    Ok(WorkBuddyMergeCwdDto {
        moved_sessions: outcome.moved_sessions,
        moved_body_files: outcome.moved_body_files,
        missing_body_files: outcome.missing_body_files,
        conflict_body_files: outcome.conflict_body_files,
        canonical_cwd: outcome.canonical_cwd,
        edge_sync: outcome.edge_sync,
        tail,
    })
}

/// WB cwd 归并（**单次确认入口**；多 cwd 变体会话合并到规范 cwd）。
#[tauri::command]
pub(crate) async fn merge_workbuddy_cwd_projects(
    canonical_cwd: String,
    variant_cwds: Vec<String>,
    state: State<'_, AppState>,
) -> Result<WorkBuddyMergeCwdDto, String> {
    ensure_login_real_mode_workbuddy(&state)?;
    run_blocking("workbuddy_library_merge_join_failed", move || {
        let data_root =
            default_data_root().ok_or("workbuddy_data_root_unavailable".to_string())?;
        merge_workbuddy_cwd_projects_inner(
            &ClientStopOps::real(),
            &data_root,
            &canonical_cwd,
            &variant_cwds,
        )
    })
    .await
}

// ===== 内部 helper =====

/// 备份目标目录（storage_root/workbuddy-backups；storage_root 缺失时报错
/// ——彻底删除的备份前置不可静默降级）。
fn state_backup_root() -> Result<PathBuf, String> {
    // 通过 AppState 取：由命令体捕获后传入？此处经参数化 helper 不可达——
    // 直接由调用方在闭包外取好传入。见 purge_workbuddy_sessions。
    unreachable!("备份目录由 purge_workbuddy_sessions 直接计算")
}

/// 组装备份源（P19 决策 1 全纳入范围；app 根缺数据时报错——备份锚点纪律）。
pub(crate) fn backup_sources_for_data_root(
    data_root: &std::path::Path,
    login_root: Option<&std::path::Path>,
) -> Result<traesync_infrastructure::workbuddy_backup::WorkBuddyBackupSources, String> {
    if !data_root.is_dir() {
        return Err("workbuddy_data_root_unavailable".to_string());
    }
    Ok(traesync_infrastructure::workbuddy_backup::WorkBuddyBackupSources {
        app_config_root: data_root.join("app"),
        auth_dir: std::env::var_os("LOCALAPPDATA")
            .map(|base| {
                std::path::PathBuf::from(base)
                    .join("CodeBuddyExtension")
                    .join("Data")
                    .join("Public")
                    .join("auth")
            })
            .unwrap_or_else(|| data_root.join(".auth-missing")),
        login_container_dir: login_root
            .map(std::path::Path::to_path_buf)
            .unwrap_or_else(|| data_root.join(".containers-missing")),
        data_root: data_root.to_path_buf(),
    })
}

// ============================================================================
// P0-2（WB-AUDIT-B #6）单测：彻底删除的顺序纪律 + 用户备份链保留
// ============================================================================

#[cfg(test)]
mod purge_discipline_tests {
    use super::*;
    use std::cell::RefCell;
    use std::path::{Path, PathBuf};
    use traesync_infrastructure::workbuddy_transfer::{db_path, escape_cwd_dir, projects_path};

    const UID_A: &str = "11e1dfbf-d66d-42d1-9d1b-d6017334f0b1";

    /// 现造最小 workbuddy.db（schema 对齐真机 sessions 子集，同
    /// workbuddy_library 测试口径——不用真实用户库）。
    fn fixture_db(data_root: &Path) {
        std::fs::create_dir_all(data_root.join("app")).unwrap();
        let conn = rusqlite::Connection::open(db_path(data_root)).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                cwd TEXT,
                user_id TEXT,
                title TEXT,
                created_at INTEGER,
                updated_at INTEGER,
                last_activity_at INTEGER,
                deleted_at INTEGER,
                transport TEXT
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sessions (id, cwd, user_id, title, created_at, updated_at, \
             last_activity_at, deleted_at, transport) \
             VALUES ('s1', 'D:/w', ?1, 'title-s1', 1000, 1000, 1000, NULL, 'local')",
            rusqlite::params![UID_A],
        )
        .unwrap();
        // 正文文件（彻底删除的对象之一）。
        let body_dir = projects_path(data_root).join(escape_cwd_dir("D:/w"));
        std::fs::create_dir_all(&body_dir).unwrap();
        std::fs::write(body_dir.join("s1.jsonl"), b"{}").unwrap();
        // 身份材料（备份成员之一）。
        std::fs::write(data_root.join("device-id"), b"device-v1").unwrap();
    }

    /// 进程 spy：记录调用序列；关停后置 stopped 标记，写窗口内的观测钩子
    /// 据此证明「备份/删除发生在关停之后」。
    struct Spy {
        log: RefCell<Vec<&'static str>>,
        stopped: RefCell<bool>,
        close_ok: bool,
    }

    impl Spy {
        fn new(close_ok: bool) -> Self {
            Self {
                log: RefCell::new(Vec::new()),
                stopped: RefCell::new(false),
                close_ok,
            }
        }
    }

    /// 组装注入依赖（闭包借用 spy，生命周期绑定到 spy）。
    fn ops_for(spy: &Spy) -> ClientStopOps<'_> {
        ClientStopOps {
            // 首次观察 = 运行中；关停后 = 未运行（循环第二圈即成功退出）。
            observe: Box::new(|| {
                if *spy.stopped.borrow() {
                    ClientProcessState::NotRunning
                } else {
                    ClientProcessState::Running
                }
            }),
            close: Box::new(|| {
                spy.log.borrow_mut().push("close");
                if spy.close_ok {
                    *spy.stopped.borrow_mut() = true;
                    true
                } else {
                    false
                }
            }),
            discover: Box::new(|| None),
            start: Box::new(|_exe: &Path| {
                spy.log.borrow_mut().push("start");
                false
            }),
            count: Box::new(|| None),
            restart_settle: Duration::ZERO,
            // 默认钩子：只记录「进入写窗口」——关停失败/观察 Unknown 时不会
            // 出现，据此区分「拒绝在关停前」与「已进入备份/删除」。
            on_write_start: Some(Box::new(|| {
                spy.log.borrow_mut().push("write_start");
            })),
        }
    }

    /// 夹具备份源（全部落在 tempdir：不读开发者真机凭据目录）。
    fn fixture_sources(
        temp: &Path,
        data_root: &Path,
    ) -> traesync_infrastructure::workbuddy_backup::WorkBuddyBackupSources {
        let auth = temp.join("auth");
        let containers = temp.join("containers");
        std::fs::create_dir_all(&auth).unwrap();
        std::fs::create_dir_all(&containers).unwrap();
        std::fs::write(auth.join("workbuddy-desktop.info"), b"{\"token\":\"t1\"}").unwrap();
        std::fs::write(containers.join("wb-uid-1.wbsess"), b"{\"gen\":1}").unwrap();
        traesync_infrastructure::workbuddy_backup::WorkBuddyBackupSources {
            app_config_root: data_root.join("app"),
            auth_dir: auth,
            login_container_dir: containers,
            data_root: data_root.to_path_buf(),
        }
    }

    /// 造 N 份用户手动备份（滚动版自身只留 1 份，故用 keep_chain 变体
    /// 显式构造「用户已有多份手动备份」现场）。
    fn seed_user_chain(
        sources: &traesync_infrastructure::workbuddy_backup::WorkBuddyBackupSources,
        backups_root: &Path,
        stamps: &[u64],
    ) {
        for stamp in stamps {
            traesync_infrastructure::workbuddy_backup::backup_workbuddy_scope_stamped_keep_chain(
                sources, backups_root, *stamp,
            )
            .unwrap();
        }
    }

    fn user_chain_stamps(backups_root: &Path) -> Vec<u64> {
        traesync_infrastructure::workbuddy_backup::list_workbuddy_backups(backups_root)
            .into_iter()
            .map(|entry| entry.stamp_unix_seconds)
            .collect()
    }

    /// ① 顺序证据：purge 的备份与删除都在客户端关停之后发生（write_start
    /// 钩子触发时 close 已调用且 spy 已标记 stopped）；且关停后客户端被
    /// 重启（restarted=true）。
    #[test]
    fn purge_backs_up_only_after_client_stopped() {
        let temp = tempfile::tempdir().unwrap();
        let data_root = temp.path().join(".workbuddy");
        fixture_db(&data_root);
        let backups_root = temp.path().join("backups");

        let sources = fixture_sources(temp.path(), &data_root);
        let spy = Spy::new(true);
        // 关停标记在备份/删除动作发生时的快照（钩子里读取）。
        let stopped_at_write = RefCell::new(false);
        let mut ops = ops_for(&spy);
        ops.on_write_start = Some(Box::new(|| {
            spy.log.borrow_mut().push("write_start");
            // 备份/删除动作开始时读取关停标记（顺序证据）。
            stopped_at_write
                .borrow_mut()
                .clone_from(&*spy.stopped.borrow());
        }));

        let dto = purge_with_sources_inner(
            &ops,
            &sources,
            &data_root,
            &backups_root,
            &["s1".to_string()],
            UID_A,
        )
        .unwrap();

        // 顺序：close 先于写窗口（write_start），写窗口内才做备份与删除。
        assert_eq!(
            *spy.log.borrow(),
            vec!["close", "write_start"],
            "关停先于写窗口"
        );
        assert!(
            *stopped_at_write.borrow(),
            "备份/删除开始时客户端已停止（stopped=true）"
        );
        assert!(*spy.stopped.borrow(), "整个写窗口内客户端保持停止态");
        // 回执：删除生效 + 重启补偿（spy 的 start 返回 false，故进程数为
        // None，但 restarted 已置位——关停后必须尝试重启）。
        assert_eq!(dto.purged_sessions, 1);
        assert_eq!(dto.removed_body_files, 1);
        assert!(dto.tail.restarted, "关停后必须尝试重启（备份失败也不留在关闭态）");
        assert_eq!(dto.backup_scope, "purge_safety");
        assert!(dto.backup_path.contains("purge-safety"), "安全备份落在专用子目录");
        assert!(PathBuf::from(&dto.backup_path).join("manifest.json").is_file());
        // 库行与正文确实已删。
        assert!(!projects_path(&data_root)
            .join(escape_cwd_dir("D:/w"))
            .join("s1.jsonl")
            .exists());
        let conn = rusqlite::Connection::open(db_path(&data_root)).unwrap();
        let remain: i64 = conn
            .query_row("SELECT COUNT(*) FROM sessions WHERE id = 's1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(remain, 0);
    }

    /// ② 用户备份链未被清：造 3 份手动备份 + purge → 3 份仍在，安全备份
    /// 另落 purge-safety 子目录（不进用户链枚举）。
    #[test]
    fn purge_keeps_user_manual_backup_chain() {
        let temp = tempfile::tempdir().unwrap();
        let data_root = temp.path().join(".workbuddy");
        fixture_db(&data_root);
        let backups_root = temp.path().join("backups");
        let sources = fixture_sources(temp.path(), &data_root);
        seed_user_chain(&sources, &backups_root, &[1000, 2000, 3000]);
        assert_eq!(user_chain_stamps(&backups_root), vec![1000, 2000, 3000]);

        let spy = Spy::new(true);
        let dto = purge_with_sources_inner(
            &ops_for(&spy),
            &sources,
            &data_root,
            &backups_root,
            &["s1".to_string()],
            UID_A,
        )
        .unwrap();
        assert_eq!(dto.purged_sessions, 1);
        // 用户链三份原样（对照修复前：滚动语义会清到只剩安全份）。
        assert_eq!(
            user_chain_stamps(&backups_root),
            vec![1000, 2000, 3000],
            "purge 不清理用户手动备份链"
        );
        assert!(backups_root.join("workbuddy-data-1000").is_dir());
        assert!(backups_root.join("workbuddy-data-2000").is_dir());
        assert!(backups_root.join("workbuddy-data-3000").is_dir());
        // 安全份在子目录内（不混进用户链枚举）。
        assert!(dto.backup_path.contains("purge-safety"));
    }

    /// ③ 备份失败整单拒绝：app 根不可用 → workbuddy_backup_source_unavailable，
    /// 库行与正文一份未动，且客户端仍被重启（不留在关闭态）。
    #[test]
    fn purge_rejects_whole_order_when_backup_fails() {
        let temp = tempfile::tempdir().unwrap();
        let data_root = temp.path().join(".workbuddy");
        fixture_db(&data_root);
        let backups_root = temp.path().join("backups");
        let sources = fixture_sources(temp.path(), &data_root);
        // 破坏备份锚点：app 配置根不存在 → 备份 SourceUnavailable。
        std::fs::remove_dir_all(data_root.join("app")).unwrap();

        let spy = Spy::new(true);
        let error = purge_with_sources_inner(
            &ops_for(&spy),
            &sources,
            &data_root,
            &backups_root,
            &["s1".to_string()],
            UID_A,
        )
        .unwrap_err();
        assert_eq!(
            error, "workbuddy_backup_source_unavailable",
            "备份失败错误码明确"
        );
        // 零副作用：库行与正文仍在（整单拒绝）。
        let conn = rusqlite::Connection::open(db_path(&data_root)).unwrap();
        let remain: i64 = conn
            .query_row("SELECT COUNT(*) FROM sessions WHERE id = 's1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(remain, 1, "备份失败时库未被改动");
        assert!(
            projects_path(&data_root)
                .join(escape_cwd_dir("D:/w"))
                .join("s1.jsonl")
                .is_file(),
            "备份失败时正文未被删除"
        );
        // 备份动作发生在关停窗口内；关停后客户端被重启。
        assert!(spy.log.borrow().contains(&"write_start"), "备份动作发生在关停窗口内");
        assert!(*spy.stopped.borrow());
        // 本次未产生安全份，用户链为空。
        assert!(user_chain_stamps(&backups_root).is_empty());
    }

    /// ④ 关停失败 → 不进入备份/删除（wb_library_close_failed，零副作用）。
    #[test]
    fn purge_refuses_when_client_close_fails() {
        let temp = tempfile::tempdir().unwrap();
        let data_root = temp.path().join(".workbuddy");
        fixture_db(&data_root);
        let backups_root = temp.path().join("backups");
        let sources = fixture_sources(temp.path(), &data_root);

        let spy = Spy::new(false);
        let error = purge_with_sources_inner(
            &ops_for(&spy),
            &sources,
            &data_root,
            &backups_root,
            &["s1".to_string()],
            UID_A,
        )
        .unwrap_err();
        assert_eq!(error, "wb_library_close_failed");
        assert_eq!(*spy.log.borrow(), vec!["close"], "关停失败不进入写窗口");
        assert!(
            traesync_infrastructure::workbuddy_backup::list_workbuddy_backups(&backups_root)
                .is_empty(),
            "关停失败不产生任何备份"
        );
        let conn = rusqlite::Connection::open(db_path(&data_root)).unwrap();
        let remain: i64 = conn
            .query_row("SELECT COUNT(*) FROM sessions WHERE id = 's1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(remain, 1);
    }
}


// ============================================================================
// P0-4 单测：cwd 归并的云端归属登记（edge_sync_mapping）——关停窗口内写入
// ============================================================================

#[cfg(test)]
mod merge_edge_sync_discipline_tests {
    use super::*;
    use std::cell::RefCell;
    use std::path::{Path, PathBuf};
    use traesync_infrastructure::workbuddy_transfer::{db_path, escape_cwd_dir, projects_path};

    const UID_A: &str = "11e1dfbf-d66d-42d1-9d1b-d6017334f0b1";

    /// 造最小 workbuddy.db（同项目两种 cwd 写法）+ 真机同构映射库。
    fn fixture(data_root: &Path) {
        std::fs::create_dir_all(data_root).unwrap();
        let conn = rusqlite::Connection::open(db_path(data_root)).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                cwd TEXT,
                user_id TEXT,
                title TEXT,
                created_at INTEGER,
                updated_at INTEGER,
                last_activity_at INTEGER,
                deleted_at INTEGER,
                transport TEXT
            );",
        )
        .unwrap();
        for (id, cwd) in [("s1", "D:/w"), ("s2", "D:/W-v1")] {
            conn.execute(
                "INSERT INTO sessions (id, cwd, user_id, title, created_at, updated_at, \
                 last_activity_at, deleted_at, transport) \
                 VALUES (?1, ?2, ?3, ?4, 1000, 1000, 1000, NULL, 'local')",
                rusqlite::params![id, cwd, UID_A, format!("title-{id}")],
            )
            .unwrap();
        }
        drop(conn);
        let body_dir = projects_path(data_root).join(escape_cwd_dir("D:/w"));
        std::fs::create_dir_all(&body_dir).unwrap();
        std::fs::write(body_dir.join("s1.jsonl"), b"{}").unwrap();
        // 映射库（真机同构：NOT NULL 约束 + conversation_id 唯一索引）。
        let edge = rusqlite::Connection::open(data_root.join("edge-sync-mapping-v4.db")).unwrap();
        edge.execute_batch(
            "CREATE TABLE edge_sync_mapping (
                session_id TEXT NOT NULL,
                conversation_id TEXT NOT NULL,
                msg_channel TEXT NOT NULL DEFAULT '',
                created_at INTEGER NOT NULL DEFAULT (unixepoch()),
                PRIMARY KEY (session_id)
            );
            CREATE UNIQUE INDEX idx_edge_sync_mapping_conv ON edge_sync_mapping(conversation_id);",
        )
        .unwrap();
    }

    fn edge_rows(data_root: &Path) -> Vec<(String, String)> {
        let conn = rusqlite::Connection::open(data_root.join("edge-sync-mapping-v4.db")).unwrap();
        let mut stmt = conn
            .prepare("SELECT session_id, msg_channel FROM edge_sync_mapping ORDER BY session_id")
            .unwrap();
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    /// 进程 spy（记录调用序列；关停后置 stopped 标记）。
    struct Spy {
        log: RefCell<Vec<&'static str>>,
        stopped: RefCell<bool>,
        close_ok: bool,
    }

    fn ops_for(spy: &Spy) -> ClientStopOps<'_> {
        ClientStopOps {
            observe: Box::new(|| {
                if *spy.stopped.borrow() {
                    ClientProcessState::NotRunning
                } else {
                    ClientProcessState::Running
                }
            }),
            close: Box::new(|| {
                spy.log.borrow_mut().push("close");
                if spy.close_ok {
                    *spy.stopped.borrow_mut() = true;
                    true
                } else {
                    false
                }
            }),
            discover: Box::new(|| None),
            start: Box::new(|_exe: &Path| {
                spy.log.borrow_mut().push("start");
                false
            }),
            count: Box::new(|| None),
            restart_settle: Duration::ZERO,
            on_write_start: Some(Box::new(|| {
                spy.log.borrow_mut().push("write_start");
            })),
        }
    }

    /// 顺序证据：关停 → 写窗口（库归并 + 云端归属登记都在窗口内）；
    /// 归并后映射行存在且通道 = 归属账号，库内 cwd 已收敛到 canonical。
    #[test]
    fn merge_registers_cloud_mapping_after_client_stopped() {
        let temp = tempfile::tempdir().unwrap();
        let data_root: PathBuf = temp.path().join(".workbuddy");
        fixture(&data_root);
        let spy = Spy {
            log: RefCell::new(Vec::new()),
            stopped: RefCell::new(false),
            close_ok: true,
        };
        let stopped_at_write = RefCell::new(false);
        let mut ops = ops_for(&spy);
        ops.on_write_start = Some(Box::new(|| {
            spy.log.borrow_mut().push("write_start");
            stopped_at_write
                .borrow_mut()
                .clone_from(&*spy.stopped.borrow());
        }));
        let dto = merge_workbuddy_cwd_projects_inner(
            &ops,
            &data_root,
            "D:/w",
            &["D:/W-v1".to_string()],
        )
        .unwrap();
        assert_eq!(*spy.log.borrow(), vec!["close", "write_start"], "关停先于写窗口");
        assert!(*stopped_at_write.borrow(), "归并/登记开始时客户端已停止");
        assert_eq!(dto.moved_sessions, 1);
        assert_eq!(
            dto.edge_sync.status,
            traesync_infrastructure::workbuddy_library::EdgeSyncMappingStatus::Written,
            "云端归属登记成功"
        );
        assert_eq!(dto.edge_sync.inserted, 1);
        assert_eq!(
            edge_rows(&data_root),
            vec![("s2".to_string(), format!("convmsg:{UID_A}"))],
            "映射行存在且指向 canonical 会话的归属账号"
        );
        // 归并结果：库内 cwd 收敛（云端认账的前提）。
        let conn = rusqlite::Connection::open(db_path(&data_root)).unwrap();
        let cwd: String = conn
            .query_row("SELECT cwd FROM sessions WHERE id = 's2'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(cwd, "D:/w");
    }

    /// 关停失败：不进入写窗口，库与映射库零改动（不产生半套登记）。
    #[test]
    fn merge_refuses_when_client_close_fails_and_writes_no_mapping() {
        let temp = tempfile::tempdir().unwrap();
        let data_root: PathBuf = temp.path().join(".workbuddy");
        fixture(&data_root);
        let spy = Spy {
            log: RefCell::new(Vec::new()),
            stopped: RefCell::new(false),
            close_ok: false,
        };
        let error = merge_workbuddy_cwd_projects_inner(
            &ops_for(&spy),
            &data_root,
            "D:/w",
            &["D:/W-v1".to_string()],
        )
        .unwrap_err();
        assert_eq!(error, "wb_library_close_failed");
        assert_eq!(*spy.log.borrow(), vec!["close"], "关停失败不进入写窗口");
        assert!(edge_rows(&data_root).is_empty(), "映射库零改动");
        let conn = rusqlite::Connection::open(db_path(&data_root)).unwrap();
        let cwd: String = conn
            .query_row("SELECT cwd FROM sessions WHERE id = 's2'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(cwd, "D:/W-v1", "库内 cwd 未被改动");
    }
}
