//! P2-1：WorkBuddy 成长中心接口（`/v2/activity/growth/*`）类型化客户端。
//!
//! 契约来源（P2-1 报告 §1 契约表，逐条标 file:line）：
//! - 参考实现 88lin/workbuddy-auto-signin `signin.py`（MIT；只读语义重写，无代码复制）；
//! - 官方成长中心前端 chunk（`growthSpace-Bwok5OCs.js` / `growthSpace-EIUE4QaA.js`，
//!   2026-10-27 下载只读核对）——补出参考实现未覆盖的 `/profile` 字段。
//!
//! 实现范围（只做契约清晰的部分）：
//! - 读：`GET /tasks`、`GET /streak`、`GET /energy`、`GET /profile`；
//! - 写：`POST /tasks/{task_code}/claim`（body `{}`）——**幂等语义有显式字段
//!   `already_claimed`（signin.py:1263-1272），且写路径一律**不重试**（同签到纪律）。
//!
//! 未实现（标「需实测」，见报告 §4）：`/tasks/accept`（重复接单语义未取证）、
//! `/lottery/*`、`/redeem`、`/makeup-cards/use`、`/buddy/travel/*`、`/buddy/open`。
//!
//! 凭据与 HTTP 客户端复用签到链（WorkBuddyCheckinCredentials /
//! WorkBuddyCheckinSession），本模块不另建会话、不落盘任何凭据。

use std::time::Duration;

use serde_json::Value;

use crate::workbuddy_checkin::{WorkBuddyCheckinCredentials, WorkBuddyCheckinSession};

/// 成长中心活动域路径前缀（与签到同域同 token；契约表 §1.1）。
pub const GROWTH_BASE_PATH: &str = "/v2/activity/growth";

/// 请求方法（传输层 seam 用，便于单测断言请求形状）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkBuddyGrowthMethod {
    Get,
    Post,
}

impl WorkBuddyGrowthMethod {
    /// HTTP 方法字面量（测试断言口径）。
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Post => "POST",
        }
    }
}

/// 成长任务接单状态（signin.py:1215 实测枚举 + 官方 chunk 同值）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkBuddyTaskAcceptStatus {
    NotAccepted,
    Accepted,
    InProgress,
    Completed,
    Claimed,
    /// 服务端新增的未知状态：保留原文，按「不可领」处理（不猜语义）。
    Other(String),
}

impl WorkBuddyTaskAcceptStatus {
    /// 解析服务端字符串（缺省/未知一律 Other，不臆断为可领）。
    pub fn parse(raw: &str) -> Self {
        match raw {
            "not_accepted" => Self::NotAccepted,
            "accepted" => Self::Accepted,
            "in_progress" => Self::InProgress,
            "completed" => Self::Completed,
            "claimed" => Self::Claimed,
            other => Self::Other(other.to_string()),
        }
    }

    /// 线格式（前端展示口径，与后端枚举同名）。
    pub fn as_str(&self) -> &str {
        match self {
            Self::NotAccepted => "not_accepted",
            Self::Accepted => "accepted",
            Self::InProgress => "in_progress",
            Self::Completed => "completed",
            Self::Claimed => "claimed",
            Self::Other(raw) => raw.as_str(),
        }
    }

    /// 可领奖：**只有 completed**（signin.py:1255-1256「只有 completed 才发奖」）。
    pub fn is_claimable(&self) -> bool {
        matches!(self, Self::Completed)
    }
}

/// 单条成长任务（GET /tasks 的 data.tasks[] 节选；字段来源见契约表 §1.2）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkBuddyGrowthTask {
    /// 任务标识（接单/领奖路径参数；必需字段）。
    pub task_code: String,
    /// 展示标题（必需字段；缺失回落到 task_code）。
    pub title: String,
    /// 任务说明（可选）。
    pub description: String,
    /// 奖励积分（活动配置值，可选，缺省 0）。
    pub reward_credit: u32,
    /// 奖励能量（可选，缺省 0）。
    pub reward_energy: u32,
    /// 接单状态（必需字段）。
    pub accept_status: WorkBuddyTaskAcceptStatus,
    /// 进度当前值（progress.current，可选，缺省 0）。
    pub progress_current: u32,
    /// 进度目标值（progress.target，可选，缺省 0 = 无进度条）。
    pub progress_target: u32,
    /// 是否锁定（locked，可选，缺省 false）。
    pub locked: bool,
    /// 服务端按钮文案（claimed_button_text）——**真实可领判定依据**。
    ///
    /// 2026-10-27 真机取证：服务端 19 个任务里 18 个 accept_status=not_accepted、
    /// 1 个 claimed，**从不出现 completed**；"是否已完成"只体现在按钮文案
    /// （"已完成" / "查看详情" / "领取更多" / 缺省）。旧实现按 completed 判定，
    /// 导致 claimable_credits 恒为 0（用户实际有 10 个任务共 1000 积分可领）。
    pub claimed_button_text: String,
}

