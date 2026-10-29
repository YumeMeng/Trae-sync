//! 2026-10-29 诊断：TRAE 账号令牌过期与健康判定。
//!
//! 用户报：健康检测「每次提示有一个账号有问题」，但账号状态正常、按钮灰掉。
//! 审计指出：checkTraeHealth 用 entry.access_token_expires <= now 判 stale，
//! 而令牌过期本应自动续期。本探针读真实凭据包，看真实到期时间。

use std::path::PathBuf;

use traesync_infrastructure::account_registry::AccountRegistry;
use traesync_infrastructure::checkin_credential::{CheckinCredentialStore, CheckinProfileBinding};

fn main() {
    let local = std::env::var("LOCALAPPDATA").expect("LOCALAPPDATA");
    let root = PathBuf::from(&local).join("Trae Sync").join("data").join("checkin");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    println!("now = {}", now);

    let registry = AccountRegistry::new(&root);
    let records = match registry.load() {
        Ok(v) => v,
        Err(e) => { println!("registry load failed: {:?}", e); return; }
    };
    println!("accounts = {}", records.len());

    let store = CheckinCredentialStore::new(&root);
    let mut expired = 0usize;
    let mut missing = 0usize;
    let mut ok = 0usize;
    for record in records.iter() {
        let binding = CheckinProfileBinding::from(record);
        match store.load(&binding) {
            Ok(bundle) => {
                let exp = bundle.access_token_expires_at_unix_seconds;
                if exp <= now {
                    expired += 1;
                    println!("  EXPIRED {}: exp={} (now-{}s) client={}", record.profile_id, exp, now - exp, bundle.client_id);
                } else {
                    ok += 1;
                }
            }
            Err(e) => {
                missing += 1;
                println!("  LOAD-FAIL {}: {:?}", record.profile_id, e);
            }
        }
    }
    println!("\n=== RESULT ===");
    println!("ok={} expired={} load_failed={}", ok, expired, missing);
    if expired > 0 {
        println!("→ 前端 checkTraeHealth 会把 expired 判成 stale → deriveLoginSlotState → expired → credential_refresh_failed → 打红「需重登」");
        println!("→ 但令牌过期本应自动续期（签到链路会续期），健康检测不该因此报「凭据失效」");
    }
}
