//! P19-B3：WorkBuddy 主库域移植（workbuddy.db 索引 + projects jsonl 正文）。
//!
//! 移植依据：p19-architecture-draft §4 + ADR-0037「对话库/收编/归并」行 +
//! 信息架构草案 §2 库域 18 条（矩阵 #58-#75 的 WB 对应面）。
//!
//! 协议事实（workbuddy_transfer.rs 头注 + .scratch/workbuddy-survey 实测）：
//! - `workbuddy.db`：明文 SQLite WAL，daemon 持有的活库；sessions 表按
//!   `user_id` 隔离、`transport='local'/'cloud'` 双态、`deleted_at` 软删除；
//! - 正文：`projects/<escape_cwd_dir(cwd)>/<sessionId>.jsonl`，全局共享
//!   （不带归属），jsonl 每行一个 JSON 对象（`type`/`timestamp`/`role`/
//!   `content` 数组块）；
//! - **红线：`transport='cloud'` 一律不写**（本模块全部写 SQL 均带
//!   `AND transport = 'local'`）；**红线：禁止客户端运行中写库**（写操作
//!   前进程纪律由组合根命令编排：完全退出 → 写 → 重启，同 B1 过户）。
//!
//! 与 TRAE master_archive 的复用关系：事务纪律状态机共用
//! [`crate::archive_tx::run_archive_transaction`]（归属重校验 → 事务 →
//! CommitOutcomeUnknown → 提交后读回校验）；连接层差异（明文无 key 探测）
//! 收在 [`open_readwrite`] 一个函数里。备份前置（滚动单份）由组合根在
//! 彻底删除入口调用 [`crate::workbuddy_backup`] 完成（软删除可逆、归并
//! 单事务回滚，按 P17-A3 触发点收敛语义不自动备份）。

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Duration;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::archive_tx::{numbered_placeholders, run_archive_transaction};
use crate::workbuddy_transfer::{db_path, escape_cwd_dir, projects_path, validate_schema};

/// cwd 转义与路径推导复用 B1 过户模块（单一事实来源）。
pub use crate::workbuddy_transfer::escape_cwd_dir as escape_cwd;

/// 库域错误（组合根只暴露稳定错误码，不透传内部细节）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkBuddyLibraryError {
    /// workbuddy.db 不存在（数据根未初始化）。
    DbMissing,
    /// workbuddy.db 打开失败（损坏/被独占）。
    DbUnavailable,
    /// sessions 表结构不符（schema 漂移防御，同 B1 validate_schema）。
    SchemaInvalid,
    /// 读路径 SQL 失败。
    ReadFailed,
    /// 写路径 SQL 失败（事务已回滚，库保持操作前状态）。
    WriteFailed,
    /// SQLite 返回提交错误，无法证明事务最终持久状态。
    CommitOutcomeUnknown,
    /// 事务已提交，但提交后读回校验未通过。
    CommittedNeedsAttention,
    /// 归并参数无效（无变体 / 规范 cwd 在变体集合中）。
    MergeInvalid,
    /// 归并目标解析不到库内任何真实 cwd（P0-1：入参既非库内 cwd、转义名也对不上）。
    MergeTargetUnresolved,
    /// 归并目标解析到多个不同真实 cwd（转义规则非单射，不得随手取一个）。
    MergeTargetAmbiguous,
}

impl WorkBuddyLibraryError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::DbMissing => "wb_library_db_missing",
            Self::DbUnavailable => "wb_library_db_unavailable",
            Self::SchemaInvalid => "wb_library_schema_invalid",
            Self::ReadFailed => "wb_library_read_failed",
            Self::WriteFailed => "wb_library_write_failed",
            Self::CommitOutcomeUnknown => "wb_library_commit_outcome_unknown",
            Self::CommittedNeedsAttention => "wb_library_committed_needs_attention",
            Self::MergeInvalid => "wb_library_merge_invalid",
            Self::MergeTargetUnresolved => "workbuddy_merge_target_unresolved",
            Self::MergeTargetAmbiguous => "workbuddy_merge_target_ambiguous",
        }
    }
}

/// 读写连接（明文库：直接 open；busy_timeout 与 daemon 写入错峰，绝不长锁）。
fn open_readwrite(db: &Path) -> Result<Connection, WorkBuddyLibraryError> {
    if !db.is_file() {
        return Err(WorkBuddyLibraryError::DbMissing);
    }
    let conn = Connection::open(db).map_err(|_| WorkBuddyLibraryError::DbUnavailable)?;
    conn.busy_timeout(Duration::from_secs(10))
        .map_err(|_| WorkBuddyLibraryError::DbUnavailable)?;
    Ok(conn)
}

/// 只读连接（WAL 读并发安全，可在线读取——不要求客户端退出）。
fn open_read_only(db: &Path) -> Result<Connection, WorkBuddyLibraryError> {
    if !db.is_file() {
        return Err(WorkBuddyLibraryError::DbMissing);
    }
    Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| WorkBuddyLibraryError::DbUnavailable)
}

/// 毫秒/秒双单位时间戳归一化为秒（master_stats 同口径）。
fn normalize_timestamp_to_seconds(raw: i64) -> i64 {
    if raw > 1_000_000_000_000 {
        raw / 1000
    } else {
        raw
    }
}

// ===== 统计（总览库统计卡 + 主库卡数据源；矩阵 #64） =====

/// WB 库聚合统计（全库口径 + 软删规模；DTO 直接序列化形态）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LibraryStats {
    /// 库内出现过的账号数（distinct sessions.user_id 非空）。
    pub account_count: u64,
    /// 会话总数（非软删；全部账号）。
    pub session_count: u64,
    /// 软删除会话数（deleted_at IS NOT NULL；UI 隐藏但占用库）。
    pub soft_deleted_session_count: u64,
    /// 项目数（cwd 维度 distinct；非软删会话）。
    pub project_count: u64,
    /// projects 正文目录磁盘字节（递归统计；目录缺失为 0）。
    pub projects_dir_bytes: u64,
    /// 最近会话活跃时间（秒）；无会话为 None。
    pub last_active_unix_seconds: Option<i64>,
}

/// 读取库统计（只读、在线；软删行不计入可见计数但单独报告规模）。
pub fn read_library_stats(
    data_root: &Path,
) -> Result<LibraryStats, WorkBuddyLibraryError> {
    let db = db_path(data_root);
    let conn = open_read_only(&db)?;
    read_library_stats_inner(&conn, &projects_path(data_root))
}

fn read_library_stats_inner(
    conn: &Connection,
    projects_root: &Path,
) -> Result<LibraryStats, WorkBuddyLibraryError> {
    let count = |sql: &str| -> Result<u64, WorkBuddyLibraryError> {
        conn.query_row(sql, [], |row| Ok(row.get::<_, i64>(0)?.max(0) as u64))
            .map_err(|_| WorkBuddyLibraryError::ReadFailed)
    };
    let account_count = count(
        "SELECT COUNT(DISTINCT user_id) FROM sessions WHERE user_id IS NOT NULL AND user_id != ''",
    )?;
    let session_count = count("SELECT COUNT(*) FROM sessions WHERE deleted_at IS NULL")?;
    let soft_deleted_session_count = count("SELECT COUNT(*) FROM sessions WHERE deleted_at IS NOT NULL")?;
    let project_count = count(
        "SELECT COUNT(DISTINCT cwd) FROM sessions WHERE deleted_at IS NULL AND cwd != ''",
    )?;
    let last_active: Option<i64> = conn
        .query_row(
            "SELECT MAX(COALESCE(last_activity_at, updated_at, created_at)) FROM sessions \
             WHERE deleted_at IS NULL",
            [],
            |row| row.get(0),
        )
        .map_err(|_| WorkBuddyLibraryError::ReadFailed)?;
    Ok(LibraryStats {
        account_count,
        session_count,
        soft_deleted_session_count,
        project_count,
        projects_dir_bytes: dir_size_recursive(projects_root),
        last_active_unix_seconds: last_active.map(normalize_timestamp_to_seconds),
    })
}

/// 目录磁盘字节合计（递归；不可读项按 0 计——统计口径，fail-soft）。
fn dir_size_recursive(dir: &Path) -> u64 {
    let mut total = 0;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    for entry in entries.flatten() {
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if metadata.is_dir() {
            total += dir_size_recursive(&entry.path());
        } else if metadata.is_file() {
            total += metadata.len();
        }
    }
    total
}

// ===== 会话浏览（按账号过滤 + cwd 分组；矩阵 #63 视图面） =====

/// 会话行（列表 DTO；不含正文内容）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionRow {
    pub session_id: String,
    pub title: String,
    /// 云同步标记（transport='cloud' 行只读展示，写操作红线不碰）。
    pub transport: String,
    /// 是否软删除（deleted_at IS NOT NULL；UI 默认隐藏）。
    pub deleted: bool,
    /// 最近活跃（秒；缺失回退 created_at 再缺失为 None）。
    pub last_active_unix_seconds: Option<i64>,
}

/// cwd 分组（WB 的"项目"= cwd 转义目录维度；对齐 TRAE 项目分组 DTO 形状）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CwdGroup {
    /// 原始 cwd（归并/过户操作入口的稳定键）。
    pub cwd: String,
    /// 转义目录名（projects/<escaped>）。
    pub escaped_dir: String,
    pub session_count: u64,
    pub last_active_unix_seconds: Option<i64>,
    pub sessions: Vec<SessionRow>,
}

/// 按账号列出会话（cwd 分组；uid=None 时返回全部账号，include_deleted
/// 控制软删行——软删行过户/体检视图需要，常规浏览隐藏）。
pub fn list_sessions(
    data_root: &Path,
    user_id: Option<&str>,
    include_deleted: bool,
) -> Result<Vec<CwdGroup>, WorkBuddyLibraryError> {
    let db = db_path(data_root);
    let conn = open_read_only(&db)?;
    list_sessions_inner(&conn, user_id, include_deleted)
}

fn list_sessions_inner(
    conn: &Connection,
    user_id: Option<&str>,
    include_deleted: bool,
) -> Result<Vec<CwdGroup>, WorkBuddyLibraryError> {
    let mut sql = String::from(
        "SELECT id, COALESCE(custom_title, title, ''), transport, deleted_at, \
         COALESCE(last_activity_at, updated_at, created_at), cwd \
         FROM sessions WHERE 1=1",
    );
    let mut params: Vec<rusqlite::types::Value> = Vec::new();
    if let Some(uid) = user_id {
        sql.push_str(&format!(" AND user_id = ?{}", params.len() + 1));
        params.push(rusqlite::types::Value::Text(uid.to_string()));
    }
    if !include_deleted {
        sql.push_str(" AND deleted_at IS NULL");
    }
    sql.push_str(" ORDER BY 5 DESC");
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|_| WorkBuddyLibraryError::ReadFailed)?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(params), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<i64>>(3)?,
                row.get::<_, Option<i64>>(4)?,
                row.get::<_, String>(5)?,
            ))
        })
        .map_err(|_| WorkBuddyLibraryError::ReadFailed)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| WorkBuddyLibraryError::ReadFailed)?;

    // cwd 分组（保持时间倒序插入序；组间按组内最近活跃倒序）。
    let mut order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, CwdGroup> = HashMap::new();
    for (id, title, transport, deleted_at, last_active, cwd) in rows {
        let group = groups.entry(cwd.clone()).or_insert_with(|| {
            order.push(cwd.clone());
            CwdGroup {
                escaped_dir: escape_cwd_dir(&cwd),
                session_count: 0,
                last_active_unix_seconds: None,
                sessions: Vec::new(),
                cwd,
            }
        });
        group.session_count += 1;
        let last_active_seconds = last_active.map(normalize_timestamp_to_seconds);
        if group.last_active_unix_seconds.is_none() {
            group.last_active_unix_seconds = last_active_seconds;
        }
        group.sessions.push(SessionRow {
            session_id: id,
            title,
            transport,
            deleted: deleted_at.is_some(),
            last_active_unix_seconds: last_active_seconds,
        });
    }
    Ok(order
        .into_iter()
        .filter_map(|cwd| groups.remove(&cwd))
        .collect())
}

