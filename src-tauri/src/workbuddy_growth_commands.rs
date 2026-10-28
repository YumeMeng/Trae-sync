//! P2-1：WorkBuddy 成长中心命令面（读 / 写分离）。
//!
//! 纪律（与签到命令同口径）：
//! - 门禁：crate::ensure_login_real_mode_workbuddy（fixture 模式无 WB 基建）；
//! - 会话：池优先（open_session_for_profile），401 强制刷新换新对重试一次
//!   （与 workbuddy_schedule::query_profile_status 同构）；
//! - 写命令**先查后写**：任务不在可领状态（未完成/已领/锁定）时不发写请求；
//! - 写路径不重试（超时可能发生在服务端已发放之后，重试会重复提交）；
//! - 逐账号 fail-soft：单账号失败只落该行 error，不阻塞他账号。
//!
//! 只实现契约清晰的部分（见 infrastructure::workbuddy_growth 模块头）；
//! 抽奖/连登兑换/补登/旅行等标「需实测」未实现。

use std::path::Path;

use serde::Serialize;

use traesync_infrastructure::workbuddy_checkin::{
    open_session_for_profile, open_session_for_profile_forced, WorkBuddyCheckinSession,
    WorkBuddyPoolError,
};
use traesync_infrastructure::workbuddy_growth::{
    claim_task_from_session, read_growth_from_session, WorkBuddyGrowthClaimOutcome,
    WorkBuddyGrowthError, WorkBuddyGrowthSnapshot,
};

/// 单条成长任务 DTO（前端渲染输入）。
#[derive(Debug, Clone, Serialize)]
pub(crate) struct WorkBuddyGrowthTaskDto {
    pub task_code: String,
    pub title: String,
    pub description: String,
    pub reward_credit: u32,
    pub reward_energy: u32,
    /// not_accepted / accepted / in_progress / completed / claimed（或服务端原值）。
    pub accept_status: String,
    pub progress_current: u32,
    pub progress_target: u32,
    pub locked: bool,
    /// 当前可领（未锁 + completed；服务端口径，前端只读不推断）。
    pub claimable: bool,
}

/// 单账号成长中心读结果（fail-soft：error 非空时其余字段为缺省）。
#[derive(Debug, Clone, Serialize)]
pub(crate) struct WorkBuddyGrowthAccountDto {
    pub profile_id: String,
    pub screen_name: String,
    pub tasks: Vec<WorkBuddyGrowthTaskDto>,
    pub streak_days: Option<u32>,
    pub next_tier: Option<String>,
    pub makeup_cards: Option<u32>,
    pub energy: Option<u32>,
    pub level: Option<u32>,
    pub level_name: Option<String>,
    /// 可领积分合计（仅未锁且 completed 任务的 reward_credit）。
    pub claimable_credits: Option<u32>,
    /// 降级读取失败（energy/profile 稳定错误码；不影响 tasks/streak 结果）。
    pub degraded: Vec<String>,
    /// 失败时的稳定错误码（None = 读取成功）。
    pub error: Option<String>,
}

/// 领奖回执（幂等口径：already_claimed = 已领过，不多发）。
#[derive(Debug, Clone, Serialize)]
pub(crate) struct WorkBuddyGrowthClaimDto {
    pub profile_id: String,
    pub task_code: String,
    /// claimed / already_claimed / not_claimable / rejected。
    pub outcome: String,
    /// 本次实发积分（仅 claimed 时 > 0；取服务端实发值）。
    pub credit: u32,
    pub energy: u32,
    /// 业务拒绝原因（服务端文案；None = 无）。
    pub detail: Option<String>,
}

