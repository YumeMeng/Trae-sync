//! 2026-10-29 诊断：TRAE 账号健康判定的真实数据来源。
//!
//! 用户报：健康检测「每次提示有一个账号有问题」，但账号状态正常、按钮灰掉。
//! 本探针直接调用生产函数，看 readTraeInstanceStates 与 refreshCheckinCredits
//! 对真实账号分别返回什么。

use std::path::PathBuf;

fn main() {
    let local = std::env::var("LOCALAPPDATA").expect("LOCALAPPDATA");
    let material_root = PathBuf::from(&local).join("Trae Sync").join("data").join("checkin");
    println!("material_root: {}", material_root.display());

    // 1) 读账号注册表
    let registry = traesync_infrastructure::account_registry::AccountRegistry::new(&material_root);
    let records = match registry.load() {
        Ok(value) => value,
        Err(error) => {
            println!("registry load FAILED: {:?}", error);
            return;
        }
    };
    println!("accounts: {}", records.len());

    // 2) 读凭据缓存（credits-cache.json 的 refresh_error_code 来源）
    let store = traesync_infrastructure::checkin_credential::CheckinCredentialStore::new(&material_root);
    println!("has_pending_renewal: {:?}", store.has_pending_renewal());

    // 3) 逐账号看凭据文件是否存在（credential_missing 的来源）
    for record in records.iter().take(20) {
        let profile_id = &record.profile_id;
        let lock = store.lock_profile(profile_id);
        let lock_ok = lock.is_ok();
        println!(
            "  {}: lock={} archived={} auto_checkin={}",
            profile_id, lock_ok, record.archived, record.auto_checkin_enabled
        );
        drop(lock);
    }

    // 4) 真实调用实例状态（HTTP 探测，最耗时的部分）
    println!("\n=== get_trae_instance_states（真实 HTTP 探测）===");
    let ids: Vec<String> = records.iter().take(5).map(|r| r.profile_id.clone()).collect();
    let storage_root = PathBuf::from(&local).join("Trae Sync").join("data");
    let sw = std::time::Instant::now();
    let states = traesync_infrastructure::instance_tools::get_trae_instance_states_inner(
        &material_root, &storage_root, &ids,
    );
    println!("elapsed: {:?}", sw.elapsed());
    match states {
        Ok(rows) => {
            for row in rows {
                println!("  {} → login_state={:?} archive={}", row.profile_id, row.login_state, row.archive_available);
            }
        }
        Err(error) => println!("  FAILED: {}", error),
    }
}
