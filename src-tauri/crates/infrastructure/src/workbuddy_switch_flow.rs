//! P19.1：WorkBuddy 切号自动过户编排（对齐 Trae 切号语义——用户指摘
//! 「转移历史会话手动按钮与 Trae 逻辑不符，应切号时无感完成」）。
//!
//! 编排（核心注入式，离线单测状态机；生产装配在组合根命令层）：
//!
//! ```text
//! 1. 读切号前 .info uid（= previous；过户方向 previous→target）
//! 2. 滚动单备份原 .info（`{info}.switch-bak`；命名与纪律沿用
//!    workbuddy_switch_experiment 的 `.experiment-bak`——同一时刻仅一份，
//!    备份失败即拒绝继续，零写副作用）
//! 3. run_switch_experiment（B1 实验路径：写 .info 目标凭据
//!    〔ToolEnvelope，AES-256-GCM 信封——明文 token 不落盘〕→ 前置进程
//!    纪律 observe/close；冷启动延后到过户后统一执行）
//! 4. 切号验证：.info 当前账号 == 目标（文件面；任务书口径）；**不符即回滚**
//!    （字节级写回 `.switch-bak` + 读回比对，FIX-19R）：回滚成功报
//!    `workbuddy_switch_rolled_back`（客户端登录态确未改动），回滚失败报
//!    `workbuddy_switch_rollback_failed`（客户端可能已是目标账号，前端必须
//!    提示用户手动检查）；切号成功路径清理 `.switch-bak`
//! 5. 自动过户：**显式方向** previous→target（不走 resolve_account_direction
//!    ——sessions fallback 在切号场景可能把 current 判成旧账号【旧账号
//!    会话最近活跃】，方向反了即灾难；切号编排自身持有权威方向）
//!    → 完全退出 → transfer_sessions（含软删行、cloud 红线）→ 冷启动
//! 6. **过户失败不回滚切号**（会话归属可后补，切号本身优先成功）——
//!    失败如实报因在回执 transfer_error
//! ```
//!
//! 轮换副作用提示（transfer 无关，切号写凭据时同步生效）：工具加密
//! 信封写入的 access/refresh 对取自账号池；daemon 持有的旧对在客户端
//! 侧自然失效——客户端如提示重新登录，属切号预期行为。

use std::fs;
use std::path::{Path, PathBuf};

use crate::workbuddy_switch_experiment::{ExperimentError, ExperimentReceipt};
use crate::workbuddy_transfer::{ClientProcessState, TransferError, TransferReceipt};

/// 过户执行结果（编排内核口径：计划为零转 Nothing，否则执行）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransferFlowResult {
    /// 事务过户完成（含软删行；cloud 残留只报告不触碰）。
    Executed(TransferReceipt),
    /// 待过户为 0——跳过关应用与写库（与 B1「无需关应用」分支一致）。
    Nothing { current_sessions: u64 },
}

/// 切号编排错误（过户失败不在此列——见模块头「不回滚」纪律）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SwitchFlowError {
    /// 目标账号不在账号池（切号无从取凭据）。
    TargetNotInPool,
    /// 目标与切号前账号相同（防御，正常路径不可达——前端不给同项）。
    SameAccount,
    /// 切号实验失败（进程 Unknown / 关闭失败 / .info 缺失或损坏 / 写失败）。
    Experiment(ExperimentError),
    /// 切号验证不符：写凭据后 .info 当前账号 != 目标（防御——正常路径
    /// 快照即写入值；出现说明客户端并发改写，诚实拒绝进过户）。
    /// 无回滚材料（`rollback: None`）时的口径；生产路径见后两项。
    SwitchVerifyFailed,
    /// 切号验证不符且**已回滚**：`.info` 已逐字节恢复切号前内容，客户端
    /// 登录态确未改动（FIX-19R）。
    SwitchVerifyRolledBack,
    /// 切号验证不符且**回滚失败**：`.info` 可能仍是目标账号凭据——前端必须
    /// 提示用户到客户端核对当前登录账号（FIX-19R）；`.switch-bak` 保留作
    /// 最后恢复材料。
    SwitchVerifyRollbackFailed,
    /// 过户前置进程检查失败（Unknown 拒绝一切写副作用——P14-2 边界）。
    TransferProcessStateUnknown,
    /// 过户前置关闭失败。
    TransferCloseFailed,
}

impl SwitchFlowError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::TargetNotInPool => "workbuddy_switch_target_not_in_pool",
            Self::SameAccount => "workbuddy_switch_same_account",
            Self::Experiment(error) => error.code(),
            Self::SwitchVerifyFailed => "workbuddy_switch_verify_failed",
            Self::SwitchVerifyRolledBack => "workbuddy_switch_rolled_back",
            Self::SwitchVerifyRollbackFailed => "workbuddy_switch_rollback_failed",
            Self::TransferProcessStateUnknown => "wb_transfer_process_state_unknown",
            Self::TransferCloseFailed => "wb_transfer_close_failed",
        }
    }
}

// ===== FIX-19R：写前备份 + 验证失败回滚 =====