// ===== 消息读取（索引定位 + jsonl 正文解析；矩阵 #66） =====

/// 单条消息（jsonl 行解析结果；仅暴露阅读面字段）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionMessage {
    /// 行序号（0 起；含跳过行的占位）。
    pub index: usize,
    /// 事件类型原文（"session-meta" / "message" / 其他透传）。
    pub kind: String,
    /// 消息角色（"user"/"assistant"/…；非 message 行为 None）。
    pub role: Option<String>,
    /// 事件时间戳（毫秒原文）。
    pub timestamp_unix_ms: Option<i64>,
    /// 文本内容（content 数组 text 块拼接 / 字符串 content；缺失为 None）。
    pub text: Option<String>,
}

/// 消息读取结果（正文文件缺失是常态降级态，不是错误）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionMessages {
    pub session_id: String,
    pub messages: Vec<SessionMessage>,
    /// 无法按 JSON 解析而被跳过的行数（容错口径，正文只读；整文件口径，不随分页变化）。
    pub skipped_lines: u64,
    /// 正文文件缺失标记（true = messages 为空且文件不存在）。
    pub body_missing: bool,
    /// 本页之前是否还有更早消息（前端据此出「加载更早」）。
    pub has_more: bool,
    /// 已加载的最近条数（本页末尾距文件末尾的条数；下次分页 offset 直接用它）。
    pub message_offset: u64,
}

/// 单页消息条数上限（与 TRAE 主库 MAX_MESSAGES_PER_SESSION 同口径：
/// 正常会话一页取全，超长会话才分页，不改变既有「一次读全」的阅读行为）。
pub const MAX_MESSAGES_PER_PAGE: usize = 2000;

/// 读取会话消息正文（只读）。
///
/// `expected_uid`：Some 时校验归属（UI 常规路径——uid 不匹配拒绝读取，
/// 防止跨账号窥探）；None 为工具侧检查路径（体检/抽验，全库可读）。
pub fn read_session_messages(
    data_root: &Path,
    session_id: &str,
    expected_uid: Option<&str>,
) -> Result<SessionMessages, WorkBuddyLibraryError> {
    read_session_messages_page(data_root, session_id, expected_uid, 0, MAX_MESSAGES_PER_PAGE)
}

/// 读取会话消息**一页**（只读）：`offset` = 已加载的最近条数（0 = 取最新一页），
/// `limit` = 本页上限。回执带 `has_more` 与 `message_offset`。
///
/// 为什么从文件末尾往前取：jsonl 是追加写的，阅读方向是「最新在前、向上翻更早」，
/// 与 TRAE 主库 read_master_session_messages_page 同一分页语义（前端前置拼接）。
pub fn read_session_messages_page(
    data_root: &Path,
    session_id: &str,
    expected_uid: Option<&str>,
    offset: usize,
    limit: usize,
) -> Result<SessionMessages, WorkBuddyLibraryError> {
    let db = db_path(data_root);
    let conn = open_read_only(&db)?;
    let row: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT cwd, user_id FROM sessions WHERE id = ?1",
            [session_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .map(Some)
        .or_else(|error| match error {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(other),
        })
        .map_err(|_| WorkBuddyLibraryError::ReadFailed)?;
    let Some((cwd, owner)) = row else {
        return Err(WorkBuddyLibraryError::ReadFailed);
    };
    if let Some(uid) = expected_uid {
        if owner.as_deref() != Some(uid) {
            // 归属不符：与"会话不存在"同响应（不泄露他人会话存在性）。
            return Err(WorkBuddyLibraryError::ReadFailed);
        }
    }
    let body = projects_path(data_root)
        .join(escape_cwd_dir(&cwd))
        .join(format!("{session_id}.jsonl"));
    let Ok(content) = std::fs::read_to_string(&body) else {
        return Ok(SessionMessages {
            session_id: session_id.to_string(),
            messages: Vec::new(),
            skipped_lines: 0,
            body_missing: true,
            has_more: false,
            message_offset: 0,
        });
    };
    Ok(paginate_messages(
        parse_session_messages(session_id, &content),
        offset,
        limit,
    ))
}

/// jsonl 内容解析（逐行 JSON；抽取 kind/role/timestamp/text 阅读面字段）。
fn parse_session_messages(session_id: &str, content: &str) -> SessionMessages {
    let mut messages = Vec::new();
    let mut skipped = 0u64;
    for (index, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            skipped += 1;
            continue;
        };
        let kind = value
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let role = value
            .get("role")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let timestamp_unix_ms = value.get("timestamp").and_then(|v| v.as_i64());
        let text = extract_message_text(&value);
        messages.push(SessionMessage {
            index,
            kind,
            role,
            timestamp_unix_ms,
            text,
        });
    }
    SessionMessages {
        session_id: session_id.to_string(),
        messages,
        skipped_lines: skipped,
        body_missing: false,
        has_more: false, // 整文件口径：分页信息由 paginate_messages 覆盖
        message_offset: 0,
    }
}

/// 整文件解析结果 → 一页（从末尾往前数 `offset` 条，再取 `limit` 条）。
///
/// `message_offset` 回填「已加载最近 N 条」= 本页末尾到文件末尾的条数，
/// 前端下次分页直接把它当 `offset` 传回，不需要自己累加（避免两处口径漂移）。
fn paginate_messages(all: SessionMessages, offset: usize, limit: usize) -> SessionMessages {
    let total = all.messages.len();
    let end = total.saturating_sub(offset);
    let start = end.saturating_sub(limit.max(1));
    let messages: Vec<SessionMessage> = all
        .messages
        .into_iter()
        .skip(start)
        .take(end - start)
        .collect();
    SessionMessages {
        session_id: all.session_id,
        messages,
        skipped_lines: all.skipped_lines,
        body_missing: all.body_missing,
        has_more: start > 0,
        message_offset: (total - start) as u64,
    }
}

/// 文本抽取：content 为字符串直取；为数组时拼接带 `text` 字段的块
/// （真机样例形态 `{"type":"input_text","text":"…"}`）；其余形态 None。
fn extract_message_text(value: &serde_json::Value) -> Option<String> {
    match value.get("content") {
        Some(serde_json::Value::String(text)) => Some(text.clone()),
        Some(serde_json::Value::Array(blocks)) => {
            let mut parts = Vec::new();
            for block in blocks {
                if let Some(text) = block.get("text").and_then(|t| t.as_str()) {
                    parts.push(text.to_string());
                }
            }
            if parts.is_empty() {
                None
            } else {
                Some(parts.join("\n"))
            }
        }
        _ => None,
    }
}

// ===== 软删除（写路径；进程纪律由组合根保证，矩阵 #60） =====

/// 软删除回执（UPDATE deleted_at；可逆——恢复入口走同款 UPDATE 置 NULL）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftDeleteOutcome {
    /// 实际置为软删除的行数（已软删行不重复计数）。
    pub deleted_sessions: usize,
    /// 未命中（不属于该账号 / cloud / 已不存在）而被跳过的 ID 数。
    pub skipped_ids: usize,
}

/// 软删除会话（**破坏性写前纪律：组合根必须先让客户端完全退出**）。
///
/// 事务纪律：归属重校验（ID 必须属于该账号且 transport='local'——界面 ID
/// 可能过期）→ 单事务 UPDATE deleted_at → CommitOutcomeUnknown → 提交后
/// 读回校验。红线：cloud 行任何情况下不碰。
pub fn soft_delete_sessions(
    data_root: &Path,
    session_ids: &[String],
    user_id: &str,
    deleted_at_unix_ms: i64,
) -> Result<SoftDeleteOutcome, WorkBuddyLibraryError> {
    if session_ids.is_empty() {
        return Ok(SoftDeleteOutcome {
            deleted_sessions: 0,
            skipped_ids: 0,
        });
    }
    let db = db_path(data_root);
    validate_schema(&db).map_err(|_| WorkBuddyLibraryError::SchemaInvalid)?;
    let conn = open_readwrite(&db)?;
    let (_authorized_ids, deleted_sessions) = run_archive_transaction(
        &conn,
        || WorkBuddyLibraryError::WriteFailed,
        |tx| -> Result<(Vec<String>, usize), WorkBuddyLibraryError> {
            // 归属重校验：只保留本账号 local 且尚未软删的行（cloud/他人/
            // 不存在/已软删 ID 跳过——已软删行无需重复置位，且提交后读回
            // 校验按本次置位集合核对，混入已删行会误报）。
            let owner_param = session_ids.len() + 1;
            let transport_param = session_ids.len() + 2;
            let sql = format!(
                "SELECT id FROM sessions WHERE id IN ({}) \
                 AND user_id = ?{owner_param} AND transport = ?{transport_param} \
                 AND deleted_at IS NULL",
                numbered_placeholders(session_ids.len(), 1)
            );
            let mut params: Vec<rusqlite::types::Value> = session_ids
                .iter()
                .cloned()
                .map(rusqlite::types::Value::Text)
                .collect();
            params.push(rusqlite::types::Value::Text(user_id.to_string()));
            params.push(rusqlite::types::Value::Text("local".to_string()));
            let mut stmt = tx
                .prepare(&sql)
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?;
            let authorized: Vec<String> = stmt
                .query_map(rusqlite::params_from_iter(params.iter()), |row| row.get(0))
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?;
            if authorized.is_empty() {
                return Ok((Vec::new(), 0));
            }
            let in_clause = numbered_placeholders(authorized.len(), 1);
            let deleted_param = authorized.len() + 1;
            let now_param = authorized.len() + 2;
            let mut update_params: Vec<rusqlite::types::Value> = authorized
                .iter()
                .cloned()
                .map(rusqlite::types::Value::Text)
                .collect();
            update_params.push(rusqlite::types::Value::Text(user_id.to_string()));
            update_params.push(rusqlite::types::Value::Integer(deleted_at_unix_ms));
            let deleted = tx
                .execute(
                    &format!(
                        "UPDATE sessions SET deleted_at = ?{now_param} \
                         WHERE id IN ({in_clause}) AND user_id = ?{deleted_param} \
                         AND transport = 'local' AND deleted_at IS NULL"
                    ),
                    rusqlite::params_from_iter(update_params),
                )
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?;
            Ok((authorized, deleted))
        },
        || WorkBuddyLibraryError::CommitOutcomeUnknown,
        |conn, (authorized, _)| {
            // 提交后读回：授权 ID 的软删位必须全部置上。
            if authorized.is_empty() {
                return Ok(());
            }
            let in_clause = numbered_placeholders(authorized.len(), 1);
            let mut params: Vec<rusqlite::types::Value> = authorized
                .iter()
                .cloned()
                .map(rusqlite::types::Value::Text)
                .collect();
            params.push(rusqlite::types::Value::Integer(deleted_at_unix_ms));
            let now_param = authorized.len() + 1;
            let actual: i64 = conn
                .query_row(
                    &format!(
                        "SELECT COUNT(*) FROM sessions WHERE id IN ({in_clause}) \
                         AND deleted_at = ?{now_param}"
                    ),
                    rusqlite::params_from_iter(params),
                    |row| row.get(0),
                )
                .map_err(|_| WorkBuddyLibraryError::CommittedNeedsAttention)?;
            if actual as usize == authorized.len() {
                Ok(())
            } else {
                Err(WorkBuddyLibraryError::CommittedNeedsAttention)
            }
        },
    )?;
    Ok(SoftDeleteOutcome {
        deleted_sessions,
        skipped_ids: session_ids.len() - deleted_sessions,
    })
}