impl WorkBuddyGrowthTask {
    /// 本任务当前可领。
    ///
    /// **2026-10-27 真机取证（两次踩坑后定案）**：
    /// - accept_status 从不出现 "completed"（19 条里 18 个 not_accepted、1 个 claimed）；
    /// - claimed_button_text 是**按钮文案**（"已完成" / "查看详情" / "领取更多" / 缺省），
    ///   有 10 个任务标着"已完成"但服务端 claim 一律回 `{"code":400,"msg":"task not completed"}`；
    /// - **只有 progress 才是完成度**：真实数据里仅已完成的 first_buddy 带
    ///   `{"current":1,"target":1}`，其余 18 条 progress 均为 null。
    ///
    /// 故判定 = 未锁 + 非 claimed + progress 达标（target>0 且 current>=target）。
    /// 拿不准的一律判不可领——宁可少报，不可把"没完成"报成"可领"再被服务端打回。
    pub fn is_claimable(&self) -> bool {
        !self.locked
            && !matches!(self.accept_status, WorkBuddyTaskAcceptStatus::Claimed)
            && self.progress_target > 0
            && self.progress_current >= self.progress_target
    }
}

/// 成长中心只读快照（tasks/streak 必需；energy/profile 允许降级）。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct WorkBuddyGrowthSnapshot {
    /// 任务列表（GET /tasks）。
    pub tasks: Vec<WorkBuddyGrowthTask>,
    /// 连签天数（GET /streak data.streak.days）。
    pub streak_days: u32,
    /// 下一档位标识（如 "14d"；空串 = 已达最高档）。
    pub next_tier: String,
    /// 补登卡余额（data.makeup_cards 兼容对象与数字两种形态）。
    pub makeup_cards: u32,
    /// 能量余额（GET /energy；失败为 None）。
    pub energy: Option<u32>,
    /// 成长等级（GET /profile data.level；失败为 None）。
    pub level: Option<u32>,
    /// 等级名（GET /profile data.level_name）。
    pub level_name: Option<String>,
    /// 可领积分合计 = Σ 未锁且 completed 任务的 reward_credit（本地推导）。
    pub claimable_credits: u32,
    /// 降级读取失败（energy/profile 的稳定错误码后缀；tasks/streak 失败整体 Err）。
    pub degraded: Vec<String>,
}

/// 领奖结果（幂等语义：重复领取 → AlreadyClaimed，不多发）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkBuddyGrowthClaimOutcome {
    /// 本次真实发放（credit/energy 取服务端实发值，缺失为 0）。
    Claimed { credit: u32, energy: u32 },
    /// 已领过（data.already_claimed=true；幂等空操作，不计积分）。
    AlreadyClaimed,
    /// 业务拒绝（HTTP 200 但 code≠0：如活动结束/任务未完成）。
    Rejected { code: i64, msg: String },
}

/// 成长中心错误（组合根映射稳定错误码）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkBuddyGrowthError {
    /// 凭据上下文不完整（domain/uid 为空——防硬编码域名兜底错误）。
    CredentialsIncomplete,
    /// 请求构造/发送失败（网络/5xx/超时）。
    RequestFailed,
    /// 认证失效（HTTP 401/403——token 过期或被吊销）。
    AuthMismatch,
    /// 响应形态不符（非 JSON / 缺 data / 必需字段缺失）。
    ParseFailed,
}

impl WorkBuddyGrowthError {
    /// 稳定错误码（前端 safeUiError 映射人话）。
    pub fn code(&self) -> &'static str {
        match self {
            Self::CredentialsIncomplete => "workbuddy_growth_credentials_incomplete",
            Self::RequestFailed => "workbuddy_growth_request_failed",
            Self::AuthMismatch => "workbuddy_growth_auth_mismatch",
            Self::ParseFailed => "workbuddy_growth_parse_failed",
        }
    }
}