/// 回滚材料（FIX-19R）：切号写凭据**之前**抓取的原 `.info` 字节面。
///
/// 纪律与 `workbuddy_switch_experiment` 的 `.experiment-bak` 一致——滚动单份、
/// 同一时刻仅一份、命名沿 `{info}.switch-bak` 后缀形态；差别在于备份时机：
/// 实验内备份发生在**实验自己写回之前**（无法覆盖「编排层验证失败」这一
/// 后续窗口），本材料的备份发生在**编排进入实验之前**，因此覆盖到验证阶段。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SwitchRollbackMaterial {
    /// 会话文件路径（`{auth_dir}/{auth_id}.info`）。
    pub info_path: PathBuf,
    /// 原文件内容（回滚写回的真源；文件缺失时为 None——此时实验必然
    /// 以 InfoMissing 失败，不存在需回滚的写窗口）。
    pub original: Option<String>,
}

/// 会话文件的原文件路径 + 内容（备份 + 回滚写回用；只读，零副作用）。
pub fn capture_switch_rollback_material(auth_dir: &Path, auth_id: &str) -> SwitchRollbackMaterial {
    let info_path = crate::workbuddy_credential::session_file_in(auth_dir, auth_id);
    let original = fs::read_to_string(&info_path).ok();
    SwitchRollbackMaterial { info_path, original }
}

/// `{info}.switch-bak` 路径（滚动单份；命名形态沿用实验的 `.experiment-bak`）。
pub fn switch_backup_path(info_path: &Path) -> PathBuf {
    let mut name = info_path
        .file_name()
        .map(|name| name.to_os_string())
        .unwrap_or_default();
    name.push(".switch-bak");
    info_path.with_file_name(name)
}

/// 写前滚动单备份（覆盖旧备份；同一时刻仅一份——项目铁律口径）。
/// false = 备份未落盘，调用方必须**拒绝继续**（零写副作用优先于切号成功率）。
pub fn write_switch_backup(material: &SwitchRollbackMaterial) -> bool {
    let Some(original) = material.original.as_ref() else {
        return false;
    };
    fs::write(switch_backup_path(&material.info_path), original).is_ok()
}

/// 回滚核心（对齐 TRAE `rollback_master_login_bytes` 的字节级纪律）：
/// 原字节整体写回 + **读回比对**——字节一致才算回滚成功（强于解密/解析验证）。
/// 无原始内容（写前文件就不可读）时天然原状，按成功计。
pub fn rollback_switch_info(material: &SwitchRollbackMaterial) -> bool {
    let Some(original) = material.original.as_ref() else {
        return true;
    };
    fs::write(&material.info_path, original)
        .and_then(|()| fs::read_to_string(&material.info_path))
        .map(|written_back| &written_back == original)
        .unwrap_or(false)
}

/// 切号成功后清理 `.switch-bak`（成功路径不留备份残件；清理失败不影响
/// 切号结果——下次切号滚动覆盖，回滚材料永不多份）。
pub fn clear_switch_backup(material: &SwitchRollbackMaterial) -> bool {
    fs::remove_file(switch_backup_path(&material.info_path)).is_ok()
}

/// 切号编排回执（组合根 DTO 的来源；switched=true 时过户结果看
/// transfer / transfer_error / transfer_nothing 三字段）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SwitchFlowOutcome {
    /// 切号是否成功（实验写入 + 验证通过）。
    pub switched: bool,
    /// 目标账号 uid。
    pub target_uid: String,
    /// 切号前账号 uid（过户方向起点；防御同账号时 None）。
    pub previous_uid: Option<String>,
    /// 切号实验回执（.info 备份路径/写回/冷启动标记）。
    pub experiment: Option<ExperimentReceipt>,
    /// 冷启动后的文件面登录态（best-effort 强验证；失败不否定切号）。
    pub post_status: Option<String>,
    /// 过户结果（切换成功且执行到过户时有值）。
    pub transfer: Option<TransferFlowResult>,
    /// 过户失败报因（稳定错误码；None = 过户成功或无需过户）。
    pub transfer_error: Option<String>,
    /// 过户后是否发起了冷启动（重启客户端读新凭据与新库态）。
    pub restarted: bool,
}

