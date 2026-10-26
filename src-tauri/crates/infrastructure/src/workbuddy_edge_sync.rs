//! P0-4：WorkBuddy 云端归属映射（edge_sync_mapping）写入。
//!
//! 背景：本地 cwd 归并只改 `workbuddy.db` sessions 与正文目录，从未写
//! `edge-sync-mapping*.db` 的 `edge_sync_mapping` 表——客户端重启后云端
//! 不认账（调研 P0-2 / WB-RESEARCH-1 §二④）。
//!
//! ## 参考实现出处（MIT）
//!
//! cv-superding/WorkBuddy-Switch2api `crates/wb-switch-core/src/modules/session.rs`：
//! - `edge_sync_db_path_for`（L70-98）：数据目录扫描 `edge-sync-mapping*.db`，
//!   只取**含 `edge_sync_mapping` 表**且 mtime 最新的一个（文件名带版本后缀，
//!   国内实测 `edge-sync-mapping.db`、国际 `-v3.db`、本机实测 `-v4.db`）；
//! - `insert_edge_sync_mapping`（L459-484）：
//!   `INSERT OR REPLACE INTO edge_sync_mapping (session_id, conversation_id,
//!   msg_channel, created_at) VALUES (cid, cid, 'convmsg:{uid}', now_secs())`；
//!   表不存在时返回 false（不报错）。
//!
//! ## 表结构（本机真机取证，`%USERPROFILE%\.workbuddy\edge-sync-mapping-v4.db`）
//!
//! ```sql
//! CREATE TABLE edge_sync_mapping (
//!     session_id      TEXT NOT NULL,              -- PK，= 会话 id
//!     conversation_id TEXT NOT NULL,              -- 云端会话 id（工具侧恒 = session_id）
//!     msg_channel     TEXT NOT NULL DEFAULT '',   -- 'convmsg:{账号 uid}' = 云端归属通道
//!     created_at      INTEGER NOT NULL DEFAULT (unixepoch())
//! );
//! CREATE UNIQUE INDEX idx_edge_sync_mapping_conv ON edge_sync_mapping(conversation_id);
//! ```
//!
//! **注意：表里没有 cwd 列。** 云端归属是「会话 → 账号通道」的登记，cwd 只是
//! 本地项目维度；归并（cwd 收敛）在云端看来是「这批会话仍归原账号通道」，
//! 因此写入语义 = **为归并涉及的会话补齐缺失的登记行**，已存在的行一律不改写
//! （改写通道等于悄悄把会话改到别的云端账号，属破坏性副作用）。
//!
//! ## 红线
//!
//! - 只在客户端**完全退出**的窗口内调用（组合根 `run_with_client_stopped` 纪律，
//!   与 `workbuddy_library` 写路径同一条编排）；
//! - 只登记 local 会话（cloud 行由 daemon 自己维护，工具不碰）；
//! - 映射库/表缺失或结构不符**必须如实返回状态**，不得静默成功。

use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::Connection;

/// 映射库文件名前缀（版本后缀随客户端升级变化，只能扫描探测）。
pub const EDGE_SYNC_DB_PREFIX: &str = "edge-sync-mapping";
/// 映射表名（参考实现同名）。
pub const EDGE_SYNC_TABLE: &str = "edge_sync_mapping";
/// 云端归属通道前缀（`convmsg:{uid}`，参考实现逐字一致）。
pub const MSG_CHANNEL_PREFIX: &str = "convmsg:";

/// 映射写入所需的最小列集合（与真机 schema 对齐；缺任一列 = 结构不符）。
const REQUIRED_COLUMNS: &[&str] = &["session_id", "conversation_id", "msg_channel", "created_at"];

/// 待登记的会话（归并涉及的 local 行：会话 id + 归属账号 uid）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EdgeSyncSession {
    pub session_id: String,
    /// 会话归属账号（sessions.user_id）；空串 = 共享会话，无云端通道可登记。
    pub user_id: String,
}

/// 映射写入结果（计数如实回报，UI 据此文案）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EdgeSyncWriteOutcome {
    /// 本次新插入的登记行数。
    pub inserted: usize,
    /// 已存在登记行、按纪律不改写的行数（幂等证据：重复归并只增 kept）。
    pub kept: usize,
    /// 归属账号为空（共享会话）而跳过的行数。
    pub skipped_no_owner: usize,
    /// 实际写入的映射库路径（回执/日志用）。
    pub db_path: String,
}