/// 传输层 seam：生产用 reqwest，单测用录制式假传输（断言请求形状）。
pub trait WorkBuddyGrowthTransport: Send + Sync {
    /// 发送一次请求；返回 (HTTP 状态, 响应正文)。
    fn send(
        &self,
        credentials: &WorkBuddyCheckinCredentials,
        method: WorkBuddyGrowthMethod,
        path: &str,
        body: &str,
    ) -> Result<(u16, String), WorkBuddyGrowthError>;
}

/// 生产传输层（reqwest blocking；头与签到链同族：Authorization/X-User-Id/
/// Content-Type，契约表 §1.1）。**无 X-Device-Token**（工具侧无法复刻，
/// 与签到链一致：服务端存在降级容忍路径）。
pub struct ReqwestGrowthTransport {
    http: reqwest::blocking::Client,
}

impl ReqwestGrowthTransport {
    /// 用现成客户端装配（复用签到会话的客户端，不另建一套）。
    pub fn new(http: reqwest::blocking::Client) -> Self {
        Self { http }
    }
}

impl WorkBuddyGrowthTransport for ReqwestGrowthTransport {
    fn send(
        &self,
        credentials: &WorkBuddyCheckinCredentials,
        method: WorkBuddyGrowthMethod,
        path: &str,
        body: &str,
    ) -> Result<(u16, String), WorkBuddyGrowthError> {
        if credentials.domain.trim().is_empty() || credentials.uid.trim().is_empty() {
            return Err(WorkBuddyGrowthError::CredentialsIncomplete);
        }
        let url = format!("https://{}{path}", credentials.domain.trim());
        let request = match method {
            WorkBuddyGrowthMethod::Get => self.http.get(&url),
            WorkBuddyGrowthMethod::Post => self.http.post(&url).body(body.to_string()),
        };
        let response = request
            .header("Authorization", format!("Bearer {}", credentials.access_token))
            .header("X-User-Id", credentials.uid.trim())
            .header("Content-Type", "application/json")
            .timeout(Duration::from_secs(30))
            .send()
            .map_err(|_| WorkBuddyGrowthError::RequestFailed)?;
        let status = response.status().as_u16();
        let text = response
            .text()
            .map_err(|_| WorkBuddyGrowthError::RequestFailed)?;
        Ok((status, text))
    }
}

/// 响应信封判定（HTTP 层 + `{code,msg,data}`；成功返回 data）。
/// 401/403 → AuthMismatch；非 2xx → RequestFailed；code≠0 → 调用方按业务拒绝处理。
fn envelope_data(
    http_status: u16,
    body: &str,
) -> Result<Result<Value, (i64, String)>, WorkBuddyGrowthError> {
    if http_status == 401 || http_status == 403 {
        return Err(WorkBuddyGrowthError::AuthMismatch);
    }
    if !(200..300).contains(&http_status) {
        return Err(WorkBuddyGrowthError::RequestFailed);
    }
    let envelope: Value =
        serde_json::from_str(body).map_err(|_| WorkBuddyGrowthError::ParseFailed)?;
    let code = envelope.get("code").and_then(|value| value.as_i64()).unwrap_or(-1);
    if code != 0 {
        let msg = envelope
            .get("msg")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .to_string();
        return Ok(Err((code, msg)));
    }
    Ok(Ok(envelope.get("data").cloned().unwrap_or(Value::Null)))
}

/// 非负整数取值的宽松口径（兼容 "12" 数字串；非法一律缺省）。
fn number(value: Option<&Value>) -> Option<u32> {
    match value {
        Some(Value::Number(raw)) => raw.as_u64().map(|value| value as u32),
        Some(Value::String(raw)) => raw.trim().parse::<u32>().ok(),
        _ => None,
    }
}

/// 字段取值（兼容 data/result 信封包裹，同 signin.py:825 dig 语义）。
fn dig<'a>(data: &'a Value, key: &str) -> Option<&'a Value> {
    if let Some(found) = data.get(key) {
        if !found.is_null() {
            return Some(found);
        }
    }
    for wrapper in ["data", "result", "resp", "response"] {
        if let Some(inner) = data.get(wrapper) {
            if let Some(found) = dig(inner, key) {
                return Some(found);
            }
        }
    }
    None
}

fn dig_u32(data: &Value, key: &str) -> Option<u32> {
    number(dig(data, key))
}