/// 编排依赖注入（全部离线可测；生产装配在组合根）。
pub struct SwitchFlowDeps<'a> {
    /// 读切号前 .info uid（快照解析；None/Err 由实现决定语义）。
    pub read_current_uid: &'a dyn Fn() -> Result<String, SwitchFlowError>,
    /// 切号实验（写 .info 目标凭据；**不含冷启动**——延后到过户后统一
    /// 执行，避免「关→写→起→再关→写库→再起」两次重启）。
    pub run_experiment: &'a dyn Fn() -> Result<ExperimentReceipt, ExperimentError>,
    /// FIX-19R 回滚材料（切号写凭据**之前**的原 `.info` 字节面）。
    /// None = 未注入（离线状态机测试口径）：验证失败退回旧错误码
    /// `workbuddy_switch_verify_failed`，不声称「已回滚」。
    /// 生产装配必须注入（组合根 `capture_switch_rollback_material`）。
    pub rollback: Option<&'a SwitchRollbackMaterial>,
    /// 切号验证：读 .info 当前账号（快照 uid）。
    pub verify_switch: &'a dyn Fn() -> Result<String, SwitchFlowError>,
    /// 清除登出标记（WorkDaddy `retireLogoutMarker` 同语义）：验证通过后调用，
    /// 删掉 `{会话文件}.logged-out`——否则客户端把刚写入的新凭据仍当「已登出」
    /// （切号/捕获成功后必须退休标记）。None = 不处理（离线状态机测试可不注入）。
    pub retire_logout_marker: Option<&'a dyn Fn() -> bool>,
    /// 过户执行（显式方向 current/previous 由内核传入；实现内部
    /// build_transfer_plan → 零行转 Nothing → transfer_sessions）。
    pub run_transfer: &'a dyn Fn(&str, &str) -> Result<TransferFlowResult, TransferError>,
    /// 进程观察（过户前置；Unknown 拒绝写副作用）。
    pub observe: &'a dyn Fn() -> ClientProcessState,
    /// 关闭编排（优雅→强杀；退出确认由 observe 复核）。
    pub close: &'a dyn Fn() -> bool,
    /// 冷启动动作（None = 跳过，回执 restarted=false 如实报告）。
    pub start: Option<&'a dyn Fn() -> bool>,
    /// 冷启动后强验证（best-effort：.info 未被客户端改回/登出；失败仅
    /// 回执 post_status=None，不否定切号）。
    pub post_verify: Option<&'a dyn Fn() -> Option<String>>,
}

/// 切号 + 自动过户编排核心（状态机；生产装配见组合根）。
pub fn switch_with_auto_transfer(
    target_uid: &str,
    deps: &SwitchFlowDeps<'_>,
) -> Result<SwitchFlowOutcome, SwitchFlowError> {
    // 1) 切号前账号（过户方向起点）。
    let previous_uid = (deps.read_current_uid)()?;
    if previous_uid == target_uid {
        return Err(SwitchFlowError::SameAccount);
    }
    // 1.5) FIX-19R 写前滚动单备份（`{info}.switch-bak`）：必须在实验改写
    //      `.info` **之前**落盘，否则验证失败时无材料可回滚（实验自带的
    //      `.experiment-bak` 只覆盖实验自身的写失败窗口）。备份失败即拒绝
    //      继续——宁可不切号，也不能制造「报失败但客户端已换号」的窗口。
    if let Some(material) = deps.rollback {
        if !write_switch_backup(material) {
            return Err(SwitchFlowError::Experiment(ExperimentError::WriteFailed));
        }
    }
    // 2) 切号实验（写 .info 目标凭据；前置进程纪律在实验内部）。
    //    实验失败**不清理** .switch-bak：实验的「删原文件 → rename 临时文件」两步
    //    之间失败会让 .info 缺失，此时备份是唯一恢复材料（与实验自带备份同纪律）。
    let experiment = (deps.run_experiment)().map_err(SwitchFlowError::Experiment)?;
    // 3) 切号验证（任务书口径：.info 当前账号 == 目标）。
    let verified_uid = (deps.verify_switch)()?;
    if verified_uid != target_uid {
        // 3.1) FIX-19R 回滚：`.info` 此刻已是目标账号凭据，直接 Err 会让
        //      客户端停在「工具报失败、客户端已换号」的双重误导态。先按
        //      字节级纪律恢复原文件，再按恢复结果给两态错误码。
        let Some(material) = deps.rollback else {
            // 未注入回滚材料（离线状态机测试口径）：不谎称已回滚。
            return Err(SwitchFlowError::SwitchVerifyFailed);
        };
        return Err(if rollback_switch_info(material) {
            // 已回滚：客户端登录态确未改动（前端文案可如此声明）。
            SwitchFlowError::SwitchVerifyRolledBack
        } else {
            // 回滚失败：客户端可能仍是目标账号——前端必须要求人工核对；
            // `.switch-bak` 保留作最后恢复材料，此处不清理。
            SwitchFlowError::SwitchVerifyRollbackFailed
        });
    }
    // 3.2) 切号成功：清理 `.switch-bak`（成功路径不留残件；失败清理不影响
    //      切号结果——下次切号滚动覆盖，回滚材料永不多份）。
    if let Some(material) = deps.rollback {
        clear_switch_backup(material);
    }
    // 3.5) 退休登出标记（WorkDaddy `retireLogoutMarker` 同语义）：新凭据已写入且
    //      验证通过，残留的 `{会话文件}.logged-out` 会让客户端把本次登录仍判成
    //      「已登出」——必须在切号成功后立即删除（幂等：无标记时无副作用）。
    if let Some(retire) = deps.retire_logout_marker {
        retire();
    }
    // 4) 自动过户（显式方向；失败不回滚切号——失败转回执字段）。
    let mut outcome = SwitchFlowOutcome {
        switched: true,
        target_uid: target_uid.to_string(),
        previous_uid: Some(previous_uid.clone()),
        experiment: Some(experiment),
        post_status: None,
        transfer: None,
        transfer_error: None,
        restarted: false,
    };
    // 前置进程检查（Unknown 拒绝写副作用；Running 先关后复核）。
    enum PreCheck {
        Proceed,
        CloseFailed,
        ProcessUnknown,
    }
    let precheck = match (deps.observe)() {
        ClientProcessState::NotRunning => PreCheck::Proceed,
        ClientProcessState::Running => {
            if !(deps.close)() || (deps.observe)() != ClientProcessState::NotRunning {
                PreCheck::CloseFailed
            } else {
                PreCheck::Proceed
            }
        }
        ClientProcessState::Unknown => PreCheck::ProcessUnknown,
    };
    match precheck {
        PreCheck::Proceed => match (deps.run_transfer)(target_uid, &previous_uid) {
            Ok(result) => outcome.transfer = Some(result),
            Err(error) => outcome.transfer_error = Some(error.code().to_string()),
        },
        PreCheck::CloseFailed => {
            outcome.transfer_error =
                Some(SwitchFlowError::TransferCloseFailed.code().to_string());
        }
        PreCheck::ProcessUnknown => {
            outcome.transfer_error =
                Some(SwitchFlowError::TransferProcessStateUnknown.code().to_string());
        }
    }
    // 5) 冷启动（过户后统一一次；客户端起来读新凭据与新库态）。
    if let Some(start) = deps.start {
        outcome.restarted = start();
    }
    // 6) 冷启动后强验证（best-effort：失败不否定切号，如实回执）。
    if outcome.restarted {
        if let Some(post_verify) = deps.post_verify {
            outcome.post_status = post_verify();
        }
    }
    Ok(outcome)
}