/// 映射写入错误（组合根只暴露稳定错误码）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EdgeSyncError {
    /// 映射库不存在（数据目录未初始化）。
    DbMissing,
    /// 映射库打开失败（损坏/被独占）。
    DbUnavailable,
    /// 表缺失或列结构不符（客户端 schema 漂移防御）。
    SchemaInvalid,
    /// 写入失败（事务已回滚）。
    WriteFailed,
}

impl EdgeSyncError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::DbMissing => "edge_sync_mapping_db_missing",
            Self::DbUnavailable => "edge_sync_mapping_db_unavailable",
            Self::SchemaInvalid => "edge_sync_mapping_schema_invalid",
            Self::WriteFailed => "edge_sync_mapping_write_failed",
        }
    }
}

/// 映射表是否存在（探测用；只读打开，失败按不存在处理）。
///
/// 只判**表名**不判列：列结构不符必须由写入路径报 `SchemaInvalid`（明确错误），
/// 若在探测阶段就当成"没有映射库"，会把 schema 漂移误报成"未初始化"。
fn has_edge_sync_table(db: &Path) -> bool {
    let Ok(conn) = Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
    else {
        return false;
    };
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [EDGE_SYNC_TABLE],
        |row| row.get::<_, i64>(0),
    )
    .map(|exists| exists != 0)
    .unwrap_or(false)
}

/// 表存在 + 必需列齐全（真机 schema 的最小依赖集）。
fn edge_sync_schema_ok(conn: &Connection) -> bool {
    let Ok(mut stmt) = conn.prepare(&format!("PRAGMA table_info({EDGE_SYNC_TABLE})")) else {
        return false;
    };
    let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(1)) else {
        return false;
    };
    let columns: Vec<String> = rows.filter_map(Result::ok).collect();
    if columns.is_empty() {
        return false;
    }
    REQUIRED_COLUMNS
        .iter()
        .all(|required| columns.iter().any(|column| column == required))
}

/// 数据目录内探测云端映射库（参考实现 `edge_sync_db_path_for` 同规则）：
/// 名字匹配 `edge-sync-mapping*.db`、是文件、**确实含 `edge_sync_mapping` 表**，
/// 取 mtime 最新的一个；`-wal`/`-shm` 与目录一律跳过。探测不到返回 None
/// （调用方必须如实报告「未找到」，不得静默成功）。
pub fn discover_edge_sync_db(data_root: &Path) -> Option<PathBuf> {
    let entries = std::fs::read_dir(data_root).ok()?;
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
            continue;
        };
        if !name.starts_with(EDGE_SYNC_DB_PREFIX) || !name.ends_with(".db") {
            continue;
        }
        if !path.is_file() || !has_edge_sync_table(&path) {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        if best.as_ref().is_none_or(|(stamp, _)| modified > *stamp) {
            best = Some((modified, path));
        }
    }
    best.map(|(_, path)| path)
}

/// 打开映射库（写连接；busy_timeout 与 daemon 写入错峰，绝不长锁）。
fn open_readwrite(db: &Path) -> Result<Connection, EdgeSyncError> {
    if !db.is_file() {
        return Err(EdgeSyncError::DbMissing);
    }
    let conn = Connection::open(db).map_err(|_| EdgeSyncError::DbUnavailable)?;
    conn.busy_timeout(Duration::from_secs(10))
        .map_err(|_| EdgeSyncError::DbUnavailable)?;
    Ok(conn)
}