/// 凭据上下文完整性前置校验（domain/uid 为空即拒绝，防硬编码域名兜底错误）。
/// 放在编排入口而不只在生产传输层：任何传输实现（含测试替身）都受同一纪律约束。
fn ensure_credentials(credentials: &WorkBuddyCheckinCredentials) -> Result<(), WorkBuddyGrowthError> {
    if credentials.domain.trim().is_empty() || credentials.uid.trim().is_empty() {
        return Err(WorkBuddyGrowthError::CredentialsIncomplete);
    }
    Ok(())
}

/// GET 请求 → data（业务拒绝归 RequestFailed：读接口不区分拒绝原因）。
fn read_data(
    transport: &dyn WorkBuddyGrowthTransport,
    credentials: &WorkBuddyCheckinCredentials,
    path: &str,
) -> Result<Value, WorkBuddyGrowthError> {
    let (status, body) = transport.send(credentials, WorkBuddyGrowthMethod::Get, path, "")?;
    match envelope_data(status, &body)? {
        Ok(data) => Ok(data),
        Err(_) => Err(WorkBuddyGrowthError::ParseFailed),
    }
}

/// 解析 GET /tasks 的 data.tasks[]（必需字段缺失的任务整条跳过，不猜）。
fn parse_tasks(data: &Value) -> Result<Vec<WorkBuddyGrowthTask>, WorkBuddyGrowthError> {
    let tasks = dig(data, "tasks").and_then(|value| value.as_array());
    let Some(tasks) = tasks else {
        return Err(WorkBuddyGrowthError::ParseFailed);
    };
    Ok(tasks
        .iter()
        .filter_map(|task| {
            let task_code = task.get("task_code").and_then(|value| value.as_str())?;
            if task_code.trim().is_empty() {
                return None;
            }
            let title = task
                .get("title")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .unwrap_or(task_code)
                .to_string();
            let description = task
                .get("task_desc")
                .or_else(|| task.get("description"))
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            let accept_status = WorkBuddyTaskAcceptStatus::parse(
                task.get("accept_status")
                    .and_then(|value| value.as_str())
                    .unwrap_or(""),
            );
            let progress = task.get("progress").cloned().unwrap_or(Value::Null);
            Some(WorkBuddyGrowthTask {
                task_code: task_code.to_string(),
                title,
                description,
                reward_credit: dig_u32(task, "reward_credit").unwrap_or(0),
                reward_energy: dig_u32(task, "reward_energy").unwrap_or(0),
                accept_status,
                progress_current: dig_u32(&progress, "current").unwrap_or(0),
                progress_target: dig_u32(&progress, "target").unwrap_or(0),
                locked: task
                    .get("locked")
                    .and_then(|value| value.as_bool())
                    .unwrap_or(false),
                claimed_button_text: task
                    .get("claimed_button_text")
                    .and_then(|value| value.as_str())
                    .unwrap_or("")
                    .to_string(),
            })
        })
        .collect())
}

/// 解析 GET /streak：streak.days / streak.next_tier / makeup_cards（对象或数字）。
/// 2026-10-27 真机取证：服务端 19 个任务里 18 个 accept_status=not_accepted、
/// 1 个 claimed，**从不出现 completed**；"已完成"只体现在 claimed_button_text。
/// 旧实现按 completed 判定 → claimable_credits 恒 0（用户实际有 1000 分可领）。
#[cfg(test)]
mod claimable_real_payload_tests {
    use super::*;

    fn task(code: &str, accept: &str, button: &str, reward: u32, locked: bool, cur: u32, tgt: u32) -> WorkBuddyGrowthTask {
        WorkBuddyGrowthTask {
            task_code: code.to_string(),
            title: code.to_string(),
            description: String::new(),
            reward_credit: reward,
            reward_energy: 0,
            accept_status: WorkBuddyTaskAcceptStatus::parse(accept),
            progress_current: cur,
            progress_target: tgt,
            locked,
            claimed_button_text: button.to_string(),
        }
    }

    /// 真实形状：progress 达标才算完成（accept_status 恒为 not_accepted）。
    #[test]
    fn progress_reached_is_claimable() {
        let t = task("first_buddy", "not_accepted", "已完成", 300, false, 1, 1);
        assert!(t.is_claimable(), "progress 1/1 必须算可领");
    }

