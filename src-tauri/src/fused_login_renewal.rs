//! 融合版登录代次容器（`.fused`）自动续期。
//!
//! 背景（2026-11-27 故障复盘）：ADR-0035 决策 7 原定「登录代次续期由融合版
//! 客户端自动完成，工具不抢跑」——但客户端只续期**它当前登录的那一个账号**，
//! 其余账号的容器永久冻结在铸造时刻。实测 16 个容器的 access token 全部于
//! 2026-10-27 集体过期，导致切号第 3 步在线复核 401/20101 失败、报
//! `switch_donor_login_missing`，而签到通道（`.checkin`）因自带滚动续期
//! 始终正常——用户看到「签到能用、切号失败」的矛盾现象。
//!
//! 本模块补齐容器的续期能力，纪律如下：
//!
//! - **复用已有设备**：`GetPCAuthCode` 传容器自带的 `device_id`（机器级），
//!   **永不新建服务端设备**。实测（2026-11-27）：重铸前后设备列表逐 ID 一致，
//!   零配额消耗；即使账号已达 11/10 超限仍可成功。
//! - **双通道隔离**：只读签到通道的 access token 作为换发凭据来源，
//!   **绝不改写 `.checkin` 文件**（跨通道复制禁令，ADR-0029/0034）。
//! - **身份前置校验**：换发得到的新 token 先解 JWT 核对 `data.id` 与档案
//!   `account_id` 一致，不一致零写回（宁可不更新，不可写错）。
//! - **原子替换**：tmp + rename + 写后回读复核（与 `FusedLoginStore::save`
//!   同纪律）。
//! - **阈值触发**：access 剩余寿命低于 `RENEW_THRESHOLD_SECONDS` 才续期，
//!   避免频繁请求触发风控。

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use traesync_infrastructure::checkin_credential::{
    CheckinCredentialStore, CheckinProfileBinding,
};
use traesync_infrastructure::checkin_http::{
    exchange_token_by_auth_code, get_pc_auth_code, trae_http_client, OAuthClient,
};
use traesync_infrastructure::checkin_login::{decode_account_from_jwt, generate_pkce_pair};
use traesync_infrastructure::fused_login_credential::{FusedLoginRecord, FusedLoginStore};
use traesync_infrastructure::account_registry::AccountRegistry;
use traesync_infrastructure::storage_roots::{
    checkin_material_root_from, fused_login_root_from,
};

/// 剩余寿命低于该值时触发续期（3 天；access 寿命约 14 天）。
pub(crate) const RENEW_THRESHOLD_SECONDS: u64 = 3 * 24 * 60 * 60;

/// 两轮续期之间的扫描间隔（6 小时，与签到维护同节奏）。
pub(crate) const RENEW_TICK_SECONDS: u64 = 6 * 60 * 60;

/// 单账号续期结果（不含任何令牌材料，可直接进日志）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum FusedRenewOutcome {
    /// 已换发并写回。
    Renewed,
    /// access 仍充足，本次跳过。
    Fresh,
    /// 该账号无签到凭据（无法取换发令牌）。
    NoCheckinCredential,
    /// 无 `.fused` 容器（从未铸造）。
    NoContainer,
    /// 换发链路失败（错误码不含令牌）。
    Failed(&'static str),
}

impl FusedRenewOutcome {
    fn code(&self) -> &'static str {
        match self {
            Self::Renewed => "renewed",
            Self::Fresh => "fresh",
            Self::NoCheckinCredential => "no_checkin_credential",
            Self::NoContainer => "no_container",
            Self::Failed(code) => code,
        }
    }
}