/// 快照 → DTO（纯映射，离线单测口径）。
fn account_dto(
    profile_id: &str,
    screen_name: &str,
    snapshot: &WorkBuddyGrowthSnapshot,
) -> WorkBuddyGrowthAccountDto {
    WorkBuddyGrowthAccountDto {
        profile_id: profile_id.to_string(),
        screen_name: screen_name.to_string(),
        tasks: snapshot
            .tasks
            .iter()
            .map(|task| WorkBuddyGrowthTaskDto {
                task_code: task.task_code.clone(),
                title: task.title.clone(),
                description: task.description.clone(),
                reward_credit: task.reward_credit,
                reward_energy: task.reward_energy,
                accept_status: task.accept_status.as_str().to_string(),
                progress_current: task.progress_current,
                progress_target: task.progress_target,
                locked: task.locked,
                claimable: task.is_claimable(),
            })
            .collect(),
        streak_days: Some(snapshot.streak_days),
        next_tier: Some(snapshot.next_tier.clone()),
        makeup_cards: Some(snapshot.makeup_cards),
        energy: snapshot.energy,
        level: snapshot.level,
        level_name: snapshot.level_name.clone(),
        claimable_credits: Some(snapshot.claimable_credits),
        degraded: snapshot.degraded.clone(),
        error: None,
    }
}

/// 失败行（fail-soft：稳定错误码落 error，其余字段缺省）。
fn failed_dto(profile_id: &str, screen_name: &str, code: String) -> WorkBuddyGrowthAccountDto {
    WorkBuddyGrowthAccountDto {
        profile_id: profile_id.to_string(),
        screen_name: screen_name.to_string(),
        tasks: Vec::new(),
        streak_days: None,
        next_tier: None,
        makeup_cards: None,
        energy: None,
        level: None,
        level_name: None,
        claimable_credits: None,
        degraded: Vec::new(),
        error: Some(code),
    }
}

/// 池错误 → 稳定 detail 码（与自动签到同口径）。
fn map_pool_error(error: &WorkBuddyPoolError) -> String {
    match error {
        WorkBuddyPoolError::PoolEmpty | WorkBuddyPoolError::RecordMissing => {
            "workbuddy_growth_account_missing".to_string()
        }
        WorkBuddyPoolError::RefreshRejected => "workbuddy_checkin_refresh_rejected".to_string(),
        WorkBuddyPoolError::CircuitOpen => "workbuddy_checkin_refresh_circuit_open".to_string(),
        WorkBuddyPoolError::RequestFailed | WorkBuddyPoolError::ResponseInvalid => {
            "workbuddy_growth_request_failed".to_string()
        }
        WorkBuddyPoolError::StoreIo => "workbuddy_pool_invalid".to_string(),
        WorkBuddyPoolError::CurrentAccountNotInPool => {
            "workbuddy_growth_account_missing".to_string()
        }
    }
}

/// 读成长中心（401 → 强制刷新换新对重试一次；与签到链同口径）。
fn read_growth_for_profile(
    login_root: &Path,
    profile_id: &str,
) -> Result<WorkBuddyGrowthSnapshot, String> {
    let now = traesync_infrastructure::workbuddy_credential::unix_ms_now() / 1000;
    let (session, _renewal) = open_session_for_profile(login_root, profile_id, now)
        .map_err(|error| map_pool_error(&error))?;
    match read_growth_from_session(&session) {
        Ok(snapshot) => Ok(snapshot),
        Err(WorkBuddyGrowthError::AuthMismatch) => {
            let (refreshed, _renewal) = open_session_for_profile_forced(login_root, profile_id, now)
                .map_err(|error| map_pool_error(&error))?;
            read_growth_from_session(&refreshed).map_err(|error| error.code().to_string())
        }
        Err(error) => Err(error.code().to_string()),
    }
}