    /// 按钮写「已完成」但 progress 为 null（0/0）→ **不可领**。
    /// 这是真机踩到的坑：服务端对这类任务一律回 task not completed。
    #[test]
    fn done_button_without_progress_is_not_claimable() {
        let t = task("playbook_prompt", "not_accepted", "已完成", 100, false, 0, 0);
        assert!(!t.is_claimable(), "没有 progress 就不能算完成（服务端会回 400）");
    }

    /// progress 未达标不可领。
    #[test]
    fn partial_progress_is_not_claimable() {
        let t = task("x", "not_accepted", "查看详情", 100, false, 2, 5);
        assert!(!t.is_claimable());
    }

    /// 已领过不可再领。
    #[test]
    fn claimed_task_is_not_claimable() {
        let t = task("first_buddy", "claimed", "已完成", 300, false, 1, 1);
        assert!(!t.is_claimable(), "claimed 不得重复计入");
    }

    /// 锁定任务即使 progress 达标也不可领。
    #[test]
    fn locked_task_is_not_claimable() {
        let t = task("x", "not_accepted", "已完成", 100, true, 1, 1);
        assert!(!t.is_claimable());
    }

    /// 真实 19 条数据形状：只有 first_buddy 达标且已 claimed → 可领合计 0。
    #[test]
    fn real_payload_has_zero_claimable() {
        let tasks = vec![
            task("playbook_prompt", "not_accepted", "已完成", 100, false, 0, 0),
            task("RichMeow_Chat", "not_accepted", "已完成", 100, false, 0, 0),
            task("Expert_lighthouse", "not_accepted", "查看详情", 100, false, 0, 0),
            task("first_buddy", "claimed", "已完成", 300, false, 1, 1),
        ];
        let sum: u32 = tasks.iter().filter(|t| t.is_claimable()).map(|t| t.reward_credit).sum();
        assert_eq!(sum, 0, "真实数据里唯一达标的已被领取，可领必须为 0");
    }
}

fn parse_streak(data: &Value) -> (u32, String, u32) {
    let streak = dig(data, "streak").cloned().unwrap_or(Value::Null);
    let days = dig_u32(&streak, "days").unwrap_or(0);
    let next_tier = dig(&streak, "next_tier")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .to_string();
    let cards_raw = dig(data, "makeup_cards");
    let cards = cards_raw
        .and_then(|value| dig_u32(value, "balance"))
        .or_else(|| cards_raw.and_then(|value| number(Some(value))))
        .unwrap_or(0);
    (days, next_tier, cards)
}

/// 读取成长中心快照：tasks 与 streak 必需（失败即整体 Err，避免把未知状态
/// 当「没有可领」），energy/profile 降级（失败只落 degraded 稳定码）。
pub fn read_growth(
    transport: &dyn WorkBuddyGrowthTransport,
    credentials: &WorkBuddyCheckinCredentials,
) -> Result<WorkBuddyGrowthSnapshot, WorkBuddyGrowthError> {
    ensure_credentials(credentials)?;
    let tasks_data = read_data(
        transport,
        credentials,
        &format!("{GROWTH_BASE_PATH}/tasks"),
    )?;
    let tasks = parse_tasks(&tasks_data)?;
    let streak_data = read_data(
        transport,
        credentials,
        &format!("{GROWTH_BASE_PATH}/streak"),
    )?;
    let (streak_days, next_tier, makeup_cards) = parse_streak(&streak_data);

    let mut snapshot = WorkBuddyGrowthSnapshot {
        tasks,
        streak_days,
        next_tier,
        makeup_cards,
        ..Default::default()
    };
    snapshot.claimable_credits = snapshot
        .tasks
        .iter()
        .filter(|task| task.is_claimable())
        .map(|task| task.reward_credit)
        .sum();

    match read_data(transport, credentials, &format!("{GROWTH_BASE_PATH}/energy")) {
        Ok(data) => snapshot.energy = dig_u32(&data, "balance"),
        Err(error) => snapshot.degraded.push(error.code().to_string()),
    }
    match read_data(transport, credentials, &format!("{GROWTH_BASE_PATH}/profile")) {
        Ok(data) => {
            snapshot.level = dig_u32(&data, "level");
            snapshot.level_name = dig(&data, "level_name")
                .and_then(|value| value.as_str())
                .map(str::to_string);
        }
        Err(error) => snapshot.degraded.push(error.code().to_string()),
    }
    Ok(snapshot)
}