/// 单账号续期：读签到 access token → GetPCAuthCode（复用容器 device_id）
/// → ExchangeToken → JWT 身份校验 → 原子写回容器。
///
/// `now_unix_seconds` 注入便于离线测试。
pub(crate) fn renew_one_fused_container(
    fused_root: &Path,
    checkin_root: &Path,
    record: &traesync_infrastructure::account_registry::AccountRecord,
    now_unix_seconds: u64,
) -> FusedRenewOutcome {
    let store = FusedLoginStore::new(fused_root);
    let Ok(current) = store.load(&record.profile_id, &record.account_id) else {
        return FusedRenewOutcome::NoContainer;
    };
    // 阈值判定：剩余寿命充足则跳过（不触网）。
    let expires = current.access_token_expires_at_unix_seconds;
    if expires > now_unix_seconds
        && expires - now_unix_seconds > RENEW_THRESHOLD_SECONDS
    {
        return FusedRenewOutcome::Fresh;
    }

    // 换发凭据来源：签到通道（SOLO）的 access token。只读，不改写。
    let checkin_store = CheckinCredentialStore::new(checkin_root);
    let binding = CheckinProfileBinding::from(record);
    let Ok(bundle) = checkin_store.load(&binding) else {
        return FusedRenewOutcome::NoCheckinCredential;
    };
    if bundle.account_id != record.account_id {
        return FusedRenewOutcome::Failed("checkin_binding_mismatch");
    }

    let client = trae_http_client();
    // 关键：DeviceID 传容器自带的机器级设备，服务端认作同一台，不新建。
    let Ok(pkce) = generate_pkce_pair() else {
        return FusedRenewOutcome::Failed("pkce_failed");
    };
    let Ok(auth_code) = get_pc_auth_code(
        &client,
        &bundle.access_token,
        &pkce.code_challenge,
        &current.device_id,
        OAuthClient::TraeCn,
    ) else {
        return FusedRenewOutcome::Failed("pc_auth_code_failed");
    };
    let device_info = OAuthClient::TraeCn.device_info(
        &current.device_id,
        &current.machine_id,
        &current.device_public_key,
    );
    let Ok(grant) = exchange_token_by_auth_code(
        &client,
        &auth_code,
        &pkce.code_verifier,
        &device_info,
        OAuthClient::TraeCn,
    ) else {
        return FusedRenewOutcome::Failed("exchange_failed");
    };

    // 身份前置校验：新代次必须仍是同一账号，否则零写回。
    let Ok((account_id, _)) = decode_account_from_jwt(&grant.access_token) else {
        return FusedRenewOutcome::Failed("token_decode_failed");
    };
    if account_id != record.account_id {
        return FusedRenewOutcome::Failed("identity_mismatch");
    }

    let updated = FusedLoginRecord {
        profile_id: current.profile_id.clone(),
        account_id: current.account_id.clone(),
        screen_name: current.screen_name.clone(),
        masked_mobile: current.masked_mobile.clone(),
        access_token: grant.access_token,
        refresh_token: grant.refresh_token,
        access_token_expires_at_unix_seconds: grant.access_token_expires_at_unix_seconds,
        refresh_token_expires_at_unix_seconds: grant.refresh_token_expires_at_unix_seconds,
        device_id: current.device_id.clone(),
        machine_id: current.machine_id.clone(),
        device_public_key: current.device_public_key.clone(),
        minted_at_unix_seconds: current.minted_at_unix_seconds,
        last_updated_at_unix_seconds: now_unix_seconds,
    };
    match store.save(&updated) {
        Ok(()) => FusedRenewOutcome::Renewed,
        Err(_) => FusedRenewOutcome::Failed("write_failed"),
    }
}

/// 全量扫描续期一轮；返回逐账号结果（调用方决定日志粒度）。
pub(crate) fn renew_all_fused_containers(
    storage_root: &Path,
    now_unix_seconds: u64,
) -> Vec<(String, FusedRenewOutcome)> {
    let checkin_root = checkin_material_root_from(storage_root);
    let fused_root = fused_login_root_from(storage_root);
    let Ok(records) = AccountRegistry::new(&checkin_root).load() else {
        return Vec::new();
    };
    records
        .iter()
        .map(|record| {
            (
                record.profile_id.clone(),
                renew_one_fused_container(&fused_root, &checkin_root, record, now_unix_seconds),
            )
        })
        .collect()
}