/// 写路径内核（注入读/写闭包，离线单测幂等与先查后写纪律）。
///
/// 顺序：先读任务列表定位该 task_code → 不可领（未完成/锁定/已领）**不写**；
/// 可领才发一次写请求（不重试）；服务端回 already_claimed 按幂等空操作。
fn claim_task_inner(
    profile_id: &str,
    task_code: &str,
    read: &dyn Fn() -> Result<WorkBuddyGrowthSnapshot, String>,
    write: &dyn Fn(&str) -> Result<WorkBuddyGrowthClaimOutcome, String>,
) -> Result<WorkBuddyGrowthClaimDto, String> {
    let snapshot = read()?;
    let Some(task) = snapshot
        .tasks
        .iter()
        .find(|task| task.task_code == task_code)
    else {
        return Err("workbuddy_growth_task_unknown".to_string());
    };
    if !task.is_claimable() {
        // 已领 / 未完成 / 锁定：不重复提交写请求（写纪律）。
        return Ok(WorkBuddyGrowthClaimDto {
            profile_id: profile_id.to_string(),
            task_code: task_code.to_string(),
            outcome: "not_claimable".to_string(),
            credit: 0,
            energy: 0,
            detail: None,
        });
    }
    match write(task_code)? {
        WorkBuddyGrowthClaimOutcome::Claimed { credit, energy } => Ok(WorkBuddyGrowthClaimDto {
            profile_id: profile_id.to_string(),
            task_code: task_code.to_string(),
            outcome: "claimed".to_string(),
            credit,
            energy,
            detail: None,
        }),
        WorkBuddyGrowthClaimOutcome::AlreadyClaimed => Ok(WorkBuddyGrowthClaimDto {
            profile_id: profile_id.to_string(),
            task_code: task_code.to_string(),
            outcome: "already_claimed".to_string(),
            credit: 0,
            energy: 0,
            detail: None,
        }),
        WorkBuddyGrowthClaimOutcome::Rejected { code, msg } => Ok(WorkBuddyGrowthClaimDto {
            profile_id: profile_id.to_string(),
            task_code: task_code.to_string(),
            outcome: "rejected".to_string(),
            credit: 0,
            energy: 0,
            detail: Some(format!("{msg}（业务码 {code}）")),
        }),
    }
}

/// 读：成长中心逐账号快照（任务列表 + 连签/能量/等级 + 可领积分合计）。
///
/// profile_id=Some → 单账号（不在池内报稳定错误码）；None → 全池批查
/// （fail-soft：单账号失败只落该行 error）。
#[tauri::command]
pub(crate) async fn get_workbuddy_growth_overview(
    profile_id: Option<String>,
    state: tauri::State<'_, crate::AppState>,
) -> Result<Vec<WorkBuddyGrowthAccountDto>, String> {
    crate::ensure_login_real_mode_workbuddy(&state)?;
    let login_root = crate::workbuddy_commands::workbuddy_login_root(&state)?;
    crate::run_blocking("workbuddy_growth_overview_join_failed", move || {
        use traesync_infrastructure::workbuddy_login_credential::WorkBuddyLoginStore;
        let summaries: Vec<(String, String)> = WorkBuddyLoginStore::new(login_root.clone())
            .list_summaries()
            .unwrap_or_default()
            .into_iter()
            .map(|summary| (summary.profile_id, summary.screen_name))
            .collect();
        let targets = match profile_id.as_deref() {
            Some(id) => {
                let found = summaries
                    .iter()
                    .find(|(pid, _)| pid == id)
                    .ok_or_else(|| "workbuddy_growth_account_missing".to_string())?;
                vec![found.clone()]
            }
            None => summaries,
        };
        Ok(targets
            .into_iter()
            .map(|(pid, name)| match read_growth_for_profile(&login_root, &pid) {
                Ok(snapshot) => account_dto(&pid, &name, &snapshot),
                Err(code) => failed_dto(&pid, &name, code),
            })
            .collect::<Vec<_>>())
    })
    .await
}