// ===== 软删恢复（soft_delete_sessions 的逆操作；矩阵 #60 承诺的"可恢复"） =====

/// 软删恢复回执。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RestoreOutcome {
    /// 实际恢复（deleted_at 置 NULL）的行数。
    pub restored_sessions: usize,
    /// 未命中（不属于该账号 / cloud / 未软删 / 已不存在）而跳过的 ID 数。
    pub skipped_ids: usize,
}

/// 恢复软删除会话（**破坏性写前纪律：组合根必须先让客户端完全退出**）。
///
/// 2026-10-28 补齐：此前 `wbSoftDeletedHint` 文案写「软删除会话数（可恢复）」，
/// 而全仓**没有任何恢复命令**——文案承诺了不存在的功能。本函数是那条承诺的
/// 实现：把 `deleted_at` 置回 NULL。
///
/// 事务纪律与软删同款：归属重校验（ID 必须属于该账号且 transport='local'
/// 且**当前处于软删态**）→ 单事务 UPDATE → 提交后读回校验。
/// 红线：cloud 行任何情况下不碰。
pub fn restore_sessions(
    data_root: &Path,
    session_ids: &[String],
    user_id: &str,
) -> Result<RestoreOutcome, WorkBuddyLibraryError> {
    if session_ids.is_empty() {
        return Ok(RestoreOutcome {
            restored_sessions: 0,
            skipped_ids: 0,
        });
    }
    let db = db_path(data_root);
    validate_schema(&db).map_err(|_| WorkBuddyLibraryError::SchemaInvalid)?;
    let conn = open_readwrite(&db)?;
    let (_authorized_ids, restored_sessions) = run_archive_transaction(
        &conn,
        || WorkBuddyLibraryError::WriteFailed,
        |tx| -> Result<(Vec<String>, usize), WorkBuddyLibraryError> {
            // 归属重校验：只保留本账号 local 且**已软删**的行。
            let owner_param = session_ids.len() + 1;
            let transport_param = session_ids.len() + 2;
            let sql = format!(
                "SELECT id FROM sessions WHERE id IN ({}) \
                 AND user_id = ?{owner_param} AND transport = ?{transport_param} \
                 AND deleted_at IS NOT NULL",
                numbered_placeholders(session_ids.len(), 1)
            );
            let mut params: Vec<rusqlite::types::Value> = session_ids
                .iter()
                .cloned()
                .map(rusqlite::types::Value::Text)
                .collect();
            params.push(rusqlite::types::Value::Text(user_id.to_string()));
            params.push(rusqlite::types::Value::Text("local".to_string()));
            let mut stmt = tx
                .prepare(&sql)
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?;
            let authorized: Vec<String> = stmt
                .query_map(rusqlite::params_from_iter(params.iter()), |row| {
                    row.get::<_, String>(0)
                })
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?;
            if authorized.is_empty() {
                return Ok((Vec::new(), 0));
            }
            let in_clause = numbered_placeholders(authorized.len(), 1);
            let update_params: Vec<rusqlite::types::Value> = authorized
                .iter()
                .cloned()
                .map(rusqlite::types::Value::Text)
                .collect();
            let affected = tx
                .execute(
                    &format!("UPDATE sessions SET deleted_at = NULL WHERE id IN ({in_clause})"),
                    rusqlite::params_from_iter(update_params),
                )
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?;
            Ok((authorized, affected))
        },
        || WorkBuddyLibraryError::CommittedNeedsAttention,
        |conn, (ids, _affected)| {
            // 提交后读回校验：**本次恢复的这批 ID** 必须都已不在软删态。
            if ids.is_empty() {
                return Ok(());
            }
            let in_clause = numbered_placeholders(ids.len(), 1);
            let params: Vec<rusqlite::types::Value> = ids
                .iter()
                .cloned()
                .map(rusqlite::types::Value::Text)
                .collect();
            let remaining: i64 = conn
                .query_row(
                    &format!(
                        "SELECT COUNT(*) FROM sessions WHERE id IN ({in_clause}) \
                         AND deleted_at IS NOT NULL"
                    ),
                    rusqlite::params_from_iter(params),
                    |row| row.get(0),
                )
                .map_err(|_| WorkBuddyLibraryError::CommittedNeedsAttention)?;
            if remaining == 0 {
                Ok(())
            } else {
                Err(WorkBuddyLibraryError::CommittedNeedsAttention)
            }
        },
    )?;
    Ok(RestoreOutcome {
        restored_sessions,
        skipped_ids: session_ids.len() - restored_sessions,
    })
}

// ===== 彻底删除（决策 7 单独确认入口；备份前置由组合根完成） =====

/// 彻底删除回执（行删除 + 正文文件删除两个面向的真实规模）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PurgeOutcome {
    /// 删除的索引行数（sessions 硬删除）。
    pub purged_sessions: usize,
    /// 删除的正文文件数。
    pub removed_body_files: usize,
    /// 未找到正文文件的会话数（行已删，文件本来就不在）。
    pub missing_body_files: usize,
    /// 正文文件删除失败的会话 ID（行已删；残留文件由体检孤儿项兜底）。
    pub failed_body_files: Vec<String>,
}

/// 彻底删除会话（**破坏性终点：组合根单次确认 + 备份前置 + 客户端完全
/// 退出后调用**）。行删除走单事务；正文文件删除在提交后进行（文件系统
/// 无事务——失败如实报告，残留文件由体检孤儿项兜底清理）。
pub fn purge_sessions(
    data_root: &Path,
    session_ids: &[String],
    user_id: &str,
) -> Result<PurgeOutcome, WorkBuddyLibraryError> {
    if session_ids.is_empty() {
        return Ok(PurgeOutcome {
            purged_sessions: 0,
            removed_body_files: 0,
            missing_body_files: 0,
            failed_body_files: Vec::new(),
        });
    }
    let db = db_path(data_root);
    validate_schema(&db).map_err(|_| WorkBuddyLibraryError::SchemaInvalid)?;
    let conn = open_readwrite(&db)?;
    let affected: Vec<(String, String)> = run_archive_transaction(
        &conn,
        || WorkBuddyLibraryError::WriteFailed,
        |tx| -> Result<Vec<(String, String)>, WorkBuddyLibraryError> {
            // 归属重校验 + 收集正文定位（id, cwd）——只删本账号 local 行。
            let owner_param = session_ids.len() + 1;
            let transport_param = session_ids.len() + 2;
            let sql = format!(
                "SELECT id, cwd FROM sessions WHERE id IN ({}) \
                 AND user_id = ?{owner_param} AND transport = ?{transport_param}",
                numbered_placeholders(session_ids.len(), 1)
            );
            let mut params: Vec<rusqlite::types::Value> = session_ids
                .iter()
                .cloned()
                .map(rusqlite::types::Value::Text)
                .collect();
            params.push(rusqlite::types::Value::Text(user_id.to_string()));
            params.push(rusqlite::types::Value::Text("local".to_string()));
            let mut stmt = tx
                .prepare(&sql)
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?;
            let affected: Vec<(String, String)> = stmt
                .query_map(rusqlite::params_from_iter(params.iter()), |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?;
            if affected.is_empty() {
                return Ok(Vec::new());
            }
            let ids: Vec<String> = affected.iter().map(|(id, _)| id.clone()).collect();
            let in_clause = numbered_placeholders(ids.len(), 1);
            let deleted = tx
                .execute(
                    &format!(
                        "DELETE FROM sessions WHERE id IN ({in_clause}) \
                         AND transport = 'local'"
                    ),
                    rusqlite::params_from_iter(ids.iter().map(String::as_str)),
                )
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?;
            debug_assert_eq!(deleted, ids.len());
            Ok(affected)
        },
        || WorkBuddyLibraryError::CommitOutcomeUnknown,
        |conn, affected| {
            // 提交后读回：受影响 ID 必须全部消失。
            if affected.is_empty() {
                return Ok(());
            }
            let ids: Vec<String> = affected.iter().map(|(id, _)| id.clone()).collect();
            let in_clause = numbered_placeholders(ids.len(), 1);
            let remain: i64 = conn
                .query_row(
                    &format!("SELECT COUNT(*) FROM sessions WHERE id IN ({in_clause})"),
                    rusqlite::params_from_iter(ids.iter().map(String::as_str)),
                    |row| row.get(0),
                )
                .map_err(|_| WorkBuddyLibraryError::CommittedNeedsAttention)?;
            if remain == 0 {
                Ok(())
            } else {
                Err(WorkBuddyLibraryError::CommittedNeedsAttention)
            }
        },
    )?;

    // 正文文件删除（提交后；文件系统操作无事务，逐文件 best-effort 报告）。
    let projects_root = projects_path(data_root);
    let mut removed = 0usize;
    let mut missing = 0usize;
    let mut failed = Vec::new();
    for (session_id, cwd) in &affected {
        let body = projects_root
            .join(escape_cwd_dir(cwd))
            .join(format!("{session_id}.jsonl"));
        if !body.is_file() {
            missing += 1;
            continue;
        }
        match std::fs::remove_file(&body) {
            Ok(()) => removed += 1,
            Err(_) => failed.push(session_id.clone()),
        }
    }
    Ok(PurgeOutcome {
        purged_sessions: affected.len(),
        removed_body_files: removed,
        missing_body_files: missing,
        failed_body_files: failed,
    })
}

// ===== cwd 归并（同 cwd 不同转义形态归并到规范 cwd；矩阵 #71） =====

/// 云端归属登记状态（P0-4；序列化为稳定小写下划线码）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EdgeSyncMappingStatus {
    /// 已登记（含「全部行已存在」的幂等重复归并——0 新增也是成功）。
    Written,
    /// 数据目录内没有含 `edge_sync_mapping` 表的映射库：跳过并记录（未初始化）。
    DbNotFound,
    /// 映射库/表结构不符或写入失败：跳过并记录稳定错误码（不静默成功）。
    Failed,
    /// 未尝试（测试用「修复前实现副本」专用；生产路径不会出现）。
    NotAttempted,
}

