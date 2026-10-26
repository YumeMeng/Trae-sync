//! P0-3：WorkBuddy refresh 单飞守卫 + 失效链熔断（refresh 层公共护栏）。
//!
//! 背景（调研 P0-3）：WorkBuddy 的 refreshToken 是**一次性轮换**的——刷新成功
//! 即作废传入的旧 token。签到、额度查询、捕获、切号可能同时触发刷新，两次并发
//! 刷新必然一次成功、一次 invalid_grant（后到者还在用已作废的旧 token），把凭据
//! 链打废 → 账号掉线、需重新登录。本模块提供两道护栏（语义参考 CreditDaddy
//! `src/refreshGuard.js`，MIT；按本地风格重写，无代码复制）：
//!
//! 1) **单飞合并**（[`single_flight`]）：同一账号（account_id）并发刷新只执行
//!    一次真刷新，后到者等待并共享同一份结果（成功/失败都一致）；
//! 2) **失效链熔断**（[`is_circuit_open`]/[`mark_circuit_open`]）：refresh 被
//!    服务端拒绝（HTTP 401/403、invalid_grant、信封 code=12153 等——本地口径统一
//!    归为 [`WorkBuddyPoolError::RefreshRejected`]）后，记录该账号的**失效指纹**
//!    （当时被拒的 refreshToken）。此后自动刷新直接短路（零 HTTP），不再反复打
//!    已废 token；直到凭据换新（重新登录/重新捕获）或显式清除。
//!
//! 指纹自动放行：记录的失效指纹 ≠ 当前 refreshToken 时视为链已换新（重新登录、
//! 导入或刷新成功都会换 token），无需显式清除即放行——与参考实现同语义。
//!
//! 线程模型：全部状态为进程内 `static`（组合根为同步阻塞调用，刷新发生在
//! `run_blocking` 的工作线程上，并发来自不同线程）；锁只保护短临界区，真刷新
//! 与容器写回都在锁外执行。

use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, OnceLock};

use crate::workbuddy_checkin::{WorkBuddyPoolError, WorkBuddyRenewalOutcome};

/// 单次飞行的共享结果槽（后到者在 [`Flight::ready`] 上等待同一结果）。
struct Flight {
    result: Mutex<Option<Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError>>>,
    ready: Condvar,
}

impl Flight {
    fn new() -> Self {
        Self {
            result: Mutex::new(None),
            ready: Condvar::new(),
        }
    }
}

/// 锁中毒兜底：守卫状态不含凭据正文（只有账号标识与 refreshToken 指纹），
/// 中毒后继续使用比 panic 更安全（不能因为一次刷新失败把后续刷新全堵死）。
fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn flights() -> &'static Mutex<HashMap<String, Arc<Flight>>> {
    static FLIGHTS: OnceLock<Mutex<HashMap<String, Arc<Flight>>>> = OnceLock::new();
    FLIGHTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn dead_fingerprints() -> &'static Mutex<HashMap<String, String>> {
    static DEAD: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    DEAD.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 飞行槽释放守卫：无论领导者正常返回还是 panic，都保证（a）等待者被唤醒，
/// （b）槽位从表中移除——否则后到者会永久等待。
struct FlightRelease<'a> {
    account_key: &'a str,
    flight: Arc<Flight>,
}

impl Drop for FlightRelease<'_> {
    fn drop(&mut self) {
        {
            let mut slot = lock(&self.flight.result);
            if slot.is_none() {
                // 领导者未写结果（panic/提前退出）：给等待者一个稳定错误。
                *slot = Some(Err(WorkBuddyPoolError::RequestFailed));
                self.flight.ready.notify_all();
            }
        }
        lock(flights()).remove(self.account_key);
    }
}