/// 写：领取单条任务奖励（先查后写 + 单次发送，幂等由服务端 already_claimed 兜底）。
#[tauri::command]
pub(crate) async fn workbuddy_growth_claim_task(
    profile_id: String,
    task_code: String,
    state: tauri::State<'_, crate::AppState>,
) -> Result<WorkBuddyGrowthClaimDto, String> {
    crate::ensure_login_real_mode_workbuddy(&state)?;
    let login_root = crate::workbuddy_commands::workbuddy_login_root(&state)?;
    crate::run_blocking("workbuddy_growth_claim_join_failed", move || {
        let read = || read_growth_for_profile(&login_root, &profile_id);
        let write = |code: &str| -> Result<WorkBuddyGrowthClaimOutcome, String> {
            let now = traesync_infrastructure::workbuddy_credential::unix_ms_now() / 1000;
            let (session, _renewal) = open_session_for_profile(&login_root, &profile_id, now)
                .map_err(|error| map_pool_error(&error))?;
            claim_with_retry(&session, &login_root, &profile_id, code)
        };
        claim_task_inner(&profile_id, &task_code, &read, &write)
    })
    .await
}

/// 领奖 + 401 兜底（强制刷新换新对重试一次；**只在认证失效时重试**，
/// 网络/5xx 一律不重试——写路径防重复提交）。
fn claim_with_retry(
    session: &WorkBuddyCheckinSession,
    login_root: &Path,
    profile_id: &str,
    task_code: &str,
) -> Result<WorkBuddyGrowthClaimOutcome, String> {
    match claim_task_from_session(session, task_code) {
        Ok(outcome) => Ok(outcome),
        Err(WorkBuddyGrowthError::AuthMismatch) => {
            let now = traesync_infrastructure::workbuddy_credential::unix_ms_now() / 1000;
            let (refreshed, _renewal) = open_session_for_profile_forced(login_root, profile_id, now)
                .map_err(|error| map_pool_error(&error))?;
            claim_task_from_session(&refreshed, task_code)
                .map_err(|error| error.code().to_string())
        }
        Err(error) => Err(error.code().to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use traesync_infrastructure::workbuddy_growth::{
        WorkBuddyGrowthTask, WorkBuddyTaskAcceptStatus,
    };

    fn snapshot_with(status: WorkBuddyTaskAcceptStatus, locked: bool) -> WorkBuddyGrowthSnapshot {
        // 按钮文案只在**真正完成**时给「已完成」（真机口径：未完成任务的按钮是
        // 「去完成/查看详情/领取更多/缺省」）。必须在 move 之前取值。
        let done_button = if status == WorkBuddyTaskAcceptStatus::Completed {
            "已完成".to_string()
        } else {
            String::new()
        };
        // 真机口径：progress 只在**已完成**任务上有值（其余 18 条均为 null）。
        // 未完成却给 1/1 会让 is_claimable 误判（本单测抓到的坑）。
        let (progress_current, progress_target) = if status == WorkBuddyTaskAcceptStatus::Completed {
            (1, 1)
        } else {
            (0, 0)
        };
        WorkBuddyGrowthSnapshot {
            tasks: vec![WorkBuddyGrowthTask {
                task_code: "first_buddy".to_string(),
                title: "创建第一个 Buddy".to_string(),
                description: String::new(),
                reward_credit: 100,
                reward_energy: 2,
                accept_status: status,
                progress_current,
                progress_target,
                locked,
                claimed_button_text: done_button,
            }],
            ..Default::default()
        }
    }

    /// 写命令幂等：已完成才写；服务端 already_claimed → 空操作、credit=0。
    #[test]
    fn claim_returns_already_claimed_without_extra_credit() {
        let read = || Ok(snapshot_with(WorkBuddyTaskAcceptStatus::Completed, false));
        let writes = std::sync::atomic::AtomicUsize::new(0);
        let write = |_code: &str| {
            writes.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(WorkBuddyGrowthClaimOutcome::AlreadyClaimed)
        };
        let receipt = claim_task_inner("wb-uid", "first_buddy", &read, &write).expect("应成功");
        assert_eq!(receipt.outcome, "already_claimed");
        assert_eq!(receipt.credit, 0);
        assert_eq!(writes.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    /// 未完成/已领/锁定：**不发写请求**（先查后写纪律）。
    #[test]
    fn not_claimable_never_writes() {
        for (status, locked) in [
            (WorkBuddyTaskAcceptStatus::InProgress, false),
            (WorkBuddyTaskAcceptStatus::Claimed, false),
            (WorkBuddyTaskAcceptStatus::Completed, true),
        ] {
            let read = || Ok(snapshot_with(status.clone(), locked));
            let write = |_code: &str| -> Result<WorkBuddyGrowthClaimOutcome, String> {
                panic!("不可领任务不得发写请求");
            };
            let receipt = claim_task_inner("wb-uid", "first_buddy", &read, &write).expect("应成功");
            assert_eq!(receipt.outcome, "not_claimable");
            assert_eq!(receipt.credit, 0);
        }
    }

    /// 真实发放：credit/energy 取服务端实发值（不是活动配置值）。
    #[test]
    fn claim_reports_server_granted_credit() {
        let read = || Ok(snapshot_with(WorkBuddyTaskAcceptStatus::Completed, false));
        let write = |_code: &str| {
            Ok(WorkBuddyGrowthClaimOutcome::Claimed {
                credit: 120,
                energy: 3,
            })
        };
        let receipt = claim_task_inner("wb-uid", "first_buddy", &read, &write).expect("应成功");
        assert_eq!(receipt.outcome, "claimed");
        assert_eq!(receipt.credit, 120);
        assert_eq!(receipt.energy, 3);
    }

    /// 未知 task_code：明确报稳定码，不写。
    #[test]
    fn unknown_task_is_rejected_before_write() {
        let read = || Ok(snapshot_with(WorkBuddyTaskAcceptStatus::Completed, false));
        let write = |_code: &str| -> Result<WorkBuddyGrowthClaimOutcome, String> {
            panic!("未知任务不得发写请求");
        };
        let error = claim_task_inner("wb-uid", "nope", &read, &write).expect_err("应报错");
        assert_eq!(error, "workbuddy_growth_task_unknown");
    }

    /// 读失败透传稳定码（不在写之前静默吞因）。
    #[test]
    fn read_failure_propagates_before_write() {
        let read = || Err("workbuddy_growth_auth_mismatch".to_string());
        let write = |_code: &str| -> Result<WorkBuddyGrowthClaimOutcome, String> {
            panic!("读失败不得写");
        };
        let error = claim_task_inner("wb-uid", "first_buddy", &read, &write).expect_err("应报错");
        assert_eq!(error, "workbuddy_growth_auth_mismatch");
    }

    /// 读 DTO 映射：可领标记只由「未锁 + completed」决定，合计只算可领任务。
    #[test]
    fn account_dto_marks_claimable_and_sums_credits() {
        let mut snapshot = snapshot_with(WorkBuddyTaskAcceptStatus::Completed, false);
        snapshot.claimable_credits = 100;
        snapshot.streak_days = 9;
        snapshot.next_tier = "14d".to_string();
        snapshot.makeup_cards = 2;
        snapshot.energy = Some(7);
        let dto = account_dto("wb-uid", "甲账号", &snapshot);
        assert_eq!(dto.tasks.len(), 1);
        assert!(dto.tasks[0].claimable);
        assert_eq!(dto.tasks[0].accept_status, "completed");
        assert_eq!(dto.claimable_credits, Some(100));
        assert_eq!(dto.streak_days, Some(9));
        assert_eq!(dto.next_tier.as_deref(), Some("14d"));
        assert_eq!(dto.makeup_cards, Some(2));
        assert_eq!(dto.energy, Some(7));
        assert!(dto.error.is_none());
    }

    /// 失败行：error 落稳定码，其余字段全缺省（不伪装成「没有任务」）。
    #[test]
    fn failed_dto_has_no_fake_data() {
        let dto = failed_dto("wb-uid", "乙账号", "workbuddy_growth_auth_mismatch".to_string());
        assert_eq!(dto.error.as_deref(), Some("workbuddy_growth_auth_mismatch"));
        assert!(dto.tasks.is_empty());
        assert_eq!(dto.claimable_credits, None);
        assert_eq!(dto.streak_days, None);
    }
}