impl EdgeSyncMappingStatus {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Written => "written",
            Self::DbNotFound => "db_not_found",
            Self::Failed => "failed",
            Self::NotAttempted => "not_attempted",
        }
    }
}

/// 归并后的云端归属登记回执（P0-4；字段与参考实现写入语义一一对应）。
///
/// 说明：`edge_sync_mapping` 表**没有 cwd 列**——云端归属是「会话 → 账号通道」
/// 的登记，cwd 收敛只是本地项目维度。因此归并后的登记 = 为被改挂的 local
/// 会话补齐 `convmsg:{归属账号}` 行；已有行（切号/过户遗留）一律不改写。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EdgeSyncMappingReport {
    /// 登记状态（written / db_not_found / failed / not_attempted）。
    pub status: EdgeSyncMappingStatus,
    /// 失败时的稳定错误码（成功/跳过时为 None）。
    pub error_code: Option<String>,
    /// 本次新插入的登记行数。
    pub inserted: usize,
    /// 已存在登记行、按纪律未改写的行数（幂等证据）。
    pub kept: usize,
    /// 归属账号为空（共享会话）而跳过的行数。
    pub skipped_no_owner: usize,
    /// 实际写入的映射库路径（未找到/未尝试为空串）。
    pub db_path: String,
}

impl EdgeSyncMappingReport {
    /// 已登记回执。
    fn written(inserted: usize, kept: usize, skipped_no_owner: usize, db_path: String) -> Self {
        Self {
            status: EdgeSyncMappingStatus::Written,
            error_code: None,
            inserted,
            kept,
            skipped_no_owner,
            db_path,
        }
    }

    /// 未登记回执（跳过并记录：状态 + 可选错误码）。
    fn not_written(status: EdgeSyncMappingStatus, error_code: Option<String>) -> Self {
        Self {
            status,
            error_code,
            inserted: 0,
            kept: 0,
            skipped_no_owner: 0,
            db_path: String::new(),
        }
    }
}

/// cwd 归并回执。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MergeCwdOutcome {
    /// 改挂到规范 cwd 的会话数（含软删行——归位语义与 TRAE 归并一致）。
    pub moved_sessions: usize,
    /// 迁移的正文文件数。
    pub moved_body_files: usize,
    /// 源位置无正文文件的会话数。
    pub missing_body_files: usize,
    /// 目标位置已有同名正文而放弃迁移的会话 ID（不覆盖——冲突如实报告）。
    pub conflict_body_files: Vec<String>,
    /// **解析后的真实规范 cwd**（P0-1：入参可能是转义目录名，回执只给真实路径，
    /// 前端据此展示，不把转义名当项目名）。
    pub canonical_cwd: String,
    /// **云端归属登记结果**（P0-4）：归并后在 `edge-sync-mapping*.db` 补登记
    /// `convmsg:{uid}` 通道；库/表不可用时如实带状态，绝不静默成功。
    pub edge_sync: EdgeSyncMappingReport,
}

/// 归并入参解析结果（P0-1）：入参可能是体检候选里的**转义目录名**，也可能是
/// 原始 cwd；这里统一解析为库内真实存在的 cwd。
#[derive(Debug, Clone, PartialEq, Eq)]
struct ResolvedMergeTargets {
    /// 解析后的真实规范 cwd。
    canonical_cwd: String,
    /// 解析后的真实变体 cwd（去重、非空、不含 canonical）。
    variant_cwds: Vec<String>,
}

/// 归并入参解析（P0-1 修法核心）。
///
/// 匹配条件（逐值）：`db_cwd == input` 或 `escape_cwd_dir(db_cwd) == input`——
/// 前者让原始 cwd 入参行为不变，后者让体检候选的转义目录名入参真正命中。
/// 解析不到任何 cwd → `MergeTargetUnresolved`（**不得静默 Ok**）；
/// 单值解析到多个不同 cwd → `MergeTargetAmbiguous`（转义非单射，不随手取一个）。
fn resolve_merge_targets(
    conn: &Connection,
    canonical_input: &str,
    variant_inputs: &[String],
) -> Result<ResolvedMergeTargets, WorkBuddyLibraryError> {
    // 库内真实 cwd 全集（只取 local——归并只动 local 行，cloud 红线不碰）。
    let mut stmt = conn
        .prepare("SELECT DISTINCT cwd FROM sessions WHERE transport = 'local'")
        .map_err(|_| WorkBuddyLibraryError::ReadFailed)?;
    let db_cwds: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|_| WorkBuddyLibraryError::ReadFailed)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| WorkBuddyLibraryError::ReadFailed)?
        .into_iter()
        .filter(|cwd| !cwd.trim().is_empty())
        .collect();

    let resolve_one = |input: &str| -> Result<String, WorkBuddyLibraryError> {
        let mut hits: Vec<String> = db_cwds
            .iter()
            .filter(|db_cwd| db_cwd.as_str() == input || escape_cwd_dir(db_cwd) == input)
            .cloned()
            .collect();
        hits.sort();
        hits.dedup();
        match hits.len() {
            0 => Err(WorkBuddyLibraryError::MergeTargetUnresolved),
            1 => Ok(hits.remove(0)),
            _ => Err(WorkBuddyLibraryError::MergeTargetAmbiguous),
        }
    };

    let canonical_cwd = resolve_one(canonical_input)?;
    let mut variant_cwds: Vec<String> = Vec::with_capacity(variant_inputs.len());
    for input in variant_inputs {
        let resolved = resolve_one(input)?;
        // 不同写法解析到同一真实 cwd：去重；与 canonical 同一实体则无归并意义。
        if resolved != canonical_cwd && !variant_cwds.contains(&resolved) {
            variant_cwds.push(resolved);
        }
    }
    if variant_cwds.is_empty() {
        // 变体全部解析到规范 cwd 自身 = 入参自相矛盾（没有任何会话可归并）。
        return Err(WorkBuddyLibraryError::MergeInvalid);
    }
    variant_cwds.sort();
    Ok(ResolvedMergeTargets { canonical_cwd, variant_cwds })
}

/// cwd 归并（**破坏性写前纪律：组合根必须先让客户端完全退出**）。
///
/// 把 `variant_cwds` 名下的全部 local 会话（不分账号——cwd 是项目维度，
/// 对齐 ADR-0037「归并」行）改挂 `canonical_cwd`，并把正文文件从旧转义
/// 目录迁往新目录。单事务回滚保证库侧一致；文件迁移在提交后进行，
/// 失败如实报告（库已归并，文件残留由体检/重跑兜底）。
pub fn merge_cwd_projects(
    data_root: &Path,
    canonical_input: &str,
    variant_inputs: &[String],
) -> Result<MergeCwdOutcome, WorkBuddyLibraryError> {
    if canonical_input.trim().is_empty()
        || variant_inputs.is_empty()
        || variant_inputs.iter().any(|cwd| cwd == canonical_input)
    {
        return Err(WorkBuddyLibraryError::MergeInvalid);
    }
    let db = db_path(data_root);
    validate_schema(&db).map_err(|_| WorkBuddyLibraryError::SchemaInvalid)?;
    let conn = open_readwrite(&db)?;
    // P0-1：入参可能是体检候选里的转义目录名（前端原样透传）。先解析成库内
    // 真实 cwd，再执行原有迁移；解析失败明确报错，绝不静默返回 moved=0。
    let ResolvedMergeTargets { canonical_cwd, variant_cwds } =
        resolve_merge_targets(&conn, canonical_input, variant_inputs)?;
    let canonical_cwd = canonical_cwd.as_str();
    let variant_cwds = variant_cwds.as_slice();
    // P0-4：affected 带上归属账号（user_id）——归并后要给每个被改挂的
    // local 会话补登记云端通道 `convmsg:{uid}`（edge_sync_mapping）。
    let affected: Vec<(String, String, String)> = run_archive_transaction(
        &conn,
        || WorkBuddyLibraryError::WriteFailed,
        |tx| -> Result<Vec<(String, String, String)>, WorkBuddyLibraryError> {
            // 归属重校验（cwd 维度）：只动 local 行（cloud 红线不碰）；
            // 软删行一并归并（与 TRAE merge 含归档/软删语义一致）。
            let transport_param = variant_cwds.len() + 1;
            let sql = format!(
                "SELECT id, cwd, user_id FROM sessions WHERE cwd IN ({}) \
                 AND transport = ?{transport_param}",
                numbered_placeholders(variant_cwds.len(), 1)
            );
            let mut params: Vec<rusqlite::types::Value> = variant_cwds
                .iter()
                .cloned()
                .map(rusqlite::types::Value::Text)
                .collect();
            params.push(rusqlite::types::Value::Text("local".to_string()));
            let mut stmt = tx
                .prepare(&sql)
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?;
            let affected: Vec<(String, String, String)> = stmt
                .query_map(rusqlite::params_from_iter(params.iter()), |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?;
            let canonical_param = variant_cwds.len() + 1;
            tx.execute(
                    &format!(
                        "UPDATE sessions SET cwd = ?{canonical_param} \
                         WHERE cwd IN ({}) AND transport = 'local'",
                        numbered_placeholders(variant_cwds.len(), 1)
                    ),
                    rusqlite::params_from_iter(
                        variant_cwds
                            .iter()
                            .chain(std::iter::once(&canonical_cwd.to_string()))
                            .map(String::as_str),
                    ),
                )
                .map_err(|_| WorkBuddyLibraryError::WriteFailed)?;
            Ok(affected)
        },
        || WorkBuddyLibraryError::CommitOutcomeUnknown,
        |conn, _affected| {
            // 提交后读回：变体 cwd 名下不得再有任何 local 行。
            let transport_param = variant_cwds.len() + 1;
            let remain: i64 = conn
                .query_row(
                    &format!(
                        "SELECT COUNT(*) FROM sessions WHERE cwd IN ({}) \
                         AND transport = ?{transport_param}",
                        numbered_placeholders(variant_cwds.len(), 1)
                    ),
                    rusqlite::params_from_iter(
                        variant_cwds
                            .iter()
                            .chain(std::iter::once(&"local".to_string()))
                            .map(String::as_str),
                    ),
                    |row| row.get(0),
                )
                .map_err(|_| WorkBuddyLibraryError::CommittedNeedsAttention)?;
            if remain == 0 {
                Ok(())
            } else {
                Err(WorkBuddyLibraryError::CommittedNeedsAttention)
            }
        },
    )?;

    // 正文迁移（提交后）：旧转义目录 → 新转义目录；不覆盖既有目标文件。
    let projects_root = projects_path(data_root);
    let target_dir = projects_root.join(escape_cwd_dir(canonical_cwd));
    let mut moved_files = 0usize;
    let mut missing_files = 0usize;
    let mut conflicts = Vec::new();
    for (session_id, old_cwd, _owner) in &affected {
        let source = projects_root
            .join(escape_cwd_dir(old_cwd))
            .join(format!("{session_id}.jsonl"));
        if !source.is_file() {
            missing_files += 1;
            continue;
        }
        // NTFS 大小写不敏感：目标目录与源目录同实体（仅大小写差异）时
        // 无需迁移文件（重命名目录名即可见，留给目录级整理）。
        if dirs_same_entity(&source, &target_dir.join(format!("{session_id}.jsonl"))) {
            moved_files += 1;
            continue;
        }
        let target = target_dir.join(format!("{session_id}.jsonl"));
        if target.exists() {
            conflicts.push(session_id.clone());
            continue;
        }
        if std::fs::create_dir_all(&target_dir).is_err() {
            conflicts.push(session_id.clone());
            continue;
        }
        match std::fs::rename(&source, &target) {
            Ok(()) => moved_files += 1,
            Err(_) => conflicts.push(session_id.clone()),
        }
    }
    // P0-4：云端归属登记（提交后、客户端仍处关停窗口内——组合根编排保证）。
    // 只补缺失行，已有行不改写；库/表不可用时如实带回状态，不静默成功。
    let edge_sync = write_edge_sync_mappings(data_root, &affected);
    Ok(MergeCwdOutcome {
        moved_sessions: affected.len(),
        moved_body_files: moved_files,
        missing_body_files: missing_files,
        conflict_body_files: conflicts,
        canonical_cwd: canonical_cwd.to_string(),
        edge_sync,
    })
}

/// P0-4：为归并涉及的 local 会话补登记云端归属通道（`edge_sync_mapping`）。
///
/// 纪律：失败/未找到一律转成**可呈现的状态**（`db_not_found` / `failed` +
/// 稳定错误码）随回执返回，并打到 stderr 供排查；绝不把「没写成功」报成成功。
/// 归并本身的库事务已提交——映射登记失败不回滚归并（幂等：重跑归并即重试）。
fn write_edge_sync_mappings(
    data_root: &Path,
    affected: &[(String, String, String)],
) -> EdgeSyncMappingReport {
    let Some(db) = crate::workbuddy_edge_sync::discover_edge_sync_db(data_root) else {
        eprintln!(
            "[wb-edge-sync] 未找到含 edge_sync_mapping 表的映射库（数据根 {}）：跳过云端归属登记",
            data_root.display()
        );
        return EdgeSyncMappingReport::not_written(EdgeSyncMappingStatus::DbNotFound, None);
    };
    let sessions: Vec<crate::workbuddy_edge_sync::EdgeSyncSession> = affected
        .iter()
        .map(|(session_id, _cwd, owner)| crate::workbuddy_edge_sync::EdgeSyncSession {
            session_id: session_id.clone(),
            user_id: owner.clone(),
        })
        .collect();
    let now = (crate::workbuddy_credential::unix_ms_now() / 1000) as i64;
    match crate::workbuddy_edge_sync::register_edge_sync_mappings(&db, &sessions, now) {
        Ok(outcome) => {
            if outcome.inserted > 0 {
                eprintln!(
                    "[wb-edge-sync] 已补登记 {} 条云端归属（{}），已有 {} 条未改写",
                    outcome.inserted,
                    db.display(),
                    outcome.kept
                );
            }
            EdgeSyncMappingReport::written(
                outcome.inserted,
                outcome.kept,
                outcome.skipped_no_owner,
                outcome.db_path,
            )
        }
        Err(error) => {
            eprintln!(
                "[wb-edge-sync] 云端归属登记失败（{}）：{}",
                db.display(),
                error.code()
            );
            EdgeSyncMappingReport::not_written(
                EdgeSyncMappingStatus::Failed,
                Some(error.code().to_string()),
            )
        }
    }
}

/// 两个路径是否指向同一实体（NTFS 大小写不敏感场景：同目录不同写法）。
fn dirs_same_entity(left: &Path, right: &Path) -> bool {
    match (std::fs::canonicalize(left), std::fs::canonicalize(right)) {
        (Ok(left), Ok(right)) => left == right,
        // 任一端不存在（目标文件未创建）时按非同实体处理。
        _ => false,
    }
}

// ===== 体检（矩阵 #62/#65/#67/#70：孤儿正文/缺失正文/软删规模/外部目录） =====

/// 体检报告（只读；全部规模如实呈现，不做半套降级）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LibraryCheckup {
    /// 孤儿正文文件（projects 下的 jsonl 在索引中无对应会话行）。
    pub orphan_body_files: Vec<String>,
    /// 缺失正文的 local 会话数（索引有行、正文无文件；cloud 不计）。
    pub missing_body_count: u64,
    /// 缺失正文的会话 ID 样例（最多 50 条，供 UI 呈现）。
    pub missing_body_samples: Vec<String>,
    /// 软删除会话数（UI 隐藏但占库）。
    pub soft_deleted_session_count: u64,
    /// 外部目录（projects 下未被任何会话 cwd 的转义名引用的目录）。
    pub foreign_dirs: Vec<String>,
    /// cwd 归并候选：转义目录名仅大小写不同的 cwd 分组
    /// （escape_cwd_dir 历史版本差异——wb_transfer.py 整串 lower 遗留）。
    pub cwd_merge_candidates: Vec<Vec<String>>,
}