/// **单飞合并**：同一账号的并发刷新只执行一次 [`execute`]，后到者等待并
/// 共享同一结果（成功与失败都共享——与参考实现 in-flight 合并一致）。
///
/// 约定：[`execute`] 内部完成「真刷新 + 新对原子写回 + 熔断标记」；只有
/// 领导者执行它，等待者拿到的是同一份 [`WorkBuddyRenewalOutcome`] 克隆。
pub fn single_flight(
    account_key: &str,
    execute: &mut dyn FnMut() -> Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError>,
) -> Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError> {
    let (flight, is_leader) = {
        let mut map = lock(flights());
        match map.get(account_key) {
            Some(existing) => (Arc::clone(existing), false),
            None => {
                let flight = Arc::new(Flight::new());
                map.insert(account_key.to_string(), Arc::clone(&flight));
                (flight, true)
            }
        }
    };
    if !is_leader {
        // 后到者：等待领导者的同一结果（不做任何 HTTP）。
        let mut slot = lock(&flight.result);
        while slot.is_none() {
            slot = flight
                .ready
                .wait(slot)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        return slot
            .clone()
            .expect("飞行结果已就绪：等待循环保证 Some");
    }
    // 领导者：真刷新在锁外执行；FlightRelease 保证槽位释放与等待者唤醒。
    let release = FlightRelease {
        account_key,
        flight: Arc::clone(&flight),
    };
    let outcome = execute();
    {
        let mut slot = lock(&flight.result);
        *slot = Some(outcome.clone());
        flight.ready.notify_all();
    }
    drop(release);
    outcome
}

/// 该账号当前持有的 refreshToken 是否处于熔断中（指纹一致 = 仍是那条废链）。
/// 空 refreshToken 不参与判定（凭据不完整由上层报错）。
pub fn is_circuit_open(account_key: &str, refresh_token: &str) -> bool {
    if account_key.is_empty() || refresh_token.is_empty() {
        return false;
    }
    lock(dead_fingerprints())
        .get(account_key)
        .map(|dead| dead == refresh_token)
        .unwrap_or(false)
}

/// 记录失效指纹（refresh 被服务端拒绝时调用）：该账号的这条 refreshToken 已作废。
pub fn mark_circuit_open(account_key: &str, refresh_token: &str) {
    if account_key.is_empty() || refresh_token.is_empty() {
        return;
    }
    lock(dead_fingerprints()).insert(account_key.to_string(), refresh_token.to_string());
}

/// 清除该账号的熔断（重新登录/重新捕获成功后调用：凭据链已换新）。
pub fn clear_circuit(account_key: &str) {
    if account_key.is_empty() {
        return;
    }
    lock(dead_fingerprints()).remove(account_key);
}

/// 读取熔断状态（诊断/单测口径）：Some(失效指纹) = 熔断中，None = 放行。
/// 指纹为 refreshToken 原文——只供内部判定与单测断言，禁止进 UI/日志。
pub fn circuit_state(account_key: &str) -> Option<String> {
    lock(dead_fingerprints()).get(account_key).cloned()
}

/// 清空全部进程内守卫状态（单测隔离用；生产不调用）。
#[cfg(test)]
pub fn reset_for_tests() {
    lock(flights()).clear();
    lock(dead_fingerprints()).clear();
}

/// 守卫状态是进程级 static：跨模块的护栏测试必须串行执行（cargo 默认多线程
/// 并行跑测试，共享状态的 reset 会互相踩踏）。测试首行取这把锁。
#[cfg(test)]
pub fn test_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    lock(LOCK.get_or_init(|| Mutex::new(())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Barrier;
    use std::time::Duration;

    fn renewed(access_expires: u64) -> WorkBuddyRenewalOutcome {
        WorkBuddyRenewalOutcome::Renewed {
            access_expires_at_unix_seconds: access_expires,
            refresh_expires_at_unix_seconds: access_expires + 100,
        }
    }

    /// 并发 8 路刷新同一账号：底层只执行一次，8 路拿到同一结果。
    #[test]
    fn concurrent_refresh_executes_underlying_once_and_shares_result() {
        let _serial = test_lock();
        reset_for_tests();
        let calls = AtomicUsize::new(0);
        let barrier = Barrier::new(8);
        let outcomes: Mutex<Vec<WorkBuddyRenewalOutcome>> = Mutex::new(Vec::new());
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    barrier.wait();
                    let mut execute = || {
                        calls.fetch_add(1, Ordering::SeqCst);
                        // 真刷新耗时窗口：保证其余 7 路确实落在同一次飞行内。
                        std::thread::sleep(Duration::from_millis(60));
                        Ok(renewed(1_900_000_000))
                    };
                    let outcome = single_flight("p03-concurrent-account", &mut execute)
                        .expect("单飞结果成功");
                    lock(&outcomes).push(outcome);
                });
            }
        });
        assert_eq!(calls.load(Ordering::SeqCst), 1, "底层只执行一次（并发计数证据）");
        let outcomes = lock(&outcomes);
        assert_eq!(outcomes.len(), 8);
        assert!(
            outcomes.iter().all(|outcome| *outcome == renewed(1_900_000_000)),
            "8 路共享同一结果"
        );
    }

    /// 失败也共享：领导者失败，后到者拿到同一错误（不再各自打一次 HTTP）。
    #[test]
    fn concurrent_refresh_shares_failure() {
        let _serial = test_lock();
        reset_for_tests();
        let calls = AtomicUsize::new(0);
        let barrier = Barrier::new(4);
        let errors: Mutex<Vec<WorkBuddyPoolError>> = Mutex::new(Vec::new());
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    barrier.wait();
                    let mut execute = || {
                        calls.fetch_add(1, Ordering::SeqCst);
                        std::thread::sleep(Duration::from_millis(40));
                        Err(WorkBuddyPoolError::RefreshRejected)
                    };
                    let error = single_flight("p03-concurrent-failure", &mut execute)
                        .expect_err("共享失败");
                    lock(&errors).push(error);
                });
            }
        });
        assert_eq!(calls.load(Ordering::SeqCst), 1, "失败也只执行一次");
        assert_eq!(lock(&errors).len(), 4, "4 路都拿到错误");
        assert!(lock(&errors)
            .iter()
            .all(|error| *error == WorkBuddyPoolError::RefreshRejected));
    }

    /// 熔断判定：指纹一致 = 熔断；换新 token（重新登录/刷新成功）= 自动放行。
    #[test]
    fn circuit_matches_exact_fingerprint_only() {
        let _serial = test_lock();
        reset_for_tests();
        mark_circuit_open("p03-acct-fp", "dead-refresh");
        assert!(is_circuit_open("p03-acct-fp", "dead-refresh"), "同一条废链：熔断");
        assert!(
            !is_circuit_open("p03-acct-fp", "fresh-refresh"),
            "凭据已换新：自动放行"
        );
        assert!(!is_circuit_open("p03-other-acct", "dead-refresh"), "按账号隔离");
        assert_eq!(circuit_state("p03-acct-fp").as_deref(), Some("dead-refresh"));
        clear_circuit("p03-acct-fp");
        assert_eq!(circuit_state("p03-acct-fp"), None, "显式清除后状态归零");
    }

    /// 空标识不参与判定/不写状态（防御性：凭据不完整时不得误熔断）。
    #[test]
    fn empty_keys_are_never_marked() {
        let _serial = test_lock();
        reset_for_tests();
        mark_circuit_open("", "dead");
        mark_circuit_open("p03-acct-empty", "");
        assert!(!is_circuit_open("", "dead"));
        assert!(!is_circuit_open("p03-acct-empty", ""));
        assert_eq!(circuit_state("p03-acct-empty"), None);
    }
}