/// 领奖（POST /tasks/{task_code}/claim，body `{}`）。
///
/// **幂等处理**（契约表 §1.3）：`data.already_claimed=true` → AlreadyClaimed
/// （不多发、不重试）；**写路径一律单次发送**——网络错误/5xx 直接如实返回，
/// 绝不自动重试（超时可能发生在服务端已发放之后，重试会重复提交）。
pub fn claim_task(
    transport: &dyn WorkBuddyGrowthTransport,
    credentials: &WorkBuddyCheckinCredentials,
    task_code: &str,
) -> Result<WorkBuddyGrowthClaimOutcome, WorkBuddyGrowthError> {
    ensure_credentials(credentials)?;
    let code = task_code.trim();
    if code.is_empty() {
        return Err(WorkBuddyGrowthError::ParseFailed);
    }
    let path = format!("{GROWTH_BASE_PATH}/tasks/{code}/claim");
    let (status, body) = transport.send(
        credentials,
        WorkBuddyGrowthMethod::Post,
        &path,
        "{}",
    )?;
    match envelope_data(status, &body)? {
        Ok(data) => {
            if data
                .get("already_claimed")
                .and_then(|value| value.as_bool())
                .unwrap_or(false)
            {
                return Ok(WorkBuddyGrowthClaimOutcome::AlreadyClaimed);
            }
            Ok(WorkBuddyGrowthClaimOutcome::Claimed {
                credit: dig_u32(&data, "credit").unwrap_or(0),
                energy: dig_u32(&data, "energy").unwrap_or(0),
            })
        }
        Err((code, msg)) => Ok(WorkBuddyGrowthClaimOutcome::Rejected { code, msg }),
    }
}

/// 从签到会话装配传输层（复用同一 reqwest 客户端，不另建一套）。
pub fn transport_from_session(session: &WorkBuddyCheckinSession) -> ReqwestGrowthTransport {
    ReqwestGrowthTransport::new(session.http_client())
}

/// 从签到会话读成长中心（组合根便捷入口）。
pub fn read_growth_from_session(
    session: &WorkBuddyCheckinSession,
) -> Result<WorkBuddyGrowthSnapshot, WorkBuddyGrowthError> {
    read_growth(&transport_from_session(session), session.credentials())
}