/// 库体检（只读、在线）。
pub fn read_library_checkup(data_root: &Path) -> Result<LibraryCheckup, WorkBuddyLibraryError> {
    let db = db_path(data_root);
    let conn = open_read_only(&db)?;
    read_library_checkup_inner(&conn, &projects_path(data_root))
}

fn read_library_checkup_inner(
    conn: &Connection,
    projects_root: &Path,
) -> Result<LibraryCheckup, WorkBuddyLibraryError> {
    // 索引面：全量会话（id → cwd、transport、deleted_at）。
    let mut stmt = conn
        .prepare("SELECT id, cwd, transport, deleted_at FROM sessions")
        .map_err(|_| WorkBuddyLibraryError::ReadFailed)?;
    let rows: Vec<(String, String, String, Option<i64>)> = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<i64>>(3)?,
            ))
        })
        .map_err(|_| WorkBuddyLibraryError::ReadFailed)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| WorkBuddyLibraryError::ReadFailed)?;

    let all_ids: HashSet<&str> = rows.iter().map(|(id, ..)| id.as_str()).collect();
    let soft_deleted = rows.iter().filter(|(.., deleted_at)| deleted_at.is_some()).count() as u64;
    // 缺失正文：local 会话逐个核对（cloud 正文本地存在性不做断言——
    // 云同步会话的本地缓存策略未逆向，不猜测）。
    let mut missing_body = Vec::new();
    for (id, cwd, transport, _) in &rows {
        if transport != "local" {
            continue;
        }
        let body = projects_root
            .join(escape_cwd_dir(cwd))
            .join(format!("{id}.jsonl"));
        if !body.is_file() {
            missing_body.push(id.clone());
        }
    }

    // 正文目录面：目录引用集 = 全部 cwd 的转义名。
    let referenced_dirs: HashSet<String> = rows
        .iter()
        .map(|(_, cwd, ..)| escape_cwd_dir(cwd))
        .collect();
    let mut orphan_files = Vec::new();
    let mut foreign_dirs = Vec::new();
    if let Ok(entries) = std::fs::read_dir(projects_root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let dir_name = entry.file_name().to_string_lossy().into_owned();
            if !referenced_dirs.contains(&dir_name) {
                // 外部目录内的 jsonl 一律视为孤儿正文候选。
                if let Ok(files) = std::fs::read_dir(&path) {
                    for file in files.flatten() {
                        let name = file.file_name().to_string_lossy().into_owned();
                        if let Some(stem) = name.strip_suffix(".jsonl") {
                            if !all_ids.contains(stem) {
                                orphan_files.push(format!("{dir_name}/{name}"));
                            }
                        }
                    }
                }
                foreign_dirs.push(dir_name);
                continue;
            }
            // 引用目录内的孤儿文件（索引无该会话行）。
            if let Ok(files) = std::fs::read_dir(&path) {
                for file in files.flatten() {
                    let name = file.file_name().to_string_lossy().into_owned();
                    if let Some(stem) = name.strip_suffix(".jsonl") {
                        if !all_ids.contains(stem) {
                            orphan_files.push(format!("{dir_name}/{name}"));
                        }
                    }
                }
            }
        }
    }

    // 归并候选：不同 cwd 的转义名仅大小写不同（历史转义规则差异）。
    let mut by_lowercase: HashMap<String, HashSet<String>> = HashMap::new();
    for (_, cwd, ..) in &rows {
        if cwd.is_empty() {
            continue;
        }
        by_lowercase
            .entry(escape_cwd_dir(cwd).to_ascii_lowercase())
            .or_default()
            .insert(escape_cwd_dir(cwd));
    }
    let mut candidates: Vec<Vec<String>> = by_lowercase
        .into_values()
        .filter(|names| names.len() > 1)
        .map(|names| {
            let mut names: Vec<String> = names.into_iter().collect();
            names.sort();
            names
        })
        .collect();
    candidates.sort();

    orphan_files.sort();
    foreign_dirs.sort();
    Ok(LibraryCheckup {
        missing_body_samples: missing_body.iter().take(50).cloned().collect(),
        missing_body_count: missing_body.len() as u64,
        orphan_body_files: orphan_files,
        foreign_dirs,
        soft_deleted_session_count: soft_deleted,
        cwd_merge_candidates: candidates,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::path::PathBuf;

    const UID_A: &str = "11e1dfbf-d66d-42d1-9d1b-d6017334f0b1";
    const UID_B: &str = "89b16d6b-0549-4e1e-8ced-918b5c8152ae";

    /// 现造最小 workbuddy.db 副本（schema 对齐真机 sessions 相关子集，
    /// 同 workbuddy_transfer 测试口径——不用真实用户库）。
    fn fixture_db(dir: &Path) -> PathBuf {
        let db = db_path(dir);
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                cwd TEXT,
                user_id TEXT,
                title TEXT,
                custom_title TEXT,
                created_at INTEGER,
                updated_at INTEGER,
                last_activity_at INTEGER,
                deleted_at INTEGER,
                transport TEXT
            );",
        )
        .unwrap();
        db
    }

    fn insert_session(
        conn: &Connection,
        id: &str,
        user_id: &str,
        cwd: &str,
        transport: &str,
        deleted_at: Option<i64>,
        last_activity: i64,
    ) {
        conn.execute(
            "INSERT INTO sessions (id, cwd, user_id, title, custom_title, created_at, \
             updated_at, last_activity_at, deleted_at, transport) \
             VALUES (?1, ?2, ?3, ?4, NULL, 1000, 1000, ?5, ?6, ?7)",
            rusqlite::params![id, cwd, user_id, format!("title-{id}"), last_activity, deleted_at, transport],
        )
        .unwrap();
    }

    fn write_body(data_root: &Path, cwd: &str, session_id: &str, content: &str) {
        let dir = projects_path(data_root).join(escape_cwd_dir(cwd));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("{session_id}.jsonl")), content).unwrap();
    }

    // ---- 统计 ----

    #[test]
    fn library_stats_counts_accounts_projects_and_soft_deleted() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            insert_session(&conn, "s1", UID_A, "D:/w", "local", None, 100);
            insert_session(&conn, "s2", UID_A, "D:/w", "local", None, 200);
            insert_session(&conn, "s3", UID_A, "D:/w", "local", Some(1), 300);
            insert_session(&conn, "s4", UID_B, "E:/x", "local", None, 400);
            insert_session(&conn, "s5", UID_B, "E:/x", "cloud", None, 500);
        }
        write_body(temp.path(), "D:/w", "s1", "{}");
        let stats = read_library_stats(temp.path()).unwrap();
        assert_eq!(stats.account_count, 2);
        assert_eq!(stats.session_count, 4, "软删 s3 不计可见会话");
        assert_eq!(stats.soft_deleted_session_count, 1);
        assert_eq!(stats.project_count, 2, "cwd 维度：D:/w 与 E:/x");
        assert_eq!(stats.last_active_unix_seconds, Some(500));
        assert!(stats.projects_dir_bytes > 0);
    }

    // ---- 会话浏览 ----

    #[test]
    fn list_sessions_groups_by_cwd_and_filters_uid_and_deleted() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            insert_session(&conn, "s1", UID_A, "D:/w", "local", None, 100);
            insert_session(&conn, "s2", UID_A, "D:/w", "local", Some(1), 200);
            insert_session(&conn, "s3", UID_B, "E:/x", "cloud", None, 300);
        }
        // A 账号常规视图：只有 s1（软删与 B 账号均不出现）。
        let groups = list_sessions(temp.path(), Some(UID_A), false).unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].cwd, "D:/w");
        assert_eq!(groups[0].escaped_dir, "d-w");
        assert_eq!(groups[0].session_count, 1);
        assert_eq!(groups[0].sessions[0].session_id, "s1");
        // 含软删视图：s2 出现且带 deleted 标记。
        let groups = list_sessions(temp.path(), Some(UID_A), true).unwrap();
        assert_eq!(groups[0].session_count, 2);
        assert!(groups[0].sessions.iter().any(|s| s.session_id == "s2" && s.deleted));
        // 全库视图（uid=None）：两组，cloud 行如实带 transport 标记。
        let groups = list_sessions(temp.path(), None, false).unwrap();
        assert_eq!(groups.len(), 2);
        let cloud = groups
            .iter()
            .flat_map(|g| g.sessions.iter())
            .find(|s| s.session_id == "s3")
            .unwrap();
        assert_eq!(cloud.transport, "cloud");
    }

    // ---- 消息读取 ----

    #[test]
    fn session_messages_parse_jsonl_lines_and_report_missing_body() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            insert_session(&conn, "s1", UID_A, "D:/work/Trae-sync", "local", None, 100);
        }
        // 无正文文件：BodyMissing 降级（不是错误）。
        let empty = read_session_messages(temp.path(), "s1", Some(UID_A)).unwrap();
        assert!(empty.body_missing);
        assert!(empty.messages.is_empty());

        write_body(
            temp.path(),
            "D:/work/Trae-sync",
            "s1",
            "{\"type\":\"session-meta\",\"timestamp\":1791956378353}\n\
             {\"id\":\"m1\",\"type\":\"message\",\"role\":\"user\",\"timestamp\":1791956329992,\
             \"content\":[{\"type\":\"input_text\",\"text\":\"第一段\"},{\"type\":\"input_text\",\"text\":\"第二段\"}]}\n\
             非法行不是 JSON\n",
        );
        let messages = read_session_messages(temp.path(), "s1", Some(UID_A)).unwrap();
        assert_eq!(messages.messages.len(), 2);
        assert_eq!(messages.skipped_lines, 1);
        assert_eq!(messages.messages[0].kind, "session-meta");
        assert_eq!(messages.messages[0].role, None);
        assert_eq!(messages.messages[0].timestamp_unix_ms, Some(1791956378353));
        assert_eq!(messages.messages[1].role.as_deref(), Some("user"));
        assert_eq!(
            messages.messages[1].text.as_deref(),
            Some("第一段\n第二段"),
            "content 数组 text 块拼接"
        );
    }

    /// WB-GAP-1：分页取更早消息（offset = 已加载的最近条数；has_more / message_offset 由后端给）。
    #[test]
    fn session_messages_page_from_tail_with_has_more() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            insert_session(&conn, "s1", UID_A, "D:/w", "local", None, 100);
        }
        // 六条可解析行（i0..i5，时间正序写入）。
        let body: String = (0..6)
            .map(|i| format!("{{\"type\":\"message\",\"role\":\"user\",\"text\":\"{i}\"}}\n"))
            .collect();
        write_body(temp.path(), "D:/w", "s1", &body);

        // 一页取全：没有更早、offset = 总条数（默认 MAX_MESSAGES_PER_PAGE 口径）。
        let all = read_session_messages(temp.path(), "s1", Some(UID_A)).unwrap();
        assert_eq!(all.messages.len(), 6);
        assert!(!all.has_more, "一页取全时没有更早消息");
        assert_eq!(all.message_offset, 6);

        // 第一页 4 条：末尾那 4 条（i2..i5），还有更早。
        let first = read_session_messages_page(temp.path(), "s1", Some(UID_A), 0, 4).unwrap();
        assert_eq!(first.messages.len(), 4);
        assert_eq!(first.messages[0].index, 2, "从末尾往前取：先给最新的 4 条");
        assert_eq!(first.messages[3].index, 5);
        assert!(first.has_more, "前面还有 2 条更早消息");
        assert_eq!(first.message_offset, 4, "已加载最近 4 条（= 下次分页 offset）");

        // 第二页：把第一页的 message_offset 当 offset 回传，取到剩余更早的 2 条。
        let older = read_session_messages_page(temp.path(), "s1", Some(UID_A), first.message_offset as usize, 4)
            .unwrap();
        assert_eq!(older.messages.len(), 2);
        assert_eq!(older.messages[0].index, 0);
        assert_eq!(older.messages[1].index, 1);
        assert!(!older.has_more, "取到文件开头后没有更早消息");
        assert_eq!(older.message_offset, 6, "offset 收敛到总条数");

        // offset 超出总条数：空页、不报错、不越界（前端晚到的旧请求防御）。
        let past = read_session_messages_page(temp.path(), "s1", Some(UID_A), 99, 4).unwrap();
        assert!(past.messages.is_empty());
        assert!(!past.has_more);
    }

    #[test]
    fn session_messages_reject_foreign_uid_without_existence_leak() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            insert_session(&conn, "s1", UID_A, "D:/w", "local", None, 100);
        }
        // 他人 uid 读取：与"不存在"同错误码（不泄露会话存在性）。
        assert_eq!(
            read_session_messages(temp.path(), "s1", Some(UID_B)).unwrap_err(),
            WorkBuddyLibraryError::ReadFailed
        );
        // 工具侧检查路径（uid=None）可读。
        assert!(read_session_messages(temp.path(), "s1", None).is_ok());
    }

    // ---- 软删除 ----

    #[test]
    fn soft_delete_updates_owned_local_rows_and_never_touches_cloud() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            insert_session(&conn, "a1", UID_A, "D:/w", "local", None, 10);
            insert_session(&conn, "a2", UID_A, "D:/w", "local", None, 11);
            insert_session(&conn, "a-del", UID_A, "D:/w", "local", Some(1), 12);
            insert_session(&conn, "a-cloud", UID_A, "D:/w", "cloud", None, 13);
            insert_session(&conn, "b1", UID_B, "D:/w", "local", None, 20);
        }
        let outcome = soft_delete_sessions(
            temp.path(),
            &["a1".into(), "a2".into(), "a-del".into(), "a-cloud".into(), "b1".into(), "ghost".into()],
            UID_A,
            7777,
        )
        .unwrap();
        assert_eq!(outcome.deleted_sessions, 2, "已软删 a-del 不重复计数");
        assert_eq!(outcome.skipped_ids, 4, "cloud/他人/不存在 ID 全部跳过");
        let conn = Connection::open_with_flags(
            &db_path(temp.path()),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        let deleted_at = |id: &str| -> Option<i64> {
            conn.query_row(
                "SELECT deleted_at FROM sessions WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .unwrap()
        };
        assert_eq!(deleted_at("a1"), Some(7777));
        assert_eq!(deleted_at("a2"), Some(7777));
        assert_eq!(deleted_at("a-del"), Some(1), "已软删行不被覆盖时间戳");
        assert_eq!(deleted_at("a-cloud"), None, "红线：cloud 行不碰");
        assert_eq!(deleted_at("b1"), None, "他人账号行不碰");
    }

    // ---- 彻底删除 ----

    #[test]
    fn purge_deletes_rows_and_body_files_for_owned_local_only() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            insert_session(&conn, "a1", UID_A, "D:/w", "local", None, 10);
            insert_session(&conn, "a-cloud", UID_A, "D:/w", "cloud", None, 13);
            insert_session(&conn, "b1", UID_B, "D:/w", "local", None, 20);
        }
        write_body(temp.path(), "D:/w", "a1", "{\"x\":1}");
        write_body(temp.path(), "D:/w", "a-cloud", "{\"x\":2}");
        write_body(temp.path(), "D:/w", "b1", "{\"x\":3}");
        let outcome =
            purge_sessions(temp.path(), &["a1".into(), "a-cloud".into(), "ghost".into()], UID_A)
                .unwrap();
        assert_eq!(outcome.purged_sessions, 1);
        assert_eq!(outcome.removed_body_files, 1);
        assert_eq!(outcome.missing_body_files, 0);
        // cloud 与他人会话：行与正文都原样。
        let conn = Connection::open(&db_path(temp.path())).unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 2, "cloud 行与 b1 行保留");
        assert!(projects_path(temp.path())
            .join(escape_cwd_dir("D:/w"))
            .join("a-cloud.jsonl")
            .is_file(), "红线：cloud 正文不碰");
        assert!(projects_path(temp.path())
            .join(escape_cwd_dir("D:/w"))
            .join("b1.jsonl")
            .is_file());
        assert!(!projects_path(temp.path())
            .join(escape_cwd_dir("D:/w"))
            .join("a1.jsonl")
            .is_file(), "a1 正文被删除");
    }

    // ---- cwd 归并 ----

    #[test]
    fn merge_cwd_moves_local_rows_of_all_accounts_and_migrates_files() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            // 历史转义差异模拟：同项目两种 cwd 写法（大小写差异段）。
            insert_session(&conn, "a1", UID_A, "D:/work/Trae-sync", "local", None, 10);
            insert_session(&conn, "a2", UID_A, "D:/work/trae-sync", "local", Some(1), 11);
            insert_session(&conn, "b1", UID_B, "D:/work/trae-sync", "local", None, 20);
            insert_session(&conn, "c1", UID_A, "D:/work/Trae-sync", "cloud", None, 30);
        }
        write_body(temp.path(), "D:/work/Trae-sync", "a1", "{}");
        write_body(temp.path(), "D:/work/trae-sync", "b1", "{}");
        let outcome = merge_cwd_projects(
            temp.path(),
            "D:/work/Trae-sync",
            &["D:/work/trae-sync".to_string()],
        )
        .unwrap();
        // 变体集命中：a2（软删行一并归并）与 b1（他人账号 local 行）。
        assert_eq!(outcome.moved_sessions, 2, "变体 cwd 名下全部 local 行改挂（含软删 a2）");
        assert_eq!(outcome.moved_body_files, 1, "b1 正文迁移；a2 无正文");
        assert_eq!(outcome.missing_body_files, 1);
        let conn = Connection::open(&db_path(temp.path())).unwrap();
        let cwds: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT DISTINCT cwd FROM sessions WHERE transport = 'local'")
                .unwrap();
            stmt.query_map([], |row| row.get::<_, String>(0))
                .unwrap()
                .map(Result::unwrap)
                .collect()
        };
        assert_eq!(cwds, vec!["D:/work/Trae-sync"], "local 行 cwd 全部归并到规范值");
        // cloud 行不碰。
        let cloud_cwd: String = conn
            .query_row(
                "SELECT cwd FROM sessions WHERE id = 'c1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(cloud_cwd, "D:/work/Trae-sync");
        // b1 正文迁到规范目录。
        assert!(projects_path(temp.path())
            .join(escape_cwd_dir("D:/work/Trae-sync"))
            .join("b1.jsonl")
            .is_file());
    }

    /// **修复前实现副本（P0-1 对照基准）**：逐字保留修复前的匹配与写路径
    /// （`WHERE cwd IN (入参)`，无解析步骤），只在测试里用来取「修复前」行为证据。
    fn legacy_merge_cwd_before_fix(
        data_root: &Path,
        canonical_cwd: &str,
        variant_cwds: &[String],
    ) -> Result<MergeCwdOutcome, WorkBuddyLibraryError> {
        let db = db_path(data_root);
        let conn = open_readwrite(&db)?;
        let affected: Vec<(String, String)> = run_archive_transaction(
            &conn,
            || WorkBuddyLibraryError::WriteFailed,
            |tx| -> Result<Vec<(String, String)>, WorkBuddyLibraryError> {
                let transport_param = variant_cwds.len() + 1;
                let sql = format!(
                    "SELECT id, cwd FROM sessions WHERE cwd IN ({}) \
                     AND transport = ?{transport_param}",
                    numbered_placeholders(variant_cwds.len(), 1)
                );
                let mut params: Vec<rusqlite::types::Value> = variant_cwds
                    .iter()
                    .cloned()
                    .map(rusqlite::types::Value::Text)
                    .collect();
                params.push(rusqlite::types::Value::Text("local".to_string()));
                let mut stmt = tx
                    .prepare(&sql)
                    .map_err(|_| WorkBuddyLibraryError::WriteFailed)?;
                let affected: Vec<(String, String)> = stmt
                    .query_map(rusqlite::params_from_iter(params.iter()), |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                    })
                    .map_err(|_| WorkBuddyLibraryError::WriteFailed)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|_| WorkBuddyLibraryError::WriteFailed)?;
                let canonical_param = variant_cwds.len() + 1;
                tx.execute(
                        &format!(
                            "UPDATE sessions SET cwd = ?{canonical_param} \
                             WHERE cwd IN ({}) AND transport = 'local'",
                            numbered_placeholders(variant_cwds.len(), 1)
                        ),
                        rusqlite::params_from_iter(
                            variant_cwds
                                .iter()
                                .chain(std::iter::once(&canonical_cwd.to_string()))
                                .map(String::as_str),
                        ),
                    )
                    .map_err(|_| WorkBuddyLibraryError::WriteFailed)?;
                Ok(affected)
            },
            || WorkBuddyLibraryError::CommitOutcomeUnknown,
            |_conn, _affected| Ok(()),
        )?;
        Ok(MergeCwdOutcome {
            moved_sessions: affected.len(),
            moved_body_files: 0,
            missing_body_files: 0,
            conflict_body_files: Vec::new(),
            canonical_cwd: canonical_cwd.to_string(),
            // 修复前副本：没有云端归属登记这一步（P0-4 对照基准）。
            edge_sync: EdgeSyncMappingReport::not_written(
                EdgeSyncMappingStatus::NotAttempted,
                None,
            ),
        })
    }

    /// **P0-1 核心证据（修复前 vs 修复后，同一入参、同一 fixture）**：
    /// 入参 = 体检候选里的转义目录名（前端原样透传）。
    /// - 修复前副本：affected 恒空 → moved_sessions=0，**却仍返回 Ok**（UI 报「已归并 0 条」）；
    /// - 修复后实现：同一入参解析为真实 cwd → 真正改挂，且库内只剩规范 cwd。
    #[test]
    fn merge_cwd_before_fix_moves_nothing_and_after_fix_moves_all() {
        // ---- 修复前：同一 fixture 上跑旧实现副本 ----
        let before = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(before.path())).unwrap();
            insert_session(&conn, "a1", UID_A, "D:/work/Trae-sync", "local", None, 10);
            insert_session(&conn, "a2", UID_A, "D:/work/trae-sync", "local", None, 11);
        }
        let candidate = read_library_checkup(before.path()).unwrap().cwd_merge_candidates[0].clone();
        assert_eq!(
            candidate,
            vec![
                escape_cwd_dir("D:/work/Trae-sync"),
                escape_cwd_dir("D:/work/trae-sync")
            ],
            "候选存的是转义目录名（前端原样透传的就是这两个值）"
        );
        let legacy =
            legacy_merge_cwd_before_fix(before.path(), &candidate[0], &candidate[1..].to_vec())
                .expect("修复前实现返回 Ok——这正是缺陷：无效果却报成功");
        assert_eq!(legacy.moved_sessions, 0, "修复前：转义名入参 → moved_sessions=0");
        assert_eq!(legacy.moved_body_files, 0);
        // 库内两行 cwd 原样未动。
        let conn = Connection::open(&db_path(before.path())).unwrap();
        let untouched: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sessions \
                 WHERE cwd IN ('D:/work/Trae-sync', 'D:/work/trae-sync')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(untouched, 2, "修复前：一行都没有归并");

        // ---- 修复后：同一入参（同一候选组），走真实实现 ----
        let after = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(after.path())).unwrap();
            insert_session(&conn, "a1", UID_A, "D:/work/Trae-sync", "local", None, 10);
            insert_session(&conn, "a2", UID_A, "D:/work/trae-sync", "local", None, 11);
        }
        let fixed =
            merge_cwd_projects(after.path(), &candidate[0], &candidate[1..].to_vec()).unwrap();
        assert_eq!(fixed.moved_sessions, 1, "修复后：变体名下 1 行被改挂（a2）");
        assert_eq!(fixed.canonical_cwd, "D:/work/Trae-sync", "回执给解析后的真实 cwd");
        let conn = Connection::open(&db_path(after.path())).unwrap();
        let cwds: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT DISTINCT cwd FROM sessions WHERE transport = 'local'")
                .unwrap();
            stmt.query_map([], |row| row.get::<_, String>(0))
                .unwrap()
                .map(Result::unwrap)
                .collect()
        };
        assert_eq!(cwds, vec!["D:/work/Trae-sync"], "修复后：库内只剩真实规范 cwd");
    }


    /// 入参是体检候选里的**转义目录名**（真实 UI 路径）：必须解析为库里真实 cwd 后再迁移。
    #[test]
    fn merge_cwd_resolves_escaped_names_from_checkup_candidates() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            insert_session(&conn, "a1", UID_A, "D:/work/Trae-sync", "local", None, 10);
            insert_session(&conn, "a2", UID_A, "D:/work/trae-sync", "local", None, 11);
            insert_session(&conn, "b1", UID_B, "D:/work/trae-sync", "local", None, 12);
        }
        write_body(temp.path(), "D:/work/Trae-sync", "a1", "{}");
        write_body(temp.path(), "D:/work/trae-sync", "a2", "{}");
        write_body(temp.path(), "D:/work/trae-sync", "b1", "{}");
        let report = read_library_checkup(temp.path()).unwrap();
        let candidate = report.cwd_merge_candidates[0].clone();
        let outcome =
            merge_cwd_projects(temp.path(), &candidate[0], &candidate[1..].to_vec()).unwrap();
        assert_eq!(outcome.moved_sessions, 2, "变体名下 local 行（跨账号）全部改挂");
        assert_eq!(outcome.canonical_cwd, "D:/work/Trae-sync", "回执给解析后的真实 cwd");
        assert_eq!(outcome.moved_body_files, 2);
        let conn = Connection::open(&db_path(temp.path())).unwrap();
        let cwds: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT DISTINCT cwd FROM sessions WHERE transport = 'local'")
                .unwrap();
            stmt.query_map([], |row| row.get::<_, String>(0))
                .unwrap()
                .map(Result::unwrap)
                .collect()
        };
        assert_eq!(cwds, vec!["D:/work/Trae-sync"], "库内只剩真实规范 cwd");
    }

    /// 入参是原始 cwd：行为不变（解析步骤对库内已有 cwd 直通）。
    #[test]
    fn merge_cwd_accepts_raw_cwd_input_unchanged() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            insert_session(&conn, "a1", UID_A, "D:/work/Trae-sync", "local", None, 10);
            insert_session(&conn, "a2", UID_A, "D:/work/trae-sync", "local", None, 11);
        }
        write_body(temp.path(), "D:/work/trae-sync", "a2", "{}");
        let outcome = merge_cwd_projects(
            temp.path(),
            "D:/work/Trae-sync",
            &["D:/work/trae-sync".to_string()],
        )
        .unwrap();
        assert_eq!(outcome.moved_sessions, 1);
        assert_eq!(outcome.canonical_cwd, "D:/work/Trae-sync");
        assert_eq!(outcome.moved_body_files, 1);
    }

    /// 解析不到任何真实 cwd：明确报错，不得静默 Ok。
    #[test]
    fn merge_cwd_reports_unresolved_target() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            insert_session(&conn, "a1", UID_A, "D:/work/Trae-sync", "local", None, 10);
        }
        // 规范值解析不到（既非库内 cwd，转义名也对不上）。
        assert_eq!(
            merge_cwd_projects(temp.path(), "d-no-such-dir", &["d-work-Trae-sync".to_string()])
                .unwrap_err(),
            WorkBuddyLibraryError::MergeTargetUnresolved
        );
        // 规范值能解析、变体解析不到：同样明确报错（不半套执行）。
        assert_eq!(
            merge_cwd_projects(temp.path(), "D:/work/Trae-sync", &["d-no-such-dir".to_string()])
                .unwrap_err(),
            WorkBuddyLibraryError::MergeTargetUnresolved
        );
        assert_eq!(
            WorkBuddyLibraryError::MergeTargetUnresolved.code(),
            "workbuddy_merge_target_unresolved"
        );
    }

    /// canonical 解析到多个不同真实 cwd（转义规则非单射）：明确报歧义，不得随手取一个。
    #[test]
    fn merge_cwd_reports_ambiguous_target() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            // 两个不同 cwd 转义同名（'-' 与 '_' 都转 '-'）。
            insert_session(&conn, "a1", UID_A, "D:/a-b", "local", None, 10);
            insert_session(&conn, "a2", UID_A, "D:/a_b", "local", None, 11);
            insert_session(&conn, "a3", UID_A, "D:/other", "local", None, 12);
        }
        assert_eq!(
            merge_cwd_projects(temp.path(), "d-a-b", &["D:/other".to_string()]).unwrap_err(),
            WorkBuddyLibraryError::MergeTargetAmbiguous
        );
        assert_eq!(
            WorkBuddyLibraryError::MergeTargetAmbiguous.code(),
            "workbuddy_merge_target_ambiguous"
        );
    }

    #[test]
    fn merge_cwd_rejects_invalid_params() {
        let temp = tempfile::tempdir().unwrap();
        fixture_db(temp.path());
        // 规范 cwd 在变体集合中：拒绝。
        assert_eq!(
            merge_cwd_projects(temp.path(), "D:/w", &["D:/w".to_string()]).unwrap_err(),
            WorkBuddyLibraryError::MergeInvalid
        );
        // 空变体：拒绝。
        assert_eq!(
            merge_cwd_projects(temp.path(), "D:/w", &[]).unwrap_err(),
            WorkBuddyLibraryError::MergeInvalid
        );
        // 空 cwd：拒绝。
        assert_eq!(
            merge_cwd_projects(temp.path(), " ", &["D:/x".to_string()]).unwrap_err(),
            WorkBuddyLibraryError::MergeInvalid
        );
    }

    // ---- cwd 归并：云端归属登记（P0-4） ----

    /// 造真机同构映射库（列/约束/唯一索引逐字对齐 `edge-sync-mapping-v4.db`）。
    fn fixture_edge_db(dir: &Path, name: &str) -> PathBuf {
        let db = dir.join(name);
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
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
        db
    }

    fn edge_rows(db: &Path) -> Vec<(String, String, String)> {
        let conn = Connection::open(db).unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT session_id, conversation_id, msg_channel FROM edge_sync_mapping                  ORDER BY session_id",
            )
            .unwrap();
        stmt.query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .unwrap()
        .map(Result::unwrap)
        .collect()
    }

    /// 归并后：被改挂的 local 会话在 edge_sync_mapping 里有登记行，且指向其
    /// 归属账号通道；cloud 行不登记。
    #[test]
    fn merge_writes_edge_sync_mapping_for_moved_sessions() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            insert_session(&conn, "a1", UID_A, "D:/work/Trae-sync", "local", None, 10);
            insert_session(&conn, "a2", UID_A, "D:/work/trae-sync", "local", None, 11);
            insert_session(&conn, "b1", UID_B, "D:/work/trae-sync", "local", None, 12);
            insert_session(&conn, "c1", UID_A, "D:/work/trae-sync", "cloud", None, 13);
        }
        let edge_db = fixture_edge_db(temp.path(), "edge-sync-mapping-v4.db");
        let outcome = merge_cwd_projects(
            temp.path(),
            "D:/work/Trae-sync",
            &["D:/work/trae-sync".to_string()],
        )
        .unwrap();
        assert_eq!(outcome.moved_sessions, 2, "a2 + b1 改挂");
        assert_eq!(outcome.edge_sync.status, EdgeSyncMappingStatus::Written);
        assert_eq!(outcome.edge_sync.inserted, 2, "两个被改挂的 local 会话各登记一行");
        assert_eq!(outcome.edge_sync.kept, 0);
        assert_eq!(outcome.edge_sync.error_code, None);
        assert_eq!(outcome.edge_sync.db_path, edge_db.to_string_lossy());
        assert_eq!(
            edge_rows(&edge_db),
            vec![
                ("a2".to_string(), "a2".to_string(), format!("convmsg:{UID_A}")),
                ("b1".to_string(), "b1".to_string(), format!("convmsg:{UID_B}")),
            ],
            "通道 = 会话自身归属账号（cwd 归并不改归属）；cloud 行 c1 不登记"
        );
        // 登记行指向的会话 cwd 已是 canonical（云端认账的前提）。
        let conn = Connection::open(&db_path(temp.path())).unwrap();
        for (session_id, _, _) in edge_rows(&edge_db) {
            let cwd: String = conn
                .query_row("SELECT cwd FROM sessions WHERE id = ?1", [&session_id], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(cwd, "D:/work/Trae-sync", "登记行对应的会话已挂在 canonical cwd");
        }
    }

    /// 幂等：已有登记行不改写；第二次归并（另一变体）只补新增，行数不重复。
    #[test]
    fn merge_edge_sync_mapping_is_idempotent() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            insert_session(&conn, "a1", UID_A, "D:/w", "local", None, 10);
            insert_session(&conn, "a2", UID_A, "D:/w-v1", "local", None, 11);
            insert_session(&conn, "a3", UID_A, "D:/w-v2", "local", None, 12);
        }
        let edge_db = fixture_edge_db(temp.path(), "edge-sync-mapping.db");
        // 预置 a2 的登记行（模拟 daemon/切号早已登记，通道与当前 uid 不同）。
        {
            let conn = Connection::open(&edge_db).unwrap();
            conn.execute(
                "INSERT INTO edge_sync_mapping (session_id, conversation_id, msg_channel, created_at)                  VALUES ('a2', 'a2', 'convmsg:legacy-channel', 5)",
                [],
            )
            .unwrap();
        }
        let first = merge_cwd_projects(temp.path(), "D:/w", &["D:/w-v1".to_string()]).unwrap();
        assert_eq!(first.edge_sync.inserted, 0, "a2 已有登记：不新增");
        assert_eq!(first.edge_sync.kept, 1, "已有行计入 kept");
        assert_eq!(edge_rows(&edge_db).len(), 1);
        // 第二次归并另一变体：只补 a3，已有 a2 仍不改写。
        let second = merge_cwd_projects(temp.path(), "D:/w", &["D:/w-v2".to_string()]).unwrap();
        assert_eq!(second.edge_sync.inserted, 1);
        assert_eq!(second.edge_sync.kept, 0);
        let rows = edge_rows(&edge_db);
        assert_eq!(rows.len(), 2, "两轮归并后无重复行（每会话至多一行）");
        assert_eq!(
            rows[0],
            ("a2".to_string(), "a2".to_string(), "convmsg:legacy-channel".to_string()),
            "已存在通道保留原样"
        );
        assert_eq!(rows[1].2, format!("convmsg:{UID_A}"));
    }

    /// 映射库缺失：归并照常提交，回执如实报 db_not_found（不静默成功）。
    #[test]
    fn merge_without_edge_db_reports_not_found_but_merges() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            insert_session(&conn, "a1", UID_A, "D:/w", "local", None, 10);
            insert_session(&conn, "a2", UID_A, "D:/w-v1", "local", None, 11);
        }
        let outcome = merge_cwd_projects(temp.path(), "D:/w", &["D:/w-v1".to_string()]).unwrap();
        assert_eq!(outcome.moved_sessions, 1, "库归并不依赖映射库");
        assert_eq!(outcome.edge_sync.status, EdgeSyncMappingStatus::DbNotFound);
        assert_eq!(outcome.edge_sync.inserted, 0);
        assert_eq!(outcome.edge_sync.db_path, "");
    }

    /// 映射表结构不符：回执如实带 failed + 稳定错误码，归并结果不回滚。
    #[test]
    fn merge_with_drifted_edge_schema_reports_failed() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            insert_session(&conn, "a1", UID_A, "D:/w", "local", None, 10);
            insert_session(&conn, "a2", UID_A, "D:/w-v1", "local", None, 11);
        }
        // 缺 created_at 列：探测仍能识别表名（入选），写入时明确 SchemaInvalid。
        let edge_db = temp.path().join("edge-sync-mapping.db");
        {
            let conn = Connection::open(&edge_db).unwrap();
            conn.execute_batch(
                "CREATE TABLE edge_sync_mapping (session_id TEXT, conversation_id TEXT, msg_channel TEXT);",
            )
            .unwrap();
        }
        let outcome = merge_cwd_projects(temp.path(), "D:/w", &["D:/w-v1".to_string()]).unwrap();
        assert_eq!(outcome.moved_sessions, 1);
        assert_eq!(outcome.edge_sync.status, EdgeSyncMappingStatus::Failed);
        assert_eq!(
            outcome.edge_sync.error_code.as_deref(),
            Some("edge_sync_mapping_schema_invalid")
        );
        assert_eq!(
            EdgeSyncMappingStatus::Failed.code(),
            "failed",
            "序列化码稳定（前端据此文案）"
        );
    }

    // ---- 体检 ----

    #[test]
    fn checkup_reports_orphans_missing_bodies_foreign_dirs_and_merge_candidates() {
        let temp = tempfile::tempdir().unwrap();
        {
            let conn = Connection::open(&fixture_db(temp.path())).unwrap();
            insert_session(&conn, "s1", UID_A, "D:/work/Trae-sync", "local", None, 10);
            insert_session(&conn, "s2", UID_A, "D:/work/Trae-sync", "local", Some(1), 11);
            insert_session(&conn, "s3", UID_B, "D:/work/trae-sync", "local", None, 20);
        }
        write_body(temp.path(), "D:/work/Trae-sync", "s1", "{}");
        write_body(temp.path(), "D:/work/trae-sync", "s3", "{}");
        // s2 缺正文；孤儿文件（索引无 o1 行）；外部目录（未被引用）。
        write_body(temp.path(), "D:/work/Trae-sync", "o1", "{}");
        let foreign = projects_path(temp.path()).join("not-a-project");
        std::fs::create_dir_all(&foreign).unwrap();
        std::fs::write(foreign.join("ghost.jsonl"), b"{}").unwrap();

        let report = read_library_checkup(temp.path()).unwrap();
        assert_eq!(report.soft_deleted_session_count, 1);
        assert_eq!(report.missing_body_count, 1, "s2 local 行缺正文");
        assert_eq!(report.missing_body_samples, vec!["s2".to_string()]);
        assert!(report
            .orphan_body_files
            .contains(&format!("{}/o1.jsonl", escape_cwd_dir("D:/work/Trae-sync"))));
        assert!(report.foreign_dirs.contains(&"not-a-project".to_string()));
        assert!(report
            .orphan_body_files
            .contains(&"not-a-project/ghost.jsonl".to_string()));
        // 归并候选：两个转义名仅大小写不同。
        assert_eq!(
            report.cwd_merge_candidates,
            vec![vec![
                escape_cwd_dir("D:/work/Trae-sync"),
                escape_cwd_dir("D:/work/trae-sync")
            ]]
        );
    }

    // ---- schema 漂移防御 ----

    #[test]
    fn write_paths_reject_drifted_schema() {
        let temp = tempfile::tempdir().unwrap();
        let db = db_path(temp.path());
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (id TEXT, cwd TEXT, user_id TEXT, deleted_at INTEGER);",
        )
        .unwrap();
        drop(conn);
        assert_eq!(
            soft_delete_sessions(temp.path(), &["s1".into()], UID_A, 1).unwrap_err(),
            WorkBuddyLibraryError::SchemaInvalid
        );
        assert_eq!(
            purge_sessions(temp.path(), &["s1".into()], UID_A).unwrap_err(),
            WorkBuddyLibraryError::SchemaInvalid
        );
    }

    #[test]
    fn missing_db_reports_explicit_error() {
        let temp = tempfile::tempdir().unwrap();
        assert_eq!(
            read_library_stats(temp.path()).unwrap_err(),
            WorkBuddyLibraryError::DbMissing
        );
        assert_eq!(
            list_sessions(temp.path(), None, false).unwrap_err(),
            WorkBuddyLibraryError::DbMissing
        );
        assert_eq!(
            read_library_checkup(temp.path()).unwrap_err(),
            WorkBuddyLibraryError::DbMissing
        );
    }
}
