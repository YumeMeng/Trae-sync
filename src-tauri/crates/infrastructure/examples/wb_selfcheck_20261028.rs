//! 全链路真实数据自检（2026-10-28 深度复核）。
//!
//! 用**池内真实令牌**跑真实的 Rust 解析/判定代码，输出与官方口径的逐项比对。
//! 不用 Python 模拟——直接调用 workbuddy_checkin / workbuddy_growth 的生产函数。
//!
//! 运行：CARGO_TARGET_DIR=.scratch/target-p04 cargo run -p traesync-infrastructure \
//!        --example wb_selfcheck_20261028

use std::path::PathBuf;

use traesync_infrastructure::workbuddy_checkin::{
    open_session_for_profile, query_resource_summary_balance, WorkBuddyResourceBalance,
};
use traesync_infrastructure::workbuddy_growth::{read_growth, ReqwestGrowthTransport};
use traesync_infrastructure::workbuddy_login_credential::WorkBuddyLoginStore;

fn main() {
    let login_root = std::env::var("LOCALAPPDATA")
        .map(|root| PathBuf::from(root).join("Trae Sync").join("data").join("workbuddy-login"))
        .expect("LOCALAPPDATA 未设置");
    println!("pool root: {}", login_root.display());

    let store = WorkBuddyLoginStore::new(login_root.clone());
    let listing = store.list().expect("读取池失败");
    println!("pool records: {} (skipped {})", listing.summaries.len(), listing.skipped.len());
    for skipped in &listing.skipped {
        println!("  SKIPPED: {} ({:?})", skipped.file_name, skipped.reason);
    }

    let now = traesync_infrastructure::workbuddy_credential::unix_ms_now() / 1000;
    let mut failures = 0usize;

    for summary in &listing.summaries {
        println!("\n=== {} ===", &summary.account_id[..8.min(summary.account_id.len())]);

        // 1) 打开会话（池优先 + 续期）
        let (session, renewal) = match open_session_for_profile(&login_root, &summary.profile_id, now) {
            Ok(value) => value,
            Err(error) => {
                println!("  open_session FAILED: {}", error.code());
                failures += 1;
                continue;
            }
        };
        println!("  renewal: {:?}", renewal);

        // 2) 余额（真实 HTTP + 真实解析）
        let http = session.http_client();
        match query_resource_summary_balance(&http, session.credentials()) {
            Ok(balance) => {
                println!("  balance: {:.4} / {:.4}", balance.credits_balance, balance.credits_total);
                // 断言：余额必须 > 0（真机上一定有额度）；若为 0 说明解析又坏了
                if balance.credits_balance <= 0.0 {
                    println!("  ❌ BALANCE IS ZERO — parse regression!");
                    failures += 1;
                }
                // 断言：总额必须 >= 余额
                if balance.credits_total > 0.0 && balance.credits_balance > balance.credits_total {
                    println!("  ❌ BALANCE > TOTAL — impossible");
                    failures += 1;
                }
                // 断言：余额必须有小数或整数合理（不是 NaN）
                if !balance.credits_balance.is_finite() {
                    println!("  ❌ BALANCE NOT FINITE");
                    failures += 1;
                }
            }
            Err(error) => {
                println!("  balance FAILED: {}", error.code());
                failures += 1;
            }
        }

        // 3) 签到状态（真实 HTTP）
        match session.status() {
            Ok(outcome) => println!("  checkin: {:?}", outcome),
            Err(error) => {
                println!("  checkin FAILED: {}", error.code());
                failures += 1;
            }
        }

        // 4) 成长中心（真实 HTTP + 真实解析 + 真实可领判定）
        let transport = ReqwestGrowthTransport::new(http.clone());
        match read_growth(&transport, session.credentials()) {
            Ok(growth) => {
                let claimable: u32 = growth
                    .tasks
                    .iter()
                    .filter(|task| task.is_claimable())
                    .map(|task| task.reward_credit)
                    .sum();
                println!(
                    "  growth: {} tasks, claimable_credits={} (sum of claimable={}), streak={}, energy={:?}, level={:?}",
                    growth.tasks.len(), growth.claimable_credits, claimable, growth.streak_days,
                    growth.energy, growth.level
                );
                // 断言：claimable_credits 必须等于按 is_claimable 重算的和（自洽）
                if growth.claimable_credits != claimable {
                    println!("  ❌ claimable mismatch: {} vs recomputed {}", growth.claimable_credits, claimable);
                    failures += 1;
                }
                // 断言：degraded 为空（energy/profile 都应读到）
                if !growth.degraded.is_empty() {
                    println!("  ⚠ degraded: {:?}", growth.degraded);
                }
                // 断言：streak 与签到域 streak_days 不同口径是已知事实，仅记录
                println!("  growth streak_days={} (≠ 签到域 streak)", growth.streak_days);
            }
            Err(error) => {
                println!("  growth FAILED: {}", error.code());
                failures += 1;
            }
        }
    }

    println!("\n=== RESULT: {} failures ===", failures);
    if failures > 0 {
        std::process::exit(1);
    }
}

/// 便于比对：把余额打印成官方口径（2 位小数）。
#[allow(dead_code)]
fn official(balance: &WorkBuddyResourceBalance) -> String {
    format!("{:.2}", balance.credits_balance)
}