/// 从签到会话领任务奖励（组合根便捷入口）。
pub fn claim_task_from_session(
    session: &WorkBuddyCheckinSession,
    task_code: &str,
) -> Result<WorkBuddyGrowthClaimOutcome, WorkBuddyGrowthError> {
    claim_task(&transport_from_session(session), session.credentials(), task_code)
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    /// 录制式假传输：记录每次 (方法, 路径, body)，按路径回放预置响应。
    struct RecordingTransport {
        calls: Mutex<Vec<(String, String, String)>>,
        responses: Vec<(&'static str, u16, String)>,
    }

    impl RecordingTransport {
        fn new(responses: Vec<(&'static str, u16, String)>) -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
                responses,
            }
        }

        fn calls(&self) -> Vec<(String, String, String)> {
            self.calls.lock().unwrap().clone()
        }
    }

    impl WorkBuddyGrowthTransport for RecordingTransport {
        fn send(
            &self,
            _credentials: &WorkBuddyCheckinCredentials,
            method: WorkBuddyGrowthMethod,
            path: &str,
            body: &str,
        ) -> Result<(u16, String), WorkBuddyGrowthError> {
            self.calls.lock().unwrap().push((
                method.as_str().to_string(),
                path.to_string(),
                body.to_string(),
            ));
            let found = self
                .responses
                .iter()
                .find(|(candidate, _, _)| *candidate == path)
                .map(|(_, status, body)| (*status, body.clone()));
            found.ok_or(WorkBuddyGrowthError::RequestFailed)
        }
    }

    fn credentials() -> WorkBuddyCheckinCredentials {
        WorkBuddyCheckinCredentials {
            access_token: "token".to_string(),
            uid: "uid-p21".to_string(),
            domain: "www.workbuddy.cn".to_string(),
        }
    }

    fn tasks_body() -> String {
        r#"{"code":0,"msg":"","data":{"tasks":[
            {"task_code":"first_buddy","title":"创建第一个 Buddy","task_desc":"去创建","reward_credit":100,
             "reward_energy":2,"accept_status":"completed","progress":{"current":1,"target":1},"locked":false},
            {"task_code":"daily_chat","title":"每日对话","reward_credit":50,"reward_energy":1,
             "accept_status":"claimed","progress":{"current":3,"target":3},"locked":false},
            {"task_code":"locked_task","title":"未解锁","reward_credit":999,
             "accept_status":"not_accepted","locked":true}
        ]}}"#
            .to_string()
    }

    fn streak_body() -> String {
        r#"{"code":0,"data":{"streak":{"days":9,"next_tier":"14d","makeup_dates":[]},
            "makeup_cards":{"balance":2},"launch_date":"2026-06-17"}}"#
            .to_string()
    }

    fn energy_body() -> String {
        r#"{"code":0,"data":{"balance":7}}"#.to_string()
    }

    fn profile_body() -> String {
        r#"{"code":0,"data":{"level":3,"level_name":"进阶探索者","completed":5,"total":12,"max_level":false}}"#
            .to_string()
    }

    /// 读接口请求形状断言：方法/路径/顺序/空 body（契约表 §1.2 逐条）。
    #[test]
    fn read_growth_request_shape_matches_contract() {
        let transport = RecordingTransport::new(vec![
            ("/v2/activity/growth/tasks", 200, tasks_body()),
            ("/v2/activity/growth/streak", 200, streak_body()),
            ("/v2/activity/growth/energy", 200, energy_body()),
            ("/v2/activity/growth/profile", 200, profile_body()),
        ]);
        let snapshot = read_growth(&transport, &credentials()).expect("读接口应成功");
        assert_eq!(
            transport.calls(),
            vec![
                ("GET".to_string(), "/v2/activity/growth/tasks".to_string(), String::new()),
                ("GET".to_string(), "/v2/activity/growth/streak".to_string(), String::new()),
                ("GET".to_string(), "/v2/activity/growth/energy".to_string(), String::new()),
                ("GET".to_string(), "/v2/activity/growth/profile".to_string(), String::new()),
            ]
        );
        // 任务解析：必需字段 + 可选字段缺省（locked 缺省 false / progress 缺省 0）。
        assert_eq!(snapshot.tasks.len(), 3);
        assert_eq!(snapshot.tasks[0].title, "创建第一个 Buddy");
        assert_eq!(snapshot.tasks[0].accept_status, WorkBuddyTaskAcceptStatus::Completed);
        assert_eq!(snapshot.tasks[0].progress_current, 1);
        assert_eq!(snapshot.tasks[2].locked, true);
        assert_eq!(snapshot.tasks[2].progress_target, 0);
        // 可领积分 = 仅未锁且 completed 的 reward_credit 合计（999 锁定任务不计）。
        assert_eq!(snapshot.claimable_credits, 100);
        assert_eq!(snapshot.streak_days, 9);
        assert_eq!(snapshot.next_tier, "14d");
        assert_eq!(snapshot.makeup_cards, 2);
        assert_eq!(snapshot.energy, Some(7));
        assert_eq!(snapshot.level, Some(3));
        assert_eq!(snapshot.level_name.as_deref(), Some("进阶探索者"));
        assert!(snapshot.degraded.is_empty());
    }

    /// energy/profile 失败降级：不把整体判死，degraded 落稳定码。
    #[test]
    fn read_growth_degrades_energy_and_profile() {
        let transport = RecordingTransport::new(vec![
            ("/v2/activity/growth/tasks", 200, tasks_body()),
            ("/v2/activity/growth/streak", 200, streak_body()),
            ("/v2/activity/growth/energy", 500, String::new()),
            ("/v2/activity/growth/profile", 200, r#"{"code":7,"msg":"denied"}"#.to_string()),
        ]);
        let snapshot = read_growth(&transport, &credentials()).expect("tasks/streak 成功即可读");
        assert_eq!(snapshot.energy, None);
        assert_eq!(snapshot.level, None);
        assert_eq!(
            snapshot.degraded,
            vec![
                "workbuddy_growth_request_failed".to_string(),
                "workbuddy_growth_parse_failed".to_string(),
            ]
        );
    }

    /// tasks 失败即整体 Err（未知状态不得当「没有可领」）。
    #[test]
    fn read_growth_fails_when_tasks_unavailable() {
        let transport = RecordingTransport::new(vec![(
            "/v2/activity/growth/tasks",
            401,
            String::new(),
        )]);
        let error = read_growth(&transport, &credentials()).expect_err("401 应报认证失效");
        assert_eq!(error, WorkBuddyGrowthError::AuthMismatch);
        assert_eq!(error.code(), "workbuddy_growth_auth_mismatch");
        // 401 后不再继续打 streak/energy/profile（认证已失效）。
        assert_eq!(transport.calls().len(), 1);
    }

    /// 写接口请求形状：POST 路径带 task_code、body 为空对象、只发一次。
    #[test]
    fn claim_task_request_shape_matches_contract() {
        let transport = RecordingTransport::new(vec![(
            "/v2/activity/growth/tasks/first_buddy/claim",
            200,
            r#"{"code":0,"data":{"credit":100,"energy":2}}"#.to_string(),
        )]);
        let outcome = claim_task(&transport, &credentials(), "first_buddy").expect("领奖应成功");
        assert_eq!(
            outcome,
            WorkBuddyGrowthClaimOutcome::Claimed { credit: 100, energy: 2 }
        );
        assert_eq!(
            transport.calls(),
            vec![(
                "POST".to_string(),
                "/v2/activity/growth/tasks/first_buddy/claim".to_string(),
                "{}".to_string()
            )]
        );
    }

    /// 幂等：重复领奖返回 already_claimed → AlreadyClaimed，credit 归零。
    #[test]
    fn claim_task_is_idempotent_on_already_claimed() {
        let transport = RecordingTransport::new(vec![(
            "/v2/activity/growth/tasks/first_buddy/claim",
            200,
            r#"{"code":0,"data":{"already_claimed":true,"credit":100}}"#.to_string(),
        )]);
        let outcome = claim_task(&transport, &credentials(), "first_buddy").expect("幂等应成功");
        assert_eq!(outcome, WorkBuddyGrowthClaimOutcome::AlreadyClaimed);
        // 一次调用只发一次请求（写不重试）。
        assert_eq!(transport.calls().len(), 1);
    }

    /// 写失败不重试：5xx 只发一次，如实报错（超时重试会重复提交）。
    #[test]
    fn claim_task_never_retries_on_failure() {
        let transport = RecordingTransport::new(vec![(
            "/v2/activity/growth/tasks/first_buddy/claim",
            500,
            String::new(),
        )]);
        let error = claim_task(&transport, &credentials(), "first_buddy").expect_err("5xx 应报错");
        assert_eq!(error, WorkBuddyGrowthError::RequestFailed);
        assert_eq!(transport.calls().len(), 1);
    }

    /// 业务拒绝（HTTP 200 + code≠0）不吞因：保留服务端业务码与文案。
    #[test]
    fn claim_task_surfaces_business_rejection() {
        let transport = RecordingTransport::new(vec![(
            "/v2/activity/growth/tasks/first_buddy/claim",
            200,
            r#"{"code":40001,"msg":"task not completed"}"#.to_string(),
        )]);
        let outcome = claim_task(&transport, &credentials(), "first_buddy").expect("拒绝非错误");
        assert_eq!(
            outcome,
            WorkBuddyGrowthClaimOutcome::Rejected {
                code: 40001,
                msg: "task not completed".to_string()
            }
        );
    }

    /// 凭据不完整不发送请求（防硬编码域名兜底错误）。
    #[test]
    fn incomplete_credentials_never_hit_network() {
        let transport = RecordingTransport::new(vec![]);
        let mut broken = credentials();
        broken.domain = String::new();
        let error = read_growth(&transport, &broken).expect_err("缺 domain 应拒绝");
        assert_eq!(error, WorkBuddyGrowthError::CredentialsIncomplete);
        assert!(transport.calls().is_empty());
    }

    /// makeup_cards 两种形态兼容（对象 / 数字，signin.py:1305-1309）。
    #[test]
    fn makeup_cards_accepts_object_and_number_shapes() {
        let object_shape: Value =
            serde_json::from_str(r#"{"streak":{"days":3},"makeup_cards":{"balance":4}}"#).unwrap();
        assert_eq!(parse_streak(&object_shape), (3, String::new(), 4));
        let number_shape: Value =
            serde_json::from_str(r#"{"streak":{"days":3},"makeup_cards":2}"#).unwrap();
        assert_eq!(parse_streak(&number_shape), (3, String::new(), 2));
        let missing: Value = serde_json::from_str(r#"{"streak":{"days":3}}"#).unwrap();
        assert_eq!(parse_streak(&missing), (3, String::new(), 0));
    }
}