/// 过户影响面预览（对齐 Trae preview_master_switch 形态）。
///
/// 方向口径与执行一致：previous = 切号前账号（当前 .info uid）、
/// current = 目标账号——预览「切到目标后有多少会话/项目将被转移」。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SwitchPreview {
    /// 切号前账号 uid（预览基准；label 由组合根映射昵称）。
    pub previous_uid: String,
    /// 目标账号 uid（None = 仅账号清单，未选定目标）。
    pub target_uid: Option<String>,
    /// 待过户 local 会话数（含软删行）。
    pub pending_local_rows: Option<u64>,
    /// 待过户会话涉及的项目数（cwd 维度 distinct）。
    pub pending_project_count: Option<u64>,
    /// 目标账号现有会话数。
    pub current_account_rows: Option<u64>,
    /// 切号前账号名下 cloud 会话数（红线：不碰；>0 UI 明示）。
    pub cloud_residual_rows: Option<u64>,
}

/// 影响面统计（只读；db 缺失/读取失败由调用方降级为 None——预览是
/// 辅助决策面，不阻塞切号入口）。
pub fn count_pending_projects(db: &Path, previous_uid: &str) -> Option<u64> {
    let conn = rusqlite::Connection::open_with_flags(
        db,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .ok()?;
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(DISTINCT cwd) FROM sessions \
             WHERE user_id = ?1 AND transport = 'local'",
            [previous_uid],
            |row| row.get(0),
        )
        .ok()?;
    Some(count.max(0) as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    /// 状态机：目标与前账号相同 → SameAccount（防御，不进实验）。
    #[test]
    fn same_account_is_rejected_before_experiment() {
        let experiment_calls = Cell::new(0u32);
        let deps = SwitchFlowDeps {
            read_current_uid: &|| Ok("uid-a".to_string()),
            rollback: None,
            run_experiment: &|| {
                experiment_calls.set(experiment_calls.get() + 1);
                unreachable!("同账号防御必须先于实验")
            },
            verify_switch: &|| unreachable!(),
            run_transfer: &|_, _| unreachable!(),
            observe: &|| unreachable!(),
            close: &|| unreachable!(),
            start: None,
            retire_logout_marker: None,
            post_verify: None,
        };
        assert_eq!(
            switch_with_auto_transfer("uid-a", &deps).unwrap_err(),
            SwitchFlowError::SameAccount
        );
        assert_eq!(experiment_calls.get(), 0);
    }

    /// 切号验证不符：不进过户（防御态——客户端并发改写诚实拒绝）。
    #[test]
    fn verify_mismatch_blocks_transfer() {
        let transfer_calls = Cell::new(0u32);
        let deps = SwitchFlowDeps {
            read_current_uid: &|| Ok("uid-a".to_string()),
            rollback: None,
            run_experiment: &|| {
                Ok(ExperimentReceipt {
                    mode: crate::workbuddy_switch_experiment::WriteMode::ToolEnvelope,
                    backup_path: std::path::PathBuf::from("bak"),
                    wrote_info: true,
                    cold_started: false,
                    post_status: None,
                    post_uid: Some("uid-b".to_string()),
                })
            },
            verify_switch: &|| Ok("uid-a".to_string()), // 客户端并发改回
            run_transfer: &|_, _| {
                transfer_calls.set(transfer_calls.get() + 1);
                unreachable!("验证不符不得进过户")
            },
            observe: &|| unreachable!(),
            close: &|| unreachable!(),
            start: None,
            retire_logout_marker: None,
            post_verify: None,
        };
        assert_eq!(
            switch_with_auto_transfer("uid-b", &deps).unwrap_err(),
            SwitchFlowError::SwitchVerifyFailed
        );
        assert_eq!(transfer_calls.get(), 0);
    }

    /// 快乐路径：实验 → 验证 → 关闭 → 过户 → 冷启动 → 强验证；回执
    /// switched=true + transfer=Executed + restarted=true。
    #[test]
    fn happy_path_switch_then_transfer_then_restart() {
        let close_calls = Cell::new(0u32);
        // 进程状态模拟：Running → close 后 NotRunning（observe 复核口径）。
        let running = Cell::new(true);
        let transferred = Cell::new(Option::<(String, String)>::None);
        let deps = SwitchFlowDeps {
            read_current_uid: &|| Ok("uid-a".to_string()),
            rollback: None,
            run_experiment: &|| {
                Ok(ExperimentReceipt {
                    mode: crate::workbuddy_switch_experiment::WriteMode::ToolEnvelope,
                    backup_path: std::path::PathBuf::from("bak"),
                    wrote_info: true,
                    cold_started: false,
                    post_status: None,
                    post_uid: Some("uid-b".to_string()),
                })
            },
            verify_switch: &|| Ok("uid-b".to_string()),
            run_transfer: &|current, previous| {
                transferred.set(Some((current.to_string(), previous.to_string())));
                Ok(TransferFlowResult::Executed(TransferReceipt {
                    updated_rows: 3,
                    cloud_residual_rows: 0,
                    verified_sessions: 3,
                    missing_body_files: 0,
                }))
            },
            observe: &|| {
                if running.get() {
                    ClientProcessState::Running
                } else {
                    ClientProcessState::NotRunning
                }
            },
            close: &|| {
                close_calls.set(close_calls.get() + 1);
                running.set(false);
                true
            },
            start: Some(&|| true),
            retire_logout_marker: None,
            post_verify: Some(&|| Some("active".to_string())),
        };
        let outcome = switch_with_auto_transfer("uid-b", &deps).unwrap();
        assert!(outcome.switched);
        assert_eq!(outcome.previous_uid.as_deref(), Some("uid-a"));
        // 过户方向：current=target, previous=切号前（显式，非 fallback）。
        assert_eq!(
            transferred.take(),
            Some(("uid-b".to_string(), "uid-a".to_string()))
        );
        // 过户前置关闭被调用（实验后客户端仍在运行 → 过户前再关）。
        assert_eq!(close_calls.get(), 1);
        match outcome.transfer {
            Some(TransferFlowResult::Executed(receipt)) => assert_eq!(receipt.updated_rows, 3),
            other => panic!("期望 Executed，实际 {other:?}"),
        }
        assert!(outcome.restarted);
        assert_eq!(outcome.post_status.as_deref(), Some("active"));
        assert!(outcome.transfer_error.is_none());
    }

    /// 过户失败不回滚切号：transfer Err → switched=true + transfer_error
    /// 如实报因（会话归属可后补，切号优先成功）；冷启动照常执行。
    #[test]
    fn transfer_failure_does_not_rollback_switch() {
        let deps = SwitchFlowDeps {
            read_current_uid: &|| Ok("uid-a".to_string()),
            rollback: None,
            run_experiment: &|| {
                Ok(ExperimentReceipt {
                    mode: crate::workbuddy_switch_experiment::WriteMode::ToolEnvelope,
                    backup_path: std::path::PathBuf::from("bak"),
                    wrote_info: true,
                    cold_started: false,
                    post_status: None,
                    post_uid: Some("uid-b".to_string()),
                })
            },
            verify_switch: &|| Ok("uid-b".to_string()),
            run_transfer: &|_, _| Err(TransferError::SqlFailed),
            observe: &|| ClientProcessState::NotRunning,
            close: &|| unreachable!("NotRunning 不需要关闭"),
            start: Some(&|| true),
            retire_logout_marker: None,
            post_verify: None,
        };
        let outcome = switch_with_auto_transfer("uid-b", &deps).unwrap();
        assert!(outcome.switched, "切号优先成功");
        assert!(outcome.transfer.is_none());
        assert_eq!(
            outcome.transfer_error.as_deref(),
            Some("wb_transfer_sql_failed"),
            "过户失败如实报因"
        );
        assert!(outcome.restarted, "过户失败不阻塞冷启动");
    }

    /// 过户前置进程 Unknown：拒绝写副作用（P14-2 边界），但切号仍成功
    /// （不回滚）；错误转 transfer_error。
    #[test]
    fn transfer_process_unknown_degrades_to_transfer_error() {
        let deps = SwitchFlowDeps {
            read_current_uid: &|| Ok("uid-a".to_string()),
            rollback: None,
            run_experiment: &|| {
                Ok(ExperimentReceipt {
                    mode: crate::workbuddy_switch_experiment::WriteMode::ToolEnvelope,
                    backup_path: std::path::PathBuf::from("bak"),
                    wrote_info: true,
                    cold_started: false,
                    post_status: None,
                    post_uid: Some("uid-b".to_string()),
                })
            },
            verify_switch: &|| Ok("uid-b".to_string()),
            run_transfer: &|_, _| unreachable!("Unknown 不进过户"),
            observe: &|| ClientProcessState::Unknown,
            close: &|| unreachable!(),
            start: Some(&|| false),
            retire_logout_marker: None,
            post_verify: None,
        };
        let outcome = switch_with_auto_transfer("uid-b", &deps).unwrap();
        assert!(outcome.switched);
        assert!(outcome.transfer.is_none());
        assert_eq!(
            outcome.transfer_error.as_deref(),
            Some("wb_transfer_process_state_unknown")
        );
        assert!(!outcome.restarted, "start 失败如实报告");
    }

    /// 待过户为零：Nothing 分支（无 transfer_error，不写库）。
    #[test]
    fn zero_pending_rows_reports_nothing() {
        let deps = SwitchFlowDeps {
            read_current_uid: &|| Ok("uid-a".to_string()),
            rollback: None,
            run_experiment: &|| {
                Ok(ExperimentReceipt {
                    mode: crate::workbuddy_switch_experiment::WriteMode::ToolEnvelope,
                    backup_path: std::path::PathBuf::from("bak"),
                    wrote_info: true,
                    cold_started: false,
                    post_status: None,
                    post_uid: Some("uid-b".to_string()),
                })
            },
            verify_switch: &|| Ok("uid-b".to_string()),
            run_transfer: &|_, _| {
                Ok(TransferFlowResult::Nothing { current_sessions: 2 })
            },
            observe: &|| ClientProcessState::NotRunning,
            close: &|| unreachable!(),
            start: None,
            retire_logout_marker: None,
            post_verify: None,
        };
        let outcome = switch_with_auto_transfer("uid-b", &deps).unwrap();
        assert!(outcome.switched);
        assert_eq!(
            outcome.transfer,
            Some(TransferFlowResult::Nothing { current_sessions: 2 })
        );
        assert!(outcome.transfer_error.is_none());
        assert!(!outcome.restarted, "start 缺省 = 跳过，回执如实");
    }

    /// 任务 1（P2-345）：切号成功后清除 `.logged-out` 标记——
    /// 真实临时目录 + 真实删除动作（标记存在 → 切号成功 → 标记消失）。
    #[test]
    fn successful_switch_retires_logout_marker() {
        use crate::workbuddy_credential::{logout_marker_file_in, retire_logout_marker_at};
        let temp = tempfile::tempdir().unwrap();
        let marker = temp.path().join("workbuddy-desktop.info.logged-out");
        std::fs::write(&marker, "2026-10-27T00:00:00.000Z").unwrap();
        assert!(marker.exists(), "前置：标记存在");
        let retire = || retire_logout_marker_at(&marker);
        let deps = SwitchFlowDeps {
            read_current_uid: &|| Ok("uid-a".to_string()),
            rollback: None,
            run_experiment: &|| {
                Ok(ExperimentReceipt {
                    mode: crate::workbuddy_switch_experiment::WriteMode::ToolEnvelope,
                    backup_path: std::path::PathBuf::from("bak"),
                    wrote_info: true,
                    cold_started: false,
                    post_status: None,
                    post_uid: Some("uid-b".to_string()),
                })
            },
            verify_switch: &|| Ok("uid-b".to_string()),
            retire_logout_marker: Some(&retire),
            run_transfer: &|_, _| Ok(TransferFlowResult::Nothing { current_sessions: 0 }),
            observe: &|| ClientProcessState::NotRunning,
            close: &|| unreachable!(),
            start: None,
            post_verify: None,
        };
        let outcome = switch_with_auto_transfer("uid-b", &deps).unwrap();
        assert!(outcome.switched);
        assert!(!marker.exists(), "切号成功 → 标记必须消失（否则客户端误判已登出）");
        // 幂等：再次退休（标记已不存在）不报错。
        assert!(!logout_marker_file_in(&temp.path().join("workbuddy-desktop.info")).exists());
        assert!(!retire());
    }

    /// 任务 1 反向：切号失败（验证不符）→ 标记保留（失败现场不得抹掉登出事实）。
    #[test]
    fn failed_switch_keeps_logout_marker() {
        use crate::workbuddy_credential::retire_logout_marker_at;
        let temp = tempfile::tempdir().unwrap();
        let marker = temp.path().join("workbuddy-desktop.info.logged-out");
        std::fs::write(&marker, "2026-10-27T00:00:00.000Z").unwrap();
        let retire_calls = Cell::new(0u32);
        let retire = || {
            retire_calls.set(retire_calls.get() + 1);
            retire_logout_marker_at(&marker)
        };
        let deps = SwitchFlowDeps {
            read_current_uid: &|| Ok("uid-a".to_string()),
            rollback: None,
            run_experiment: &|| {
                Ok(ExperimentReceipt {
                    mode: crate::workbuddy_switch_experiment::WriteMode::ToolEnvelope,
                    backup_path: std::path::PathBuf::from("bak"),
                    wrote_info: true,
                    cold_started: false,
                    post_status: None,
                    post_uid: Some("uid-b".to_string()),
                })
            },
            verify_switch: &|| Ok("uid-a".to_string()), // 客户端并发改回 = 切号失败
            retire_logout_marker: Some(&retire),
            run_transfer: &|_, _| unreachable!("切号失败不进过户"),
            observe: &|| unreachable!(),
            close: &|| unreachable!(),
            start: None,
            post_verify: None,
        };
        assert_eq!(
            switch_with_auto_transfer("uid-b", &deps).unwrap_err(),
            SwitchFlowError::SwitchVerifyFailed
        );
        assert_eq!(retire_calls.get(), 0, "切号未成功不得退休标记");
        assert!(marker.exists(), "切号失败 → 标记保留");
    }

    // ===== FIX-19R（DIFF-1 #19）：切号验证失败必须回滚 .info =====
    // 全部走 tempdir 真实文件：断言「失败 → 回滚 → 文件内容恢复」的真证据。

    /// 切号前原文件内容（回滚真源）。
    const ORIGINAL_INFO: &str =
        r#"{"auth":{"accessToken":"old-access"},"account":{"uid":"uid-a"},"accounts":[],"allAccounts":[]}"#;
    /// 目标凭据已落盘现场（模拟 run_experiment 改写后的 .info）。
    const SWITCHED_INFO: &str =
        r#"{"auth":{"accessToken":"new-access"},"account":{"uid":"uid-b"},"accounts":[],"allAccounts":[]}"#;

    fn info_path_in(dir: &Path) -> PathBuf {
        crate::workbuddy_credential::session_file_in(
            dir,
            crate::workbuddy_credential::DEFAULT_AUTH_ID,
        )
    }

    /// 实验闭包：把 .info 改写成「目标凭据已写入」的现场（真实写文件）。
    fn rewrite_info_to_switched(
        info: &Path,
    ) -> impl Fn() -> Result<ExperimentReceipt, ExperimentError> + '_ {
        move || {
            fs::write(info, SWITCHED_INFO).unwrap();
            println!(
                "[FIX-19R 证据] 实验写入后 .info = {}",
                fs::read_to_string(info).unwrap()
            );
            Ok(ExperimentReceipt {
                mode: crate::workbuddy_switch_experiment::WriteMode::ToolEnvelope,
                backup_path: PathBuf::from("bak"),
                wrote_info: true,
                cold_started: false,
                post_status: None,
                post_uid: Some("uid-b".to_string()),
            })
        }
    }

    /// 验证失败 → 回滚成功：.info 逐字节恢复原内容 + 错误码
    /// `workbuddy_switch_rolled_back`（前端据此才可说「登录态未被改动」）。
    #[test]
    fn verify_failure_rolls_back_info_and_reports_rolled_back() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().to_path_buf();
        let info = info_path_in(&dir);
        fs::write(&info, ORIGINAL_INFO).unwrap();
        // 写前备份（编排步骤 1.5）：先抓原字节，再进实验改写。
        let material = capture_switch_rollback_material(
            &dir,
            crate::workbuddy_credential::DEFAULT_AUTH_ID,
        );
        assert_eq!(material.original.as_deref(), Some(ORIGINAL_INFO), "写前抓原内容");
        println!("[FIX-19R 证据] 切号前 .info = {ORIGINAL_INFO}");
        let rewrite = rewrite_info_to_switched(&info);
        let deps = SwitchFlowDeps {
            read_current_uid: &|| Ok("uid-a".to_string()),
            rollback: Some(&material),
            run_experiment: &rewrite,
            // 客户端并发改回 uid-a → 验证失败（本票要处理的现场）。
            verify_switch: &|| Ok("uid-a".to_string()),
            retire_logout_marker: None,
            run_transfer: &|_, _| unreachable!("验证失败不进过户"),
            observe: &|| unreachable!(),
            close: &|| unreachable!(),
            start: None,
            post_verify: None,
        };
        assert_eq!(
            switch_with_auto_transfer("uid-b", &deps).unwrap_err(),
            SwitchFlowError::SwitchVerifyRolledBack
        );
        assert_eq!(
            SwitchFlowError::SwitchVerifyRolledBack.code(),
            "workbuddy_switch_rolled_back"
        );
        // 证据：失败现场已恢复为切号前原内容（不是目标凭据）。
        assert_eq!(
            fs::read_to_string(&info).unwrap(),
            ORIGINAL_INFO,
            "回滚后 .info 必须恢复原内容"
        );
        assert!(!fs::read_to_string(&info).unwrap().contains("new-access"));
        println!(
            "[FIX-19R 证据] 回滚后 .info = {}（.switch-bak 存在 = {}）",
            fs::read_to_string(&info).unwrap(),
            switch_backup_path(&info).exists()
        );
        // 失败现场保留 .switch-bak 作证据（滚动单份，下次切号覆盖）。
        assert!(switch_backup_path(&info).exists());
    }

    /// 回滚本身失败（目标只读）→ 错误码 `workbuddy_switch_rollback_failed`，
    /// 且 .info 仍停在目标凭据（前端必须提示人工核对客户端）。
    #[test]
    fn rollback_failure_reports_rollback_failed_and_keeps_switched_info() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().to_path_buf();
        let info = info_path_in(&dir);
        fs::write(&info, ORIGINAL_INFO).unwrap();
        let material = capture_switch_rollback_material(
            &dir,
            crate::workbuddy_credential::DEFAULT_AUTH_ID,
        );
        // 实验改写后把 .info 置为只读：回滚写回（fs::write）必然失败。
        let rewrite = || {
            fs::write(&info, SWITCHED_INFO).unwrap();
            let mut permissions = fs::metadata(&info).unwrap().permissions();
            permissions.set_readonly(true);
            fs::set_permissions(&info, permissions).unwrap();
            Ok(ExperimentReceipt {
                mode: crate::workbuddy_switch_experiment::WriteMode::ToolEnvelope,
                backup_path: PathBuf::from("bak"),
                wrote_info: true,
                cold_started: false,
                post_status: None,
                post_uid: Some("uid-b".to_string()),
            })
        };
        let deps = SwitchFlowDeps {
            read_current_uid: &|| Ok("uid-a".to_string()),
            rollback: Some(&material),
            run_experiment: &rewrite,
            verify_switch: &|| Ok("uid-a".to_string()),
            retire_logout_marker: None,
            run_transfer: &|_, _| unreachable!("验证失败不进过户"),
            observe: &|| unreachable!(),
            close: &|| unreachable!(),
            start: None,
            post_verify: None,
        };
        let error = switch_with_auto_transfer("uid-b", &deps).unwrap_err();
        // 恢复可写，保证 tempdir 清理与后续断言（只读文件删除会失败）。
        let mut permissions = fs::metadata(&info).unwrap().permissions();
        permissions.set_readonly(false);
        fs::set_permissions(&info, permissions).unwrap();
        assert_eq!(error, SwitchFlowError::SwitchVerifyRollbackFailed);
        assert_eq!(
            SwitchFlowError::SwitchVerifyRollbackFailed.code(),
            "workbuddy_switch_rollback_failed"
        );
        assert_eq!(
            fs::read_to_string(&info).unwrap(),
            SWITCHED_INFO,
            "回滚失败时 .info 仍是目标凭据——前端不得声称登录态未变"
        );
        assert!(switch_backup_path(&info).exists(), "回滚材料保留作最后恢复依据");
    }

    /// 成功路径不留 .switch-bak：备份是回滚材料，切号成功即清理。
    #[test]
    fn successful_switch_clears_switch_backup() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().to_path_buf();
        let info = info_path_in(&dir);
        fs::write(&info, ORIGINAL_INFO).unwrap();
        let material = capture_switch_rollback_material(
            &dir,
            crate::workbuddy_credential::DEFAULT_AUTH_ID,
        );
        let rewrite = rewrite_info_to_switched(&info);
        let deps = SwitchFlowDeps {
            read_current_uid: &|| Ok("uid-a".to_string()),
            rollback: Some(&material),
            run_experiment: &rewrite,
            verify_switch: &|| Ok("uid-b".to_string()),
            retire_logout_marker: None,
            run_transfer: &|_, _| Ok(TransferFlowResult::Nothing { current_sessions: 0 }),
            observe: &|| ClientProcessState::NotRunning,
            close: &|| unreachable!(),
            start: None,
            post_verify: None,
        };
        let outcome = switch_with_auto_transfer("uid-b", &deps).unwrap();
        assert!(outcome.switched);
        assert_eq!(
            fs::read_to_string(&info).unwrap(),
            SWITCHED_INFO,
            "成功路径保留新凭据"
        );
        assert!(!switch_backup_path(&info).exists(), "成功路径必须清理 .switch-bak");
    }

    /// 写前备份失败（原文件不可读）→ 拒绝继续（零写副作用优先于切号成功率），
    /// 且不谎称已回滚。
    #[test]
    fn missing_original_refuses_switch_before_experiment() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().to_path_buf();
        let material = capture_switch_rollback_material(
            &dir,
            crate::workbuddy_credential::DEFAULT_AUTH_ID,
        );
        assert!(material.original.is_none());
        let deps = SwitchFlowDeps {
            read_current_uid: &|| Ok("uid-a".to_string()),
            rollback: Some(&material),
            run_experiment: &|| unreachable!("备份失败不得进实验（避免无材料可回滚的写窗口）"),
            verify_switch: &|| unreachable!(),
            retire_logout_marker: None,
            run_transfer: &|_, _| unreachable!(),
            observe: &|| unreachable!(),
            close: &|| unreachable!(),
            start: None,
            post_verify: None,
        };
        assert_eq!(
            switch_with_auto_transfer("uid-b", &deps).unwrap_err(),
            SwitchFlowError::Experiment(ExperimentError::WriteFailed)
        );
    }
}