fn unix_now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

/// 后台线程：启动先跑一轮（补齐关机期间过期的容器），之后每
/// `RENEW_TICK_SECONDS` 一轮。失败不阻断，下轮重试。
///
/// 纪律：只写 `.fused`，只读 `.checkin`；不含任何设备创建动作。
pub(crate) fn spawn_fused_login_renewal_scheduler(storage_root: PathBuf) {
    std::thread::spawn(move || loop {
        let results = renew_all_fused_containers(&storage_root, unix_now_seconds());
        let renewed = results
            .iter()
            .filter(|(_, outcome)| matches!(outcome, FusedRenewOutcome::Renewed))
            .count();
        let failed: Vec<&str> = results
            .iter()
            .filter(|(_, outcome)| matches!(outcome, FusedRenewOutcome::Failed(_)))
            .map(|(profile, outcome)| {
                eprintln!(
                    "[fused-renew] profile={profile} 结果={}",
                    outcome.code()
                );
                outcome.code()
            })
            .collect();
        // 只记非敏感汇总（profile_id 与结果码，不含任何令牌）。
        if renewed > 0 || !failed.is_empty() {
            eprintln!(
                "[fused-renew] 本轮：续期 {renewed} 个，失败 {} 个",
                failed.len()
            );
        }
        std::thread::sleep(std::time::Duration::from_secs(RENEW_TICK_SECONDS));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试用最小档案（AccountRecord 无 Default 实现）。
    fn fixture_record(profile_id: &str, account_id: &str) -> traesync_infrastructure::account_registry::AccountRecord {
        traesync_infrastructure::account_registry::AccountRecord {
            profile_id: profile_id.to_string(),
            account_id: account_id.to_string(),
            screen_name: "fixture".to_string(),
            avatar_url: String::new(),
            device_id: "1604586690048075".to_string(),
            device_public_key: String::new(),
            display_name: None,
            masked_mobile: String::new(),
            created_at_unix_seconds: 0,
            last_verified_at_unix_seconds: 0,
            device_created_at_unix_seconds: 0,
            auto_checkin_enabled: true,
            archived: false,
        }
    }

    #[test]
    fn fresh_container_is_skipped_without_network() {
        let root = tempfile::tempdir().unwrap();
        let checkin = tempfile::tempdir().unwrap();
        let fused_root = root.path().join("fused-login");
        std::fs::create_dir_all(&fused_root).unwrap();
        let store = FusedLoginStore::new(&fused_root);
        let now = 1_800_000_000u64;
        store
            .save(&FusedLoginRecord {
                profile_id: "checkin-a".to_string(),
                account_id: "111".to_string(),
                screen_name: "A".to_string(),
                masked_mobile: String::new(),
                access_token: "access".to_string(),
                refresh_token: "refresh".to_string(),
                // 远超阈值：应直接 Fresh，不触网。
                access_token_expires_at_unix_seconds: now + 30 * 86_400,
                refresh_token_expires_at_unix_seconds: now + 180 * 86_400,
                device_id: "2490859781907946".to_string(),
                machine_id: "machine".to_string(),
                device_public_key: "pub".to_string(),
                minted_at_unix_seconds: now,
                last_updated_at_unix_seconds: now,
            })
            .unwrap();
        let record = fixture_record("checkin-a", "111");
        assert_eq!(
            renew_one_fused_container(&fused_root, checkin.path(), &record, now),
            FusedRenewOutcome::Fresh
        );
    }

    #[test]
    fn missing_container_reports_no_container() {
        let root = tempfile::tempdir().unwrap();
        let checkin = tempfile::tempdir().unwrap();
        let record = fixture_record("checkin-missing", "222");
        assert_eq!(
            renew_one_fused_container(root.path(), checkin.path(), &record, 1),
            FusedRenewOutcome::NoContainer
        );
    }
}