/// 为归并涉及的会话补齐云端归属登记（幂等：重复调用不产生重复行）。
///
/// 语义与参考实现对齐：`session_id = conversation_id = 会话 id`、
/// `msg_channel = 'convmsg:{归属账号 uid}'`、`created_at = 当前 unix 秒`。
/// **已存在的行一律不改写**（改写通道 = 把会话悄悄改到别的云端账号），
/// 只把缺失行补上；空归属（共享会话）跳过并计数。
pub fn register_edge_sync_mappings(
    db: &Path,
    sessions: &[EdgeSyncSession],
    now_unix_seconds: i64,
) -> Result<EdgeSyncWriteOutcome, EdgeSyncError> {
    let conn = open_readwrite(db)?;
    if !edge_sync_schema_ok(&conn) {
        return Err(EdgeSyncError::SchemaInvalid);
    }
    let tx = conn
        .unchecked_transaction()
        .map_err(|_| EdgeSyncError::WriteFailed)?;
    let mut outcome = EdgeSyncWriteOutcome {
        inserted: 0,
        kept: 0,
        skipped_no_owner: 0,
        db_path: db.to_string_lossy().to_string(),
    };
    for session in sessions {
        let owner = session.user_id.trim();
        if owner.is_empty() {
            outcome.skipped_no_owner += 1;
            continue;
        }
        let exists: bool = tx
            .query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM {EDGE_SYNC_TABLE} WHERE session_id = ?1)"),
                [&session.session_id],
                |row| row.get::<_, i64>(0),
            )
            .map(|value| value != 0)
            .map_err(|_| EdgeSyncError::WriteFailed)?;
        if exists {
            // 已有登记（可能来自切号/过户，通道与当前 user_id 不同）——保留原样。
            outcome.kept += 1;
            continue;
        }
        tx.execute(
            &format!(
                "INSERT INTO {EDGE_SYNC_TABLE}                  (session_id, conversation_id, msg_channel, created_at) VALUES (?1, ?2, ?3, ?4)"
            ),
            rusqlite::params![
                session.session_id,
                session.session_id,
                format!("{MSG_CHANNEL_PREFIX}{owner}"),
                now_unix_seconds
            ],
        )
        .map_err(|_| EdgeSyncError::WriteFailed)?;
        outcome.inserted += 1;
    }
    tx.commit().map_err(|_| EdgeSyncError::WriteFailed)?;
    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;

    const UID_A: &str = "11e1dfbf-d66d-42d1-9d1b-d6017334f0b1";
    const UID_B: &str = "89b16d6b-0549-4e1e-8ced-918b5c8152ae";

    /// 造真机同构映射库（NOT NULL 约束 + conversation_id 唯一索引逐字照抄）。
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

    fn rows(db: &Path) -> Vec<(String, String, String, i64)> {
        let conn = Connection::open(db).unwrap();
        let mut stmt = conn
            .prepare("SELECT session_id, conversation_id, msg_channel, created_at FROM edge_sync_mapping ORDER BY session_id")
            .unwrap();
        stmt.query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .unwrap()
        .map(Result::unwrap)
        .collect()
    }

    fn session(id: &str, uid: &str) -> EdgeSyncSession {
        EdgeSyncSession {
            session_id: id.to_string(),
            user_id: uid.to_string(),
        }
    }

    /// 字段语义：session_id = conversation_id = 会话 id，通道 = convmsg:{uid}。
    #[test]
    fn registers_channel_for_session() {
        let temp = tempfile::tempdir().unwrap();
        let db = fixture_edge_db(temp.path(), "edge-sync-mapping-v4.db");
        let outcome =
            register_edge_sync_mappings(&db, &[session("s1", UID_A), session("s2", UID_B)], 1792000000)
                .unwrap();
        assert_eq!(outcome.inserted, 2);
        assert_eq!(outcome.kept, 0);
        assert_eq!(outcome.skipped_no_owner, 0);
        assert_eq!(
            rows(&db),
            vec![
                ("s1".to_string(), "s1".to_string(), format!("convmsg:{UID_A}"), 1792000000),
                ("s2".to_string(), "s2".to_string(), format!("convmsg:{UID_B}"), 1792000000),
            ]
        );
    }

    /// 幂等：同一批会话重复登记不产生重复行，第二次全部计入 kept。
    #[test]
    fn repeated_registration_is_idempotent() {
        let temp = tempfile::tempdir().unwrap();
        let db = fixture_edge_db(temp.path(), "edge-sync-mapping.db");
        let batch = [session("s1", UID_A)];
        register_edge_sync_mappings(&db, &batch, 100).unwrap();
        let again = register_edge_sync_mappings(&db, &batch, 200).unwrap();
        assert_eq!(again.inserted, 0, "不产生重复行");
        assert_eq!(again.kept, 1);
        let rows = rows(&db);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].3, 100, "已存在的行不改写（含 created_at）");
    }

    /// 已有登记但通道不同（切号/过户遗留）：保留原通道，绝不改写。
    #[test]
    fn existing_foreign_channel_is_never_rewritten() {
        let temp = tempfile::tempdir().unwrap();
        let db = fixture_edge_db(temp.path(), "edge-sync-mapping.db");
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute(
                "INSERT INTO edge_sync_mapping (session_id, conversation_id, msg_channel, created_at)                  VALUES ('s1', 's1', ?1, 10)",
                [format!("convmsg:{UID_B}")],
            )
            .unwrap();
        }
        let outcome = register_edge_sync_mappings(&db, &[session("s1", UID_A)], 999).unwrap();
        assert_eq!(outcome.inserted, 0);
        assert_eq!(outcome.kept, 1);
        assert_eq!(rows(&db)[0].2, format!("convmsg:{UID_B}"), "原通道保留");
    }

    /// 空归属（共享会话）跳过并计数——不写 'convmsg:' 空通道。
    #[test]
    fn blank_owner_is_skipped_and_counted() {
        let temp = tempfile::tempdir().unwrap();
        let db = fixture_edge_db(temp.path(), "edge-sync-mapping.db");
        let outcome = register_edge_sync_mappings(&db, &[session("s1", " ")], 1).unwrap();
        assert_eq!(outcome.inserted, 0);
        assert_eq!(outcome.skipped_no_owner, 1);
        assert!(rows(&db).is_empty());
    }

    /// 表缺失/列不符：明确 SchemaInvalid，不静默成功。
    #[test]
    fn missing_or_drifted_table_is_schema_invalid() {
        let temp = tempfile::tempdir().unwrap();
        let missing = temp.path().join("edge-sync-mapping.db");
        let conn = Connection::open(&missing).unwrap();
        conn.execute_batch("CREATE TABLE other (x INTEGER);").unwrap();
        drop(conn);
        assert_eq!(
            register_edge_sync_mappings(&missing, &[session("s1", UID_A)], 1).unwrap_err(),
            EdgeSyncError::SchemaInvalid
        );
        // 列不全（缺 created_at）：同样 SchemaInvalid。
        let drifted = temp.path().join("edge-sync-mapping-v9.db");
        let conn = Connection::open(&drifted).unwrap();
        conn.execute_batch(
            "CREATE TABLE edge_sync_mapping (session_id TEXT, conversation_id TEXT, msg_channel TEXT);",
        )
        .unwrap();
        drop(conn);
        assert_eq!(
            register_edge_sync_mappings(&drifted, &[session("s1", UID_A)], 1).unwrap_err(),
            EdgeSyncError::SchemaInvalid
        );
        assert_eq!(
            EdgeSyncError::SchemaInvalid.code(),
            "edge_sync_mapping_schema_invalid"
        );
        // 库不存在：DbMissing（不是"成功"）。
        assert_eq!(
            register_edge_sync_mappings(&temp.path().join("nope.db"), &[], 1).unwrap_err(),
            EdgeSyncError::DbMissing
        );
    }

    /// 探测：版本后缀/多候选取最新含表者，跳过 -wal/-shm、无表库与目录。
    #[test]
    fn discovery_picks_newest_db_with_table() {
        let temp = tempfile::tempdir().unwrap();
        let older = fixture_edge_db(temp.path(), "edge-sync-mapping-v3.db");
        let newer = fixture_edge_db(temp.path(), "edge-sync-mapping-v4.db");
        // 无表同名库（名字匹配但表不存在）：不得入选。
        let conn = Connection::open(temp.path().join("edge-sync-mapping-v5.db")).unwrap();
        conn.execute_batch("CREATE TABLE other (x INTEGER);").unwrap();
        drop(conn);
        // -wal / 目录：不得入选。
        std::fs::write(temp.path().join("edge-sync-mapping-v4.db-wal"), b"wal").unwrap();
        std::fs::create_dir_all(temp.path().join("edge-sync-mapping-v9.db")).unwrap();
        // 让 v4 的 mtime 明确晚于 v3（部分文件系统 mtime 精度较粗）。
        let now = std::time::SystemTime::now();
        std::fs::File::options()
            .write(true)
            .open(&older)
            .unwrap()
            .set_modified(now - Duration::from_secs(120))
            .unwrap();
        std::fs::File::options()
            .write(true)
            .open(&newer)
            .unwrap()
            .set_modified(now)
            .unwrap();
        assert_eq!(discover_edge_sync_db(temp.path()), Some(newer));
        // 无任何映射库：None（调用方必须报告未找到）。
        let empty = tempfile::tempdir().unwrap();
        assert_eq!(discover_edge_sync_db(empty.path()), None);
    }
}
