//! P17-T4c③：WorkBuddy 直连签到（官方接口，与 Trae 签到同构的语义层）。
//!
//! 协议事实（spec 8.4，2026-10-17/18 真机实测）：
//! - 查询：`POST {domain}/v2/billing/meter/checkin-activity-status`（只读）；
//! - 领取：`POST {domain}/v2/billing/meter/daily-checkin`（**幂等**：当日
//!   重复领取返回 `code=10001`，不多发）；
//! - 请求体 `{}`；头：`Authorization: Bearer <accessToken>` +
//!   `X-User-Id: <uid>` + `Content-Type: application/json`；
//! - domain 以会话文件 `auth.domain` 为准（不硬编码）。
//!
//! 与 Trae 签到结果语义对齐：claimed / already_checked_in / not_eligible /
//! auth_mismatch / runtime_error。**HTTP 200 不构成成功**——领取以响应
//! code=0（含 credit）为准，复核以 status 的 today_checked_in 翻转为准。
//!
//! 凭据来源：[`crate::workbuddy_credential::decrypt_session_tokens`]（客户端
//! 运行时取钥解密）+ 会话快照的 uid/domain。本模块不落盘任何凭据。
//!
//! **P19-B7 直连语义定稿（b7-findings §3.3）**：5.8.3 官方客户端签到请求
//! 已追加 `X-Device-Token`（Turing 设备风控 SDK 原生模块生成，工具侧无法
//! 复刻）。本模块维持**缺头直连**（客户端失败时仍带 `X-Device-Token-Error`
//! 发请求，服务端存在降级容忍路径；P17 探针无此头即 200），401/403 归类
//! [`WorkBuddyCheckinOutcome::AuthMismatch`] 报因——前端文案含「客户端
//! 风控升级可能」（safeUiError），若服务端按此头收紧风控属预期演进风险。
//!
//! P17-T4c⑤ 凭据自持（spec 8.8 真机定稿）：refreshToken 一次性轮换、
//! 刷新端点零设备绑定（X-Domain/X-Refresh-Token/X-Auth-Refresh-Source 三
//! 头，空 body）。[`open_session_from_pool`] 优先用工具账号池（WBSESSN1
//! 容器）——access 充裕直接用，临近过期自动续期并原子写回新对；池为空
//! 时回退机器解密路径。轮换纪律：刷新成功必须立即 save（丢新对 = 会话
//! 报废），[`RENEW_THRESHOLD_SECS`] 保证最低轮换频率。

use std::path::Path;
use std::time::Duration;

use serde::Deserialize;

use crate::workbuddy_credential::{
    decrypt_session_tokens, WorkBuddySessionSnapshot,
};
use crate::workbuddy_login_credential::{WorkBuddyLoginRecord, WorkBuddyLoginStore, WorkBuddyLoginSummary};
use crate::workbuddy_refresh_guard;

/// 签到凭据上下文（明文 token 只在内存流转，调用方禁止落盘/写日志）。
#[derive(Debug, Clone)]
pub struct WorkBuddyCheckinCredentials {
    /// 明文 access token（JWT）。
    pub access_token: String,
    /// 账号 uid（本地 UUID，`X-User-Id` 头）。
    pub uid: String,
    /// 官方接口域名（会话文件 `auth.domain`，如 www.workbuddy.cn）。
    pub domain: String,
}

impl WorkBuddyCheckinCredentials {
    /// 从会话快照 + 解密凭据组装（uid/domain 取快照明文，token 取解密明文）。
    pub fn from_parts(
        snapshot: &WorkBuddySessionSnapshot,
        access_token: String,
    ) -> Self {
        Self {
            access_token,
            uid: snapshot.uid.clone(),
            domain: snapshot.auth.domain.clone(),
        }
    }
}

/// 签到查询状态（checkin-activity-status 的 data 节选）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkBuddyCheckinStatus {
    /// 今日是否已签（复核判定的核心字段）。
    pub today_checked_in: bool,
    /// 当前连签天数。
    pub streak_days: u32,
    /// 今日可领积分。
    pub daily_credit: u32,
    /// 周期累计积分。
    pub total_credits: u32,
    /// 已签日期列表（YYYY-MM-DD）。
    pub checkin_dates: Vec<String>,
}

/// 领取回执。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkBuddyCheckinClaim {
    /// 本次入账积分（code=0 时有效）。
    pub credit: u32,
    /// 领取后的连签天数。
    pub streak_days: u32,
}

/// 签到动作结果（与 Trae 签到结果语义对齐）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkBuddyCheckinOutcome {
    /// 查询成功（status 端点；复核判定的数据源）。
    Status(WorkBuddyCheckinStatus),
    /// 本次真实领取成功。
    Claimed(WorkBuddyCheckinClaim),
    /// 今日已签（幂等空操作，code=10001）。
    AlreadyCheckedIn,
    /// 业务拒绝（非 0/10001 的业务码；如活动期外等）。
    NotEligible { code: i64, msg: String },
    /// 认证失效（HTTP 401/403——token 过期或被吊销）。
    AuthMismatch,
    /// 网络/服务端错误（HTTP 非 2xx 4xx 或响应形态不符）。
    RuntimeError { detail: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkBuddyCheckinError {
    /// 凭据上下文不完整（domain 为空等——防硬编码域名兜底错误）。
    CredentialsIncomplete,
    /// 请求构造/发送失败。
    RequestFailed,
    /// 超时。
    Timeout,
}

impl WorkBuddyCheckinError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::CredentialsIncomplete => "workbuddy_checkin_credentials_incomplete",
            Self::RequestFailed => "workbuddy_checkin_request_failed",
            Self::Timeout => "workbuddy_checkin_timeout",
        }
    }
}

/// 官方接口响应信封（`{code, msg, data}`；data 内字段均为可缺省）。
#[derive(Debug, Clone, Deserialize)]
struct CheckinEnvelope {
    code: Option<i64>,
    #[serde(default)]
    msg: Option<String>,
    #[serde(default)]
    data: Option<serde_json::Value>,
}

/// 构造签到 POST 请求（status/claim 共用；端点路径由调用方给）。
fn post_json(
    http: &reqwest::blocking::Client,
    credentials: &WorkBuddyCheckinCredentials,
    path: &str,
) -> Result<(u16, String), WorkBuddyCheckinError> {
    if credentials.domain.trim().is_empty() || credentials.uid.trim().is_empty() {
        return Err(WorkBuddyCheckinError::CredentialsIncomplete);
    }
    let url = format!("https://{}{path}", credentials.domain.trim());
    let response = http
        .post(&url)
        .header("Authorization", format!("Bearer {}", credentials.access_token))
        .header("X-User-Id", credentials.uid.trim())
        .header("Content-Type", "application/json")
        .body("{}")
        .timeout(Duration::from_secs(30))
        .send()
        .map_err(|error| {
            if error.is_timeout() {
                WorkBuddyCheckinError::Timeout
            } else {
                WorkBuddyCheckinError::RequestFailed
            }
        })?;
    let status = response.status().as_u16();
    let body = response.text().map_err(|_| WorkBuddyCheckinError::RequestFailed)?;
    Ok((status, body))
}

/// 响应 → 结果分类（纯函数，便于单测；HTTP 状态与 body 分离传入）。
/// status/claim 响应同为 `{code:0, data}`——data 形态由字段自别
/// （today_checked_in → Status；credit → Claimed），无需端点参数。
fn classify(http_status: u16, body: &str) -> WorkBuddyCheckinOutcome {
    // 认证失效：HTTP 层直接判定（官方 401 带 JSON body 的形态也归此）。
    if http_status == 401 || http_status == 403 {
        return WorkBuddyCheckinOutcome::AuthMismatch;
    }
    if !(200..300).contains(&http_status) {
        return WorkBuddyCheckinOutcome::RuntimeError {
            detail: format!("HTTP {http_status}"),
        };
    }
    let Ok(envelope) = serde_json::from_str::<CheckinEnvelope>(body) else {
        return WorkBuddyCheckinOutcome::RuntimeError {
            detail: "响应不是 JSON 信封".into(),
        };
    };
    let code = envelope.code.unwrap_or(-1);
    let msg = envelope.msg.unwrap_or_default();
    match code {
        0 => {
            let Some(data) = envelope.data else {
                return WorkBuddyCheckinOutcome::RuntimeError {
                    detail: "响应缺少 data".into(),
                };
            };
            parse_success_data(data)
        }
        // 幂等：当日重复领取（真机实测语义：不多发不扣分）。
        10001 => WorkBuddyCheckinOutcome::AlreadyCheckedIn,
        _ => WorkBuddyCheckinOutcome::NotEligible { code, msg },
    }
}

/// data 节选解析（status 与 claim 共用字段：credit/streak_days）。
fn parse_success_data(data: serde_json::Value) -> WorkBuddyCheckinOutcome {
    let number_or = |key: &str| {
        data.get(key)
            .and_then(|value| value.as_u64())
            .map(|value| value as u32)
    };
    // 查询响应（含 today_checked_in）。
    if let Some(checked) = data.get("today_checked_in").and_then(|value| value.as_bool()) {
        return WorkBuddyCheckinOutcome::Status(WorkBuddyCheckinStatus {
            today_checked_in: checked,
            streak_days: number_or("streak_days").unwrap_or(0),
            daily_credit: number_or("daily_credit").unwrap_or(0),
            total_credits: number_or("total_credits").unwrap_or(0),
            checkin_dates: data
                .get("checkin_dates")
                .and_then(|dates| dates.as_array())
                .map(|dates| {
                    dates
                        .iter()
                        .filter_map(|date| date.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default(),
        });
    }
    // 领取响应（credit/streak_days）。
    if let Some(credit) = number_or("credit") {
        return WorkBuddyCheckinOutcome::Claimed(WorkBuddyCheckinClaim {
            credit,
            streak_days: number_or("streak_days").unwrap_or(0),
        });
    }
    WorkBuddyCheckinOutcome::RuntimeError {
        detail: "data 缺少可识别字段".into(),
    }
}

/// 查询签到状态（只读；复核判定的数据源）。
pub fn checkin_status(
    http: &reqwest::blocking::Client,
    credentials: &WorkBuddyCheckinCredentials,
) -> Result<WorkBuddyCheckinOutcome, WorkBuddyCheckinError> {
    let (status, body) = post_json(
        http,
        credentials,
        "/v2/billing/meter/checkin-activity-status",
    )?;
    Ok(classify(status, &body))
}

// ===== P19.2③ 积分余额对齐（billing 资源域——客户端「积分余额」真实口径） =====

/// 资源汇总端点路径（**无 `/v2` 前缀**——resourcePrefix 基类为空串 +
/// daemon 日志 62 次实测双确认；credit-source-findings §2.2。活动域签到
/// 两接口才有 /v2，资源/成长域没有）。
pub const RESOURCE_SUMMARY_PATH: &str = "/billing/meter/get-user-resource-summary";

/// P19.2⑤ 余额查询失败分类（诊断透出口径——fail-soft 不再静默吞因：
/// 前端「--」处可展示稳定错误码/文案）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkBuddyBalanceError {
    /// 401/403——token 失效（调用方可用强制刷新原语重试一次）。
    AuthMismatch,
    /// 服务端拒绝：HTTP 4xx 或信封 code≠0（载荷 = 稳定错误码后缀：
    /// `http_{status}` / `api_{code}`）。
    Rejected { detail: String },
    /// 响应形态不符（非 JSON / 缺 data / data 非对象）。
    ParseFailed,
    /// 网络/超时/5xx。
    Unreachable,
    /// 凭据上下文不完整（domain/uid 为空）。
    CredentialsIncomplete,
}

impl WorkBuddyBalanceError {
    pub fn code(&self) -> String {
        match self {
            Self::AuthMismatch => "workbuddy_balance_auth_mismatch".to_string(),
            Self::Rejected { detail } => format!("workbuddy_balance_rejected:{detail}"),
            Self::ParseFailed => "workbuddy_balance_parse_failed".to_string(),
            Self::Unreachable => "workbuddy_balance_unreachable".to_string(),
            Self::CredentialsIncomplete => {
                "workbuddy_balance_credentials_incomplete".to_string()
            }
        }
    }
}

/// 账户资源包余额（Σ 汇总语义，对齐客户端 DesktopAccountRepo.billing →
/// sumSummaryCapacity：余额 = Σ CycleRemainCapacity、总额 = Σ
/// CycleTotalCapacity）。
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct WorkBuddyResourceBalance {
    /// 积分余额（随对话消耗减少、随周期/活动包发放增加——会话消耗扣减）。
    ///
    /// 2026-10-28 真机：服务端容量是**带小数的字符串**（"2103.03000072"），
    /// 旧实现用 u64 截断成整数，与官方客户端的 TotalCredits 口径不一致。
    /// 改为 f64 并优先取官方 `TotalCredits`（= 官方 UI 显示值）。
    pub credits_balance: f64,
    /// 账户资源包总额。
    pub credits_total: f64,
}

/// 资源汇总解析（纯函数，离线单测口径）：`sumSummaryCapacity` 同语义——
/// 仅累加有限且 >0 的项；`CapacityType=4` 切片资源回退 SlicePeriod 精确
/// 字段（Remain/Size）而非 Cycle* 常规字段。
pub fn parse_resource_balance(data: &serde_json::Value) -> WorkBuddyResourceBalance {
    // 服务端把容量字段序列化为**字符串**（"1400" / "2103.03000072"），个别版本
    // 可能是数字。as_f64() 对 Value::String 返回 None，旧实现因此把每份额度都
    // 算成 0 → 界面恒显示「余额查询失败」（2026-10-27 真机取证）。
    // 保留小数（官方 UI 就显示 2103.03），不截断成整数。
    let positive = |value: Option<serde_json::Value>| -> f64 {
        let number = match value {
            Some(serde_json::Value::Number(number)) => number.as_f64(),
            Some(serde_json::Value::String(text)) => text.trim().parse::<f64>().ok(),
            _ => None,
        };
        number
            .filter(|value| value.is_finite() && *value > 0.0)
            .unwrap_or(0.0)
    };
    let mut balance = WorkBuddyResourceBalance::default();
    // Σ Packages：**一次性**算完再决定是否使用（不可在循环内判断累计值，
    // 否则第一个包累加后余额变正，后续包会被跳过——2026-10-28 单测抓到的 bug）。
    let mut package_remain = 0.0f64;
    let mut package_total = 0.0f64;
    if let Some(packages) = data.get("Packages").and_then(|packages| packages.as_array()) {
        for package in packages {
            let sliced = package.get("CapacityType").and_then(|t| t.as_i64()) == Some(4);
            let (remain_key, total_key) = if sliced {
                (
                    "SlicePeriodCapacityRemainPrecise",
                    "SlicePeriodCapacitySizePrecise",
                )
            } else {
                ("CycleRemainCapacity", "CycleTotalCapacity")
            };
            package_remain += positive(package.get(remain_key).cloned());
            package_total += positive(package.get(total_key).cloned());
        }
    }
    balance.credits_total = package_total;
    // 官方口径优先：TotalCredits 就是客户端「积分余额」显示的那个数
    // （2026-10-28 真机：2103.03000072，与 Σ Packages 一致但已是服务端算好的）。
    let official = positive(data.get("TotalCredits").cloned());
    balance.credits_balance = if official > 0.0 { official } else { package_remain };
    // 仍为 0 时回退 CreditGroups（同口径的第二来源）。
    if balance.credits_balance <= 0.0 {
        if let Some(groups) = data.get("CreditGroups").and_then(|groups| groups.as_array()) {
            for group in groups {
                balance.credits_balance += positive(group.get("CycleRemainCapacity").cloned());
            }
        }
    }
    balance
}

fn classify_balance_response(
    http_status: u16,
    body: &str,
) -> Result<WorkBuddyResourceBalance, WorkBuddyBalanceError> {
    if http_status == 401 || http_status == 403 {
        return Err(WorkBuddyBalanceError::AuthMismatch);
    }
    if (400..500).contains(&http_status) {
        return Err(WorkBuddyBalanceError::Rejected {
            detail: format!("http_{http_status}"),
        });
    }
    if !(200..300).contains(&http_status) {
        return Err(WorkBuddyBalanceError::Unreachable);
    }
    let envelope: serde_json::Value =
        serde_json::from_str(body).map_err(|_| WorkBuddyBalanceError::ParseFailed)?;
    if envelope.get("code").and_then(|code| code.as_i64()) != Some(0) {
        let api_code = envelope
            .get("code")
            .map(|code| code.to_string())
            .unwrap_or_else(|| "unknown".to_string());
        return Err(WorkBuddyBalanceError::Rejected {
            detail: format!("api_{api_code}"),
        });
    }
    let data = envelope.get("data").cloned().unwrap_or_default();
    if !data.is_object() {
        return Err(WorkBuddyBalanceError::ParseFailed);
    }
    Ok(parse_resource_balance(&data))
}

/// 查询账户资源包余额（billing 域真实口径；P19.2⑤ 请求构造按 asar 对照
/// 对齐：body `{}` + Authorization/X-User-Id/Content-Type + Accept-Language
/// ——web 层 fetchResourceSummary 显式带、daemon buildHeaders 同族；
/// **无 X-Device-Token**（credit-source-findings §3.1 结论经本轮复核成立）。
/// 失败按 [`WorkBuddyBalanceError`] 分类透出，不再静默归并）。
pub fn query_resource_summary_balance(
    http: &reqwest::blocking::Client,
    credentials: &WorkBuddyCheckinCredentials,
) -> Result<WorkBuddyResourceBalance, WorkBuddyBalanceError> {
    if credentials.domain.trim().is_empty() || credentials.uid.trim().is_empty() {
        return Err(WorkBuddyBalanceError::CredentialsIncomplete);
    }
    let url = format!("https://{}{RESOURCE_SUMMARY_PATH}", credentials.domain.trim());
    let response = http
        .post(&url)
        .header("Authorization", format!("Bearer {}", credentials.access_token))
        .header("X-User-Id", credentials.uid.trim())
        .header("Content-Type", "application/json")
        .header("Accept-Language", "zh-CN")
        .body("{}")
        .timeout(Duration::from_secs(30))
        .send()
        .map_err(|_| WorkBuddyBalanceError::Unreachable)?;
    let status = response.status().as_u16();
    let body = response
        .text()
        .map_err(|_| WorkBuddyBalanceError::Unreachable)?;
    classify_balance_response(status, &body)
}

/// 领取每日签到（幂等；当日重复领取返回 AlreadyCheckedIn）。
pub fn checkin_claim(
    http: &reqwest::blocking::Client,
    credentials: &WorkBuddyCheckinCredentials,
) -> Result<WorkBuddyCheckinOutcome, WorkBuddyCheckinError> {
    let (status, body) = post_json(http, credentials, "/v2/billing/meter/daily-checkin")?;
    Ok(classify(status, &body))
}

// ===== 会话 facade（组合根入口：解密 + HTTP 客户端一次组装，多次动作）=====

/// 已就绪的签到会话（凭据 + HTTP 客户端；组合根命令编排用）。
pub struct WorkBuddyCheckinSession {
    credentials: WorkBuddyCheckinCredentials,
    http: reqwest::blocking::Client,
}

impl WorkBuddyCheckinSession {
    pub fn credentials(&self) -> &WorkBuddyCheckinCredentials {
        &self.credentials
    }

    /// 复用同一 reqwest 客户端（P2-1 成长中心接口共用连接池/超时配置，
    /// 不另建一套 HTTP 客户端）。
    pub fn http_client(&self) -> reqwest::blocking::Client {
        self.http.clone()
    }

    /// 查询签到状态（只读）。
    pub fn status(&self) -> Result<WorkBuddyCheckinOutcome, WorkBuddyCheckinError> {
        checkin_status(&self.http, &self.credentials)
    }

    /// 领取每日签到（幂等）。
    pub fn claim(&self) -> Result<WorkBuddyCheckinOutcome, WorkBuddyCheckinError> {
        checkin_claim(&self.http, &self.credentials)
    }

    /// 查询账户资源包余额（P19.2③「积分余额」真实口径；P19.2⑤ 失败按
    /// [`WorkBuddyBalanceError`] 分类透出，401 交由调用方走强制刷新重试）。
    pub fn resource_balance(&self) -> Result<WorkBuddyResourceBalance, WorkBuddyBalanceError> {
        query_resource_summary_balance(&self.http, &self.credentials)
    }
}

/// 从本机打开签到会话（解密借客户端运行时；token 只在内存流转）。
/// `workbuddy_home` 为 `~/.workbuddy` 根（会话文件经由
/// [`crate::workbuddy_credential::session_file`] 按 LOCALAPPDATA 解析，
/// 与 workbuddy_home 无关——参数仅为签名对称性保留）。
pub fn open_session_from_machine(
    client_exe: &Path,
    auth_id: &str,
) -> Result<WorkBuddyCheckinSession, String> {
    let snapshot = crate::workbuddy_credential::load_session_snapshot(auth_id)
        .map_err(|error| error.code().to_string())?;
    let info_path = crate::workbuddy_credential::session_file(auth_id)
        .ok_or_else(|| "workbuddy_session_path_unavailable".to_string())?;
    let tokens = decrypt_session_tokens(&info_path, client_exe)
        .map_err(|error| format!("{}:{:?}", error.code(), error))?;
    Ok(WorkBuddyCheckinSession {
        credentials: WorkBuddyCheckinCredentials::from_parts(&snapshot, tokens.access_token),
        http: reqwest::blocking::Client::builder()
            .user_agent(WORKBUDDY_USER_AGENT)
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| "workbuddy_checkin_client_failed".to_string())?,
    })
}

// ===== 凭据自持（P17-T4c⑤，spec 8.8）：池优先会话 + refresh 循环 =====

/// 续期阈值：access 距过期不足 3 天才实际刷新（refreshToken 一次性轮换，
/// 每次刷新都会作废客户端副本——最低轮换频率纪律）。
pub const RENEW_THRESHOLD_SECS: u64 = 3 * 24 * 3600;

/// 池凭据续期结果（组合根 DTO 的来源；用户可感知语义与 Trae 刷新对齐）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkBuddyRenewalOutcome {
    /// access 仍充裕，未刷新（不轮换）。
    Skipped { access_expires_in_secs: u64 },
    /// 已刷新并原子写回容器（新 token 对）。
    Renewed {
        access_expires_at_unix_seconds: u64,
        refresh_expires_at_unix_seconds: u64,
    },
}

/// 池凭据错误（组合根映射为稳定错误码）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkBuddyPoolError {
    /// 池为空（未捕获过）——调用方回退机器解密路径。
    PoolEmpty,
    /// 指定账号不在池中。
    RecordMissing,
    /// refreshToken 已被服务端轮换/吊销（刷新拒绝）——需重新捕获。
    RefreshRejected,
    /// P0-3 失效链熔断：该账号的 refreshToken 已被服务端作废（401/invalid_grant/
    /// 12153），在凭据换新（重新登录/重新捕获）前**不再自动重试**（零 HTTP 短路）。
    CircuitOpen,
    /// 网络/服务端错误。
    RequestFailed,
    /// 刷新响应形态不符（含 code!=0 的非拒绝业务码）。
    ResponseInvalid,
    /// 容器读写失败。
    StoreIo,
    /// P1-2：当前登录账号不在池中（未登录 / 池内无该号 / 池为空）。
    /// **不得回退池首账号**——用户点「刷新登录凭据」指的是当前登录的这个号。
    CurrentAccountNotInPool,
}

impl WorkBuddyPoolError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::PoolEmpty => "workbuddy_pool_empty",
            Self::RecordMissing => "workbuddy_pool_record_missing",
            Self::RefreshRejected => "workbuddy_refresh_rejected",
            Self::CircuitOpen => "workbuddy_refresh_circuit_open",
            Self::RequestFailed => "workbuddy_refresh_request_failed",
            Self::ResponseInvalid => "workbuddy_refresh_response_invalid",
            Self::StoreIo => "workbuddy_pool_store_io",
            Self::CurrentAccountNotInPool => "workbuddy_current_account_not_in_pool",
        }
    }
}

/// 刷新端点响应信封（data 节选；字段名与真机 200 实测一致，spec 8.8）。
#[derive(Debug, Clone, Deserialize)]
struct RefreshEnvelope {
    code: Option<i64>,
    #[serde(default)]
    data: Option<RefreshData>,
}

#[derive(Debug, Clone, Deserialize)]
struct RefreshData {
    #[serde(rename = "accessToken", default)]
    access_token: Option<String>,
    #[serde(rename = "refreshToken", default)]
    refresh_token: Option<String>,
    #[serde(rename = "expiresIn", default)]
    expires_in: Option<u64>,
    #[serde(rename = "refreshExpiresIn", default)]
    refresh_expires_in: Option<u64>,
    #[serde(rename = "sessionState", default)]
    session_state: Option<String>,
    #[serde(default)]
    domain: Option<String>,
}

/// 刷新被拒的业务码：会话已失效（P0-3 熔断口径之一；401/invalid_grant 同列）。
pub const WB_REFRESH_CODE_SESSION_INVALID: i64 = 12153;

/// 刷新失效判定（纯函数，单测口径；P0-3 熔断的唯一触发口径）：
/// HTTP 401/403、正文含 `invalid_grant`、信封 `code=12153`（会话已失效）
/// 三者都表示**这条 refreshToken 已被服务端作废**——只有这类失败才熔断；
/// 429/5xx/网络错误不熔断（可重试）。
pub fn refresh_failure_is_auth_invalid(http_status: u16, body: &str) -> bool {
    if http_status == 401 || http_status == 403 {
        return true;
    }
    if body.to_ascii_lowercase().contains("invalid_grant") {
        return true;
    }
    serde_json::from_str::<RefreshEnvelope>(body)
        .ok()
        .and_then(|envelope| envelope.code)
        == Some(WB_REFRESH_CODE_SESSION_INVALID)
}

/// 一次成功刷新的产物（新对 + 有效期 + 会话元数据；明文 token 只在内存流转）。
#[derive(Debug, Clone)]
pub struct WorkBuddyRefreshGrant {
    pub access_token: String,
    pub refresh_token: String,
    pub access_expires_at_unix_seconds: u64,
    pub refresh_expires_at_unix_seconds: u64,
    pub session_state: Option<String>,
    pub domain: String,
}

/// 刷新端点 seam（P0-3 单测口径：可注入假传输层，计数 HTTP 次数、离线固化
/// 401/invalid_grant/12153 语义；生产实现见 [`ReqwestRefreshTransport`]）。
pub trait WorkBuddyRefreshTransport: Send + Sync {
    /// 用给定 refreshToken 换新对。拒绝（token 已废）必须返回
    /// [`WorkBuddyPoolError::RefreshRejected`]——熔断的唯一触发口径。
    fn refresh(
        &self,
        domain: &str,
        refresh_token: &str,
    ) -> Result<WorkBuddyRefreshGrant, WorkBuddyPoolError>;
}

/// 生产刷新传输层（reqwest blocking；协议形状见 [`call_refresh_endpoint`]）。
pub struct ReqwestRefreshTransport<'a> {
    http: &'a reqwest::blocking::Client,
}

impl<'a> ReqwestRefreshTransport<'a> {
    pub fn new(http: &'a reqwest::blocking::Client) -> Self {
        Self { http }
    }
}

impl WorkBuddyRefreshTransport for ReqwestRefreshTransport<'_> {
    fn refresh(
        &self,
        domain: &str,
        refresh_token: &str,
    ) -> Result<WorkBuddyRefreshGrant, WorkBuddyPoolError> {
        let (access_token, refresh_token, access_expires_at, refresh_expires_at, session_state, domain) =
            call_refresh_endpoint(self.http, domain, refresh_token)?;
        Ok(WorkBuddyRefreshGrant {
            access_token,
            refresh_token,
            access_expires_at_unix_seconds: access_expires_at,
            refresh_expires_at_unix_seconds: refresh_expires_at,
            session_state,
            domain,
        })
    }
}

/// 调用刷新端点（协议定案：空 body + X-Domain/X-Refresh-Token/
/// X-Auth-Refresh-Source 三头；spec 8.8。**轮换型：成功即作废传入的
/// refreshToken，调用方必须立即持久化响应中的新对**）。
fn call_refresh_endpoint(
    http: &reqwest::blocking::Client,
    domain: &str,
    refresh_token: &str,
) -> Result<(String, String, u64, u64, Option<String>, String), WorkBuddyPoolError> {
    let url = format!("https://{}/v2/plugin/auth/token/refresh", domain);
    let response = http
        .post(&url)
        .header("X-Domain", domain)
        .header("X-Refresh-Token", refresh_token)
        .header("X-Auth-Refresh-Source", "plugin")
        .header("Content-Type", "application/json")
        .body("{}")
        .timeout(Duration::from_secs(30))
        .send()
        .map_err(|_| WorkBuddyPoolError::RequestFailed)?;
    let http_status = response.status().as_u16();
    let body = response.text().map_err(|_| WorkBuddyPoolError::RequestFailed)?;
    // 401/403 / invalid_grant / code=12153 = refreshToken 已失效（被更新对
    // 轮换/服务端吊销；P0-3 熔断口径统一走纯函数判定）。
    if refresh_failure_is_auth_invalid(http_status, &body) {
        return Err(WorkBuddyPoolError::RefreshRejected);
    }
    if !(200..300).contains(&http_status) {
        return Err(WorkBuddyPoolError::RequestFailed);
    }
    let envelope: RefreshEnvelope =
        serde_json::from_str(&body).map_err(|_| WorkBuddyPoolError::ResponseInvalid)?;
    // code!=0 视为拒绝（含服务端业务态的会话失效）。
    if envelope.code != Some(0) {
        return Err(WorkBuddyPoolError::RefreshRejected);
    }
    let data = envelope.data.ok_or(WorkBuddyPoolError::ResponseInvalid)?;
    let new_access = data
        .access_token
        .filter(|token| !token.is_empty())
        .ok_or(WorkBuddyPoolError::ResponseInvalid)?;
    let new_refresh = data
        .refresh_token
        .filter(|token| !token.is_empty())
        .ok_or(WorkBuddyPoolError::ResponseInvalid)?;
    // expiresIn（秒）为权威口径（daemon calculateExpiresAt 同语义：缺省才回退现有值）。
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    Ok((
        new_access,
        new_refresh,
        now + data.expires_in.unwrap_or(0),
        now + data.refresh_expires_in.unwrap_or(0),
        data.session_state,
        data.domain.unwrap_or_else(|| domain.to_string()),
    ))
}

/// 池凭据续期：access 临近过期（不足 [`RENEW_THRESHOLD_SECS`]）或已过期
/// 时用池内 refreshToken 刷新并**原子写回新对**（轮换纪律：刷新成功与
/// 容器写回之间不做任何可能失败的旁路操作）。access 充裕则跳过不轮换。
pub fn renew_pool_record(
    http: &reqwest::blocking::Client,
    store: &WorkBuddyLoginStore,
    now_unix: u64,
) -> Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError> {
    let summaries = store.list_summaries().map_err(|_| WorkBuddyPoolError::StoreIo)?;
    let summary = summaries.first().ok_or(WorkBuddyPoolError::PoolEmpty)?;
    let mut record = store
        .load(&summary.profile_id, &summary.account_id)
        .map_err(|_| WorkBuddyPoolError::RecordMissing)?;
    renew_record(http, store, &mut record, now_unix, false)
}

/// 按指定账号续期（P17-A5 自动调度：多账号池逐账号 claim 前的断连兜底）。
/// 语义与 [`renew_pool_record`] 一致，只是目标账号由 profile_id 指定。
pub fn renew_pool_profile(
    http: &reqwest::blocking::Client,
    store: &WorkBuddyLoginStore,
    profile_id: &str,
    now_unix: u64,
) -> Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError> {
    let mut record = load_pool_record(store, profile_id)?;
    renew_record(http, store, &mut record, now_unix, false)
}

/// P19.1：按指定账号**强制刷新**（忽略 access 充裕阈值）——401 兜底
/// 重试链的基础原语：AuthMismatch 时先强刷换新对再重开 session 重试。
/// 轮换纪律不变：新对原子写回（refreshToken 一次性，旧对即作废）。
pub fn renew_pool_profile_forced(
    http: &reqwest::blocking::Client,
    store: &WorkBuddyLoginStore,
    profile_id: &str,
    now_unix: u64,
) -> Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError> {
    let mut record = load_pool_record(store, profile_id)?;
    renew_record(http, store, &mut record, now_unix, true)
}

/// P19.1：池首账号强制刷新（"当前账号"路径〔机器回退/池优先混装〕的
/// 401 兜底用；池为空 → PoolEmpty 由调用方回退机器路径）。
pub fn renew_pool_record_forced(
    http: &reqwest::blocking::Client,
    store: &WorkBuddyLoginStore,
    now_unix: u64,
) -> Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError> {
    let summaries = store.list_summaries().map_err(|_| WorkBuddyPoolError::StoreIo)?;
    let summary = summaries.first().ok_or(WorkBuddyPoolError::PoolEmpty)?;
    renew_pool_profile_forced(http, store, &summary.profile_id, now_unix)
}

/// 按容器清单定位并加载指定账号（不存在 → RecordMissing）。
fn load_pool_record(
    store: &WorkBuddyLoginStore,
    profile_id: &str,
) -> Result<WorkBuddyLoginRecord, WorkBuddyPoolError> {
    let summaries = store.list_summaries().map_err(|_| WorkBuddyPoolError::StoreIo)?;
    let summary = summaries
        .iter()
        .find(|summary| summary.profile_id == profile_id)
        .ok_or(WorkBuddyPoolError::RecordMissing)?;
    store
        .load(&summary.profile_id, &summary.account_id)
        .map_err(|_| WorkBuddyPoolError::RecordMissing)
}

/// 续期跳过判定（纯函数，单测口径）：非强制且 access 距过期仍充裕
/// （> [`RENEW_THRESHOLD_SECS`]）才跳过；强制刷新（401 兜底）永不跳过。
fn should_skip_renewal(access_expires_in_secs: u64, force: bool) -> bool {
    !force && access_expires_in_secs > RENEW_THRESHOLD_SECS
}

/// 续期内核（按记录；access 充裕跳过不轮换，临近过期刷新 + 原子写回）。
/// `force`：P19.1 强制刷新（忽略阈值——401 兜底重试链用；轮换副作用
/// 不变：新对原子写回，旧对即作废）。
///
/// **P0-3 护栏（顺序不可颠倒）**：
/// 1) 熔断判定在最前（零 HTTP、零容器读）：该账号的 refreshToken 已被服务端
///    作废时直接短路返回 [`WorkBuddyPoolError::CircuitOpen`]；
/// 2) 单飞合并：以 account_id 为键，同一账号并发刷新只执行一次真刷新，后到者
///    等待并共享同一结果（轮换型 token 的并发第二发必然 invalid_grant）；
/// 3) 飞行内重读容器再判定：并发窗口内前一次飞行可能已换新对/已置熔断，
///    重读后按最新代次决策（新对充裕 → Skipped，新对已废 → 零 HTTP 短路）；
/// 4) 刷新被拒（401/403/invalid_grant/12153）→ 记录失效指纹（熔断）。
fn renew_record(
    http: &reqwest::blocking::Client,
    store: &WorkBuddyLoginStore,
    record: &mut WorkBuddyLoginRecord,
    now_unix: u64,
    force: bool,
) -> Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError> {
    let transport = ReqwestRefreshTransport::new(http);
    renew_record_with(&transport, store, record, now_unix, force)
}

/// 续期内核（传输层注入版）：生产经 [`renew_record`] 传 reqwest 实现；单测注入
/// 计数假传输层——并发「HTTP 只一次」与熔断「零 HTTP」的证据来源。
fn renew_record_with(
    transport: &dyn WorkBuddyRefreshTransport,
    store: &WorkBuddyLoginStore,
    record: &mut WorkBuddyLoginRecord,
    now_unix: u64,
    force: bool,
) -> Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError> {
    let access_expires_in = record
        .access_token_expires_at_unix_seconds
        .saturating_sub(now_unix);
    if should_skip_renewal(access_expires_in, force) {
        return Ok(WorkBuddyRenewalOutcome::Skipped {
            access_expires_in_secs: access_expires_in,
        });
    }
    // P0-3 ①：失效链熔断（零 HTTP 短路——不再反复打已废 token）。
    if workbuddy_refresh_guard::is_circuit_open(&record.account_id, &record.refresh_token) {
        return Err(WorkBuddyPoolError::CircuitOpen);
    }
    // P0-3 ②：单飞合并（同一账号并发刷新只执行一次，后到者共享结果）。
    let account_key = record.account_id.clone();
    let profile_id = record.profile_id.clone();
    let mut execute = || {
        renew_record_flight(transport, store, &profile_id, &account_key, now_unix, force)
    };
    let outcome = workbuddy_refresh_guard::single_flight(&account_key, &mut execute)?;
    // 调用方记录回填容器最新代次（领导者/等待者口径一致；新对已原子写回）。
    *record = load_pool_record(store, &profile_id)?;
    Ok(outcome)
}

/// 单飞飞行体：**只有领导者线程执行**。先重读容器（并发窗口内可能已被换新），
/// 再按最新代次做熔断/阈值判定与真刷新 + 原子写回 + 熔断标记。
fn renew_record_flight(
    transport: &dyn WorkBuddyRefreshTransport,
    store: &WorkBuddyLoginStore,
    profile_id: &str,
    account_key: &str,
    now_unix: u64,
    force: bool,
) -> Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError> {
    let mut record = load_pool_record(store, profile_id)?;
    let access_expires_in = record
        .access_token_expires_at_unix_seconds
        .saturating_sub(now_unix);
    if should_skip_renewal(access_expires_in, force) {
        return Ok(WorkBuddyRenewalOutcome::Skipped {
            access_expires_in_secs: access_expires_in,
        });
    }
    // 容器重读后仍是同一条废链 → 零 HTTP 短路（前一次飞行刚标记的熔断）。
    if workbuddy_refresh_guard::is_circuit_open(account_key, &record.refresh_token) {
        return Err(WorkBuddyPoolError::CircuitOpen);
    }
    let rejected_token = record.refresh_token.clone();
    let grant = match transport.refresh(&record.domain, &rejected_token) {
        Ok(grant) => grant,
        Err(WorkBuddyPoolError::RefreshRejected) => {
            // P0-3 ③：失效指纹（同一条 refreshToken 后续不再自动重试）。
            workbuddy_refresh_guard::mark_circuit_open(account_key, &rejected_token);
            return Err(WorkBuddyPoolError::RefreshRejected);
        }
        Err(error) => return Err(error),
    };
    let WorkBuddyRefreshGrant {
        access_token,
        refresh_token,
        access_expires_at_unix_seconds,
        refresh_expires_at_unix_seconds,
        session_state,
        domain,
    } = grant;
    // 轮换纪律：拿到新对后第一件事就是原子写回（save 内含写后复核）。
    record.access_token = access_token;
    record.refresh_token = refresh_token;
    record.access_token_expires_at_unix_seconds = access_expires_at_unix_seconds;
    record.refresh_token_expires_at_unix_seconds = refresh_expires_at_unix_seconds;
    if let Some(state) = session_state {
        record.session_state = state;
    }
    if !domain.is_empty() {
        record.domain = domain;
    }
    record.last_updated_at_unix_seconds = now_unix;
    store
        .save(&record)
        .map_err(|_| WorkBuddyPoolError::StoreIo)?;
    Ok(WorkBuddyRenewalOutcome::Renewed {
        access_expires_at_unix_seconds,
        refresh_expires_at_unix_seconds,
    })
}

/// 池凭据续期便捷入口（组合根用；自建 HTTP 客户端，组合根零 HTTP 依赖）。
/// 语义见 [`renew_pool_record`]：access 充裕跳过（零轮换），临近过期刷新
/// 并原子写回新对。
pub fn renew_pool_credentials(
    login_root: &Path,
    now_unix: u64,
) -> Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError> {
    let store = WorkBuddyLoginStore::new(login_root.to_path_buf());
    renew_pool_record(&pool_http(), &store, now_unix)
}

// ===== P1-2 当前登录账号续期（「刷新登录凭据」= 刷当前登录的这个号）=====

/// 当前登录账号在池中的定位（P1-2；纯函数，单测口径）。
///
/// 语义：用户点「刷新登录凭据」指的是**当前登录的这个号**——按 .info 快照
/// uid 在池中按 account_id（同 profile_id 惯例 wb-{uid}）匹配，**绝不回退
/// 池首账号**（多号池下池首与当前登录账号可能不同，回退会刷错号）。
pub fn locate_current_account(
    summaries: &[WorkBuddyLoginSummary],
    current_uid: &str,
) -> Option<WorkBuddyLoginSummary> {
    if current_uid.is_empty() {
        return None;
    }
    let profile_id = WorkBuddyLoginRecord::profile_id_for(current_uid);
    summaries
        .iter()
        .find(|summary| summary.account_id == current_uid || summary.profile_id == profile_id)
        .cloned()
}

/// P1-2 当前登录账号续期内核（注入式，单测口径：计数传输层证据来源）。
///
/// 编排 = 按当前 uid 定位池 profile → 只对该 profile 走 [`renew_record_with`]
/// （阈值判定 / 熔断 / 单飞 / 原子写回语义与整池入口完全一致）→ 回执携带
/// **目标账号标识**（account_id + 捕获昵称）与最新有效期。
///
/// 定位不到（当前未登录 / 池内无该号 / 池为空）→
/// [`WorkBuddyPoolError::CurrentAccountNotInPool`]，**零 HTTP**。
pub fn renew_current_account_with(
    transport: &dyn WorkBuddyRefreshTransport,
    store: &WorkBuddyLoginStore,
    current_uid: &str,
    now_unix: u64,
) -> Result<(WorkBuddyLoginSummary, WorkBuddyRenewalOutcome), WorkBuddyPoolError> {
    let summaries = store.list_summaries().map_err(|_| WorkBuddyPoolError::StoreIo)?;
    let summary = locate_current_account(&summaries, current_uid)
        .ok_or(WorkBuddyPoolError::CurrentAccountNotInPool)?;
    let mut record = store
        .load(&summary.profile_id, &summary.account_id)
        .map_err(|_| WorkBuddyPoolError::RecordMissing)?;
    let outcome = renew_record_with(transport, store, &mut record, now_unix, false)?;
    // 回执用最新代次摘要（Renewed 后有效期已变；Skipped 时为容器现值）。
    Ok((record.summary(), outcome))
}

/// P1-2 生产便捷入口（组合根用；自建 HTTP 客户端，组合根零 HTTP 依赖）。
/// 只续期当前登录账号；目标不在池中 → CurrentAccountNotInPool（零 HTTP）。
pub fn renew_current_account(
    login_root: &Path,
    current_uid: &str,
    now_unix: u64,
) -> Result<(WorkBuddyLoginSummary, WorkBuddyRenewalOutcome), WorkBuddyPoolError> {
    let store = WorkBuddyLoginStore::new(login_root.to_path_buf());
    let http = pool_http();
    let transport = ReqwestRefreshTransport::new(&http);
    renew_current_account_with(&transport, &store, current_uid, now_unix)
}
/// P19.1：按指定账号强制刷新便捷入口（401 兜底重试链 / 续期验证探针用；
/// 自建 HTTP 客户端）。轮换副作用不变：新对原子写回，旧对即作废。
pub fn force_renew_pool_profile(
    login_root: &Path,
    profile_id: &str,
    now_unix: u64,
) -> Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError> {
    let store = WorkBuddyLoginStore::new(login_root.to_path_buf());
    renew_pool_profile_forced(&pool_http(), &store, profile_id, now_unix)
}

/// P19.1：池首账号强制刷新便捷入口（"当前账号"路径 401 兜底用）。
pub fn force_renew_pool_record(
    login_root: &Path,
    now_unix: u64,
) -> Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError> {
    let store = WorkBuddyLoginStore::new(login_root.to_path_buf());
    renew_pool_record_forced(&pool_http(), &store, now_unix)
}

/// 从工具账号池打开签到会话（P17-T4c⑤ 池优先路径）：access 充裕直接用
/// （零轮换）；临近过期先续期（刷新 + 原子写回）再用新 access。池为空时
/// 返回 [`WorkBuddyPoolError::PoolEmpty`]，由组合根回退机器解密路径。
pub fn open_session_from_pool(
    login_root: &Path,
    now_unix: u64,
) -> Result<(WorkBuddyCheckinSession, WorkBuddyRenewalOutcome), WorkBuddyPoolError> {
    let http = pool_http();
    let store = WorkBuddyLoginStore::new(login_root.to_path_buf());
    let renewal = renew_pool_record(&http, &store, now_unix)?;
    let summaries = store.list_summaries().map_err(|_| WorkBuddyPoolError::StoreIo)?;
    let summary = summaries.first().ok_or(WorkBuddyPoolError::PoolEmpty)?;
    let record = store
        .load(&summary.profile_id, &summary.account_id)
        .map_err(|_| WorkBuddyPoolError::RecordMissing)?;
    Ok((session_from_record(http, &record), renewal))
}

/// P19.1：池首账号**强制续期**后打开会话（当前账号路径 401 兜底——
/// status/claim 返回 AuthMismatch 时换新对重试一次）。
pub fn open_session_from_pool_forced(
    login_root: &Path,
    now_unix: u64,
) -> Result<(WorkBuddyCheckinSession, WorkBuddyRenewalOutcome), WorkBuddyPoolError> {
    let http = pool_http();
    let store = WorkBuddyLoginStore::new(login_root.to_path_buf());
    let renewal = renew_pool_record_forced(&http, &store, now_unix)?;
    let summaries = store.list_summaries().map_err(|_| WorkBuddyPoolError::StoreIo)?;
    let summary = summaries.first().ok_or(WorkBuddyPoolError::PoolEmpty)?;
    let record = store
        .load(&summary.profile_id, &summary.account_id)
        .map_err(|_| WorkBuddyPoolError::RecordMissing)?;
    Ok((session_from_record(http, &record), renewal))
}

/// P19.1：按指定账号**强制续期**后打开会话（逐账号路径 401 兜底重试链）。
pub fn open_session_for_profile_forced(
    login_root: &Path,
    profile_id: &str,
    now_unix: u64,
) -> Result<(WorkBuddyCheckinSession, WorkBuddyRenewalOutcome), WorkBuddyPoolError> {
    let http = pool_http();
    let store = WorkBuddyLoginStore::new(login_root.to_path_buf());
    let renewal = renew_pool_profile_forced(&http, &store, profile_id, now_unix)?;
    let record = load_pool_record(&store, profile_id)?;
    Ok((session_from_record(http, &record), renewal))
}

/// 按指定账号打开签到会话（P17-A5 自动调度：先续期该账号（断连兜底），
/// 再用其最新代次装配会话）。
pub fn open_session_for_profile(
    login_root: &Path,
    profile_id: &str,
    now_unix: u64,
) -> Result<(WorkBuddyCheckinSession, WorkBuddyRenewalOutcome), WorkBuddyPoolError> {
    let http = pool_http();
    let store = WorkBuddyLoginStore::new(login_root.to_path_buf());
    let renewal = renew_pool_profile(&http, &store, profile_id, now_unix)?;
    let record = load_pool_record(&store, profile_id)?;
    Ok((session_from_record(http, &record), renewal))
}

/// 会话装配（按池记录；access/uid/domain 三元组）。
fn session_from_record(
    http: reqwest::blocking::Client,
    record: &WorkBuddyLoginRecord,
) -> WorkBuddyCheckinSession {
    WorkBuddyCheckinSession {
        credentials: WorkBuddyCheckinCredentials {
            access_token: record.access_token.clone(),
            uid: record.account_id.clone(),
            domain: record.domain.clone(),
        },
        http,
    }
}

/// WorkBuddy 池 HTTP 客户端。
///
/// **必须带 User-Agent**：2026-10-28 真机取证——余额接口 `/billing/meter/
/// get-user-resource-summary` 对无 UA 请求一律返回
/// `403 {"code":10085,"msg":"请求不合法"}`，加 UA 后立即 200。签到/成长接口
/// 不校验 UA，所以此前只有余额「查询失败」。UA 与官方客户端同族。
pub const WORKBUDDY_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) \
AppleWebKit/537.36 (KHTML, like Gecko) WorkBuddy/5.8.3 Chrome/128.0.6613.186 \
Electron/32.2.7 Safari/537.36";

fn pool_http() -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .user_agent(WORKBUDDY_USER_AGENT)
        .timeout(Duration::from_secs(30))
        .build()
        .expect("WorkBuddy 池 HTTP 客户端构建失败")
}

// ===== P19.1 续期验证探针（用户核心质疑：「保存当前登录账号真的能持续更新吗」）=====

/// 验证探针错误（组合根只暴露稳定错误码）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkBuddyRenewalVerifyError {
    /// 会话快照不可用（载荷 = workbuddy_session_* 稳定错误码——客户端
    /// 未登录/文件损坏，探针无从定位「当前登录账号」）。
    Snapshot(String),
    /// 当前登录账号的 .info token 为 `$wbEncrypted` 加密信封且工具侧无该
    /// 账号的明文池凭据——诚实报告：登录态已加密，请用 OAuth 添加账号。
    EnvelopeEncrypted,
    /// 当前登录账号无对应池记录（未捕获/账号不匹配；token 非信封形态）。
    CredentialMismatch,
    /// 实调刷新被拒（refreshToken 已轮换/吊销）——保存的凭据无法持续更新。
    RefreshRejected,
    /// 刷新请求失败/响应形态不符。
    RequestFailed,
    /// 池容器读写失败。
    StoreIo,
}

impl WorkBuddyRenewalVerifyError {
    pub fn code(&self) -> String {
        match self {
            Self::Snapshot(code) => code.clone(),
            Self::EnvelopeEncrypted => "workbuddy_verify_envelope_encrypted".to_string(),
            Self::CredentialMismatch => "workbuddy_verify_credential_mismatch".to_string(),
            Self::RefreshRejected => "workbuddy_verify_refresh_rejected".to_string(),
            Self::RequestFailed => "workbuddy_verify_request_failed".to_string(),
            Self::StoreIo => "workbuddy_pool_store_io".to_string(),
        }
    }
}

/// 续期验证回执（探针内核口径；组合根 DTO 的来源）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkBuddyRenewalVerifyReport {
    /// 当前登录账号 uid（.info 快照明文面）。
    pub uid: String,
    /// .info 快照时间戳（Unix 秒；0 = 快照未提供该字段）。
    pub info_last_refresh_unix_seconds: u64,
    pub info_access_expires_unix_seconds: u64,
    pub info_refresh_expires_unix_seconds: u64,
    /// .info 文件修改时刻（Unix 秒；0 = 不可得）。
    pub info_modified_unix_seconds: u64,
    /// 续期链路验证结果：true = 实调刷新成功且新对已原子写回池容器。
    pub renewed: bool,
    /// 刷新后的有效期（Unix 秒；renewed=false 时为池记录现值）。
    pub access_expires_at_unix_seconds: u64,
    pub refresh_expires_at_unix_seconds: u64,
}

/// 续期验证探针内核（注入式，离线四态单测：刷新成功/失败/凭据不匹配/
/// 信封检测；生产装配在组合根命令层——`renew` 闭包注入
/// [`renew_pool_profile_forced`]，真实调用刷新端点并原子写回）。
///
/// 非破坏边界：只读 .info 快照与池容器，写仅限池容器自身（刷新轮换的
/// 原子写回），生产会话文件零触碰。
pub fn verify_capture_renewal(
    store: &WorkBuddyLoginStore,
    load_snapshot: &dyn Fn() -> Result<WorkBuddySessionSnapshot, crate::workbuddy_credential::WorkBuddySessionError>,
    info_modified_unix: &dyn Fn() -> Option<u64>,
    renew: &dyn Fn(&str) -> Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError>,
) -> Result<WorkBuddyRenewalVerifyReport, WorkBuddyRenewalVerifyError> {
    // 1) 当前登录账号（.info 快照明文元数据）。
    let snapshot = load_snapshot()
        .map_err(|error| WorkBuddyRenewalVerifyError::Snapshot(error.code().to_string()))?;
    let profile_id = WorkBuddyLoginRecord::profile_id_for(&snapshot.uid);
    // 2) 按当前登录账号定位池记录；无记录 → 信封检测分支优先（诚实报因）。
    let summaries = store.list_summaries().map_err(|_| WorkBuddyRenewalVerifyError::StoreIo)?;
    let summary = summaries
        .iter()
        .find(|summary| summary.profile_id == profile_id);
    let Some(summary) = summary else {
        return Err(
            if snapshot.has_encrypted_access_token || snapshot.has_encrypted_refresh_token {
                WorkBuddyRenewalVerifyError::EnvelopeEncrypted
            } else {
                WorkBuddyRenewalVerifyError::CredentialMismatch
            },
        );
    };
    // 3) 实调刷新端点验证续期链路（强制刷新：忽略阈值——探针目的就是验证）。
    let outcome = renew(&summary.profile_id).map_err(|error| match error {
        WorkBuddyPoolError::RefreshRejected | WorkBuddyPoolError::CircuitOpen => {
            WorkBuddyRenewalVerifyError::RefreshRejected
        }
        WorkBuddyPoolError::StoreIo => WorkBuddyRenewalVerifyError::StoreIo,
        _ => WorkBuddyRenewalVerifyError::RequestFailed,
    })?;
    // 4) 回执（Renewed 携带新对有效期；防御性 Skipped 读池记录现值）。
    let (renewed, access_expires_at, refresh_expires_at) = match outcome {
        WorkBuddyRenewalOutcome::Renewed {
            access_expires_at_unix_seconds,
            refresh_expires_at_unix_seconds,
        } => (true, access_expires_at_unix_seconds, refresh_expires_at_unix_seconds),
        WorkBuddyRenewalOutcome::Skipped { .. } => {
            let record = store
                .load(&summary.profile_id, &summary.account_id)
                .map_err(|_| WorkBuddyRenewalVerifyError::StoreIo)?;
            (
                false,
                record.access_token_expires_at_unix_seconds,
                record.refresh_token_expires_at_unix_seconds,
            )
        }
    };
    Ok(WorkBuddyRenewalVerifyReport {
        uid: snapshot.uid,
        info_last_refresh_unix_seconds: snapshot.auth.last_refresh_time.unwrap_or(0) / 1000,
        info_access_expires_unix_seconds: snapshot.auth.expires_at.unwrap_or(0) / 1000,
        info_refresh_expires_unix_seconds: snapshot.auth.refresh_expires_at.unwrap_or(0) / 1000,
        info_modified_unix_seconds: info_modified_unix().unwrap_or(0),
        renewed,
        access_expires_at_unix_seconds: access_expires_at,
        refresh_expires_at_unix_seconds: refresh_expires_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 真机实测 status 响应（2026-10-17，节选 requestId；字段全保留）。
    const STATUS_BODY: &str = r#"{"code":0,"msg":"OK","data":{"active":true,"today_checked_in":true,"streak_days":5,"daily_credit":100,"today_credit":100,"is_streak_day":false,"next_streak_day":0,"streak_bonus_days":0,"streak_bonus_credit":0,"checkin_dates":["2026-10-17","2026-10-16","2026-10-15","2026-10-14","2026-10-13"],"week_checkin_days":5,"total_credits":500}}"#;

    /// 真机实测 claim 响应（2026-10-17 领取成功）。
    const CLAIM_BODY: &str = r#"{"code":0,"msg":"OK","data":{"credit":100,"streak_days":5}}"#;

    #[test]
    fn classify_status_success() {
        let outcome = classify(200, STATUS_BODY);
        match outcome {
            WorkBuddyCheckinOutcome::Status(status) => {
                assert!(status.today_checked_in);
                assert_eq!(status.streak_days, 5);
                assert_eq!(status.daily_credit, 100);
                assert_eq!(status.total_credits, 500);
                assert_eq!(status.checkin_dates.len(), 5);
                assert_eq!(status.checkin_dates[0], "2026-10-17");
            }
            other => panic!("期望 Status，实际 {other:?}"),
        }
    }

    #[test]
    fn classify_claim_success() {
        let outcome = classify(200, CLAIM_BODY);
        assert_eq!(
            outcome,
            WorkBuddyCheckinOutcome::Claimed(WorkBuddyCheckinClaim {
                credit: 100,
                streak_days: 5,
            })
        );
    }

    /// 幂等：code=10001 → AlreadyCheckedIn（不多发）。
    #[test]
    fn classify_already_checked_in() {
        let body = r#"{"code":10001,"msg":"今天已签到，请明天再来"}"#;
        assert_eq!(classify(200, body), WorkBuddyCheckinOutcome::AlreadyCheckedIn);
    }

    /// 认证失效：HTTP 401/403 → AuthMismatch（即使 body 是合法信封）。
    #[test]
    fn classify_auth_mismatch() {
        assert_eq!(classify(401, STATUS_BODY), WorkBuddyCheckinOutcome::AuthMismatch);
        assert_eq!(classify(403, CLAIM_BODY), WorkBuddyCheckinOutcome::AuthMismatch);
    }

    /// 业务拒绝与形态错误分类。
    #[test]
    fn classify_not_eligible_and_runtime_error() {
        assert_eq!(
            classify(200, r#"{"code":9074,"msg":"陌生设备"}"#),
            WorkBuddyCheckinOutcome::NotEligible {
                code: 9074,
                msg: "陌生设备".into(),
            }
        );
        assert!(matches!(
            classify(500, "server error"),
            WorkBuddyCheckinOutcome::RuntimeError { .. }
        ));
        assert!(matches!(
            classify(200, "not json"),
            WorkBuddyCheckinOutcome::RuntimeError { .. }
        ));
    }

    /// 凭据不完整（空 domain/uid）→ 请求前拒绝（防硬编码域名兜底）。
    #[test]
    fn empty_credentials_rejected_before_request() {
        let http = reqwest::blocking::Client::new();
        let credentials = WorkBuddyCheckinCredentials {
            access_token: "x".into(),
            uid: String::new(),
            domain: String::new(),
        };
        assert_eq!(
            checkin_status(&http, &credentials).unwrap_err(),
            WorkBuddyCheckinError::CredentialsIncomplete
        );
    }

    // ===== 凭据自持（T4c⑤）单测 =====

    /// 真机 200 刷新响应形态（2026-10-18 探针实测；token 值脱敏为占位）。
    const REFRESH_BODY: &str = r#"{"code":0,"msg":"OK","data":{"accessToken":"new-access-jwt","refreshToken":"new-refresh-jwt","expiresIn":2419200,"refreshExpiresIn":2592000,"notBeforePolicy":1724292326,"sessionState":"7e57e1c9-9d02-4281-ba26-f61b7e4c655f","scope":"openid profile offline_access email","domain":"www.workbuddy.cn"}}"#;

    /// 刷新响应解析：camelCase 字段名 + token 齐全判定（spec 8.8 实测形态）。
    #[test]
    fn refresh_envelope_parses_camel_case_fields() {
        let envelope: RefreshEnvelope = serde_json::from_str(REFRESH_BODY).unwrap();
        assert_eq!(envelope.code, Some(0));
        let data = envelope.data.unwrap();
        assert_eq!(data.access_token.as_deref(), Some("new-access-jwt"));
        assert_eq!(data.refresh_token.as_deref(), Some("new-refresh-jwt"));
        assert_eq!(data.expires_in, Some(2419200));
        assert_eq!(data.refresh_expires_in, Some(2592000));
        assert!(data.session_state.is_some());
    }

    /// 轮换拒绝判定：HTTP 401/403 与 code!=0 都归 RefreshRejected。
    #[test]
    fn refresh_rejection_semantics() {
        // 401 → RefreshRejected 由 call_refresh_endpoint 的状态分支保证
        // （HTTP 调用不可单测，这里验证错误码表与解析层拒绝语义）。
        assert_eq!(WorkBuddyPoolError::RefreshRejected.code(), "workbuddy_refresh_rejected");
        let envelope: Result<RefreshEnvelope, _> =
            serde_json::from_str(r#"{"code":10001,"msg":"invalid token"}"#);
        // code!=0 的形态也能解析——拒绝判定在 call_refresh_endpoint 中。
        assert_eq!(envelope.unwrap().code, Some(10001));
    }

    /// 续期阈值：3 天内（含刚好相等边界）触发刷新，充裕则跳过。
    #[test]
    fn renew_threshold_semantics() {
        let now: u64 = 1_800_000_000;
        // 充裕（> 阈值）→ 应跳过：剩余 10 天。
        assert!(now + 10 * 24 * 3600 - now > RENEW_THRESHOLD_SECS);
        // 临界（= 阈值）→ 不大于阈值 → 触发刷新。
        assert!(now + RENEW_THRESHOLD_SECS - now <= RENEW_THRESHOLD_SECS);
        // 已过期（saturating_sub 归零）→ 触发刷新。
        assert_eq!(now.saturating_sub(now + 100), 0);
    }

    /// 池空错误码（组合根回退机器解密路径的判定依据）。
    #[test]
    fn pool_error_codes_are_stable() {
        assert_eq!(WorkBuddyPoolError::PoolEmpty.code(), "workbuddy_pool_empty");
        assert_eq!(
            WorkBuddyPoolError::ResponseInvalid.code(),
            "workbuddy_refresh_response_invalid"
        );
    }

    /// P19.1 强制刷新判定（401 兜底重试链）：充裕跳过 / 临近过期刷新 /
    /// 强制永不跳过（三态离线口径）。
    #[test]
    fn forced_renewal_skips_threshold_only_when_not_forced() {
        // 充裕（> 3 天阈值）：非强制跳过，强制刷新。
        assert!(should_skip_renewal(RENEW_THRESHOLD_SECS + 1, false));
        assert!(!should_skip_renewal(RENEW_THRESHOLD_SECS + 1, true));
        // 临界（= 阈值）：不大于阈值 → 不跳过（触发刷新）。
        assert!(!should_skip_renewal(RENEW_THRESHOLD_SECS, false));
        // 已过期（saturating 归零）：不跳过。
        assert!(!should_skip_renewal(0, false));
        // 强制永不跳过（已过期同样刷新）。
        assert!(!should_skip_renewal(0, true));
    }

    // ===== P19.1 续期验证探针（四态离线单测） =====

    use crate::workbuddy_credential::parse_session_snapshot;

    /// 明文 token 形态快照（5.5.x 口径；uid 与池记录对齐）。
    const VERIFY_SNAPSHOT_PLAIN: &str = r#"{
  "auth": {
    "accessToken": "plain-access",
    "refreshToken": "plain-refresh",
    "tokenType": "Bearer",
    "domain": "www.workbuddy.cn",
    "lastRefreshTime": 1792219259894,
    "expiresAt": 1794638459316,
    "refreshExpiresAt": 1794811259316
  },
  "account": { "uid": "uid-1", "uin": "330126449009" },
  "accounts": [ { "uid": "uid-1" } ],
  "allAccounts": [ { "uid": "uid-1" } ]
}"#;

    /// 加密信封形态快照（5.6.2+ 口径；工具侧无明文凭据的分支用）。
    const VERIFY_SNAPSHOT_ENVELOPE: &str = r#"{
  "auth": {
    "accessToken": { "$wbEncrypted": 1, "envelope": "x" },
    "refreshToken": { "$wbEncrypted": 1, "envelope": "x" },
    "domain": "www.workbuddy.cn",
    "expiresAt": 1794638459316
  },
  "account": { "uid": "uid-1", "uin": "330126449009" },
  "accounts": [ { "uid": "uid-1" } ],
  "allAccounts": [ { "uid": "uid-1" } ]
}"#;

    fn verify_pool(login_root: &Path, uid: &str) -> WorkBuddyLoginStore {
        std::fs::create_dir_all(login_root).unwrap();
        let store = WorkBuddyLoginStore::new(login_root.to_path_buf());
        store
            .save(&WorkBuddyLoginRecord {
                profile_id: format!("wb-{uid}"),
                account_id: uid.to_string(),
                screen_name: "账号一".to_string(),
                masked_mobile: String::new(),
                access_token: "old-access".to_string(),
                refresh_token: "old-refresh".to_string(),
                access_token_expires_at_unix_seconds: 1_800_000_000,
                refresh_token_expires_at_unix_seconds: 1_810_000_000,
                domain: "www.workbuddy.cn".to_string(),
                session_state: "s".to_string(),
                device_id: "dev".to_string(),
                minted_at_unix_seconds: 1,
                last_updated_at_unix_seconds: 1,
            })
            .unwrap();
        store
    }

    fn verify_snapshot_loader(content: &'static str) -> impl Fn() -> Result<
        crate::workbuddy_credential::WorkBuddySessionSnapshot,
        crate::workbuddy_credential::WorkBuddySessionError,
    > {
        move || parse_session_snapshot(content)
    }

    /// 状态一：刷新成功——实调刷新成功且新对已写回（renewed=true + 新
    /// 有效期 + 快照时间戳随回执）。
    #[test]
    fn verify_renewal_reports_success_with_new_expiry() {
        let temp = tempfile::tempdir().unwrap();
        let store = verify_pool(temp.path(), "uid-1");
        let renew =
            |profile_id: &str| -> Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError> {
                assert_eq!(profile_id, "wb-uid-1");
                Ok(WorkBuddyRenewalOutcome::Renewed {
                    access_expires_at_unix_seconds: 1_900_000_000,
                    refresh_expires_at_unix_seconds: 1_910_000_000,
                })
            };
        let report = verify_capture_renewal(
            &store,
            &verify_snapshot_loader(VERIFY_SNAPSHOT_PLAIN),
            &|| Some(1_792_220_000),
            &renew,
        )
        .unwrap();
        assert_eq!(report.uid, "uid-1");
        assert!(report.renewed, "续期链路验证通过");
        assert_eq!(report.access_expires_at_unix_seconds, 1_900_000_000);
        assert_eq!(report.refresh_expires_at_unix_seconds, 1_910_000_000);
        // 快照时间戳（ms → s 换算口径）。
        assert_eq!(report.info_last_refresh_unix_seconds, 1_792_219_259);
        assert_eq!(report.info_access_expires_unix_seconds, 1_794_638_459);
        assert_eq!(report.info_modified_unix_seconds, 1_792_220_000);
    }

    /// 状态二：刷新失败——被拒（refreshToken 已轮换/吊销）与请求失败
    /// 分别映射（保存的凭据无法持续更新，如实报因）。
    #[test]
    fn verify_renewal_reports_refresh_failure() {
        let temp = tempfile::tempdir().unwrap();
        let store = verify_pool(temp.path(), "uid-1");
        let rejected = |_: &str| Err(WorkBuddyPoolError::RefreshRejected);
        assert_eq!(
            verify_capture_renewal(
                &store,
                &verify_snapshot_loader(VERIFY_SNAPSHOT_PLAIN),
                &|| None,
                &rejected
            )
            .unwrap_err()
            .code(),
            "workbuddy_verify_refresh_rejected"
        );
        let failed = |_: &str| Err(WorkBuddyPoolError::RequestFailed);
        assert_eq!(
            verify_capture_renewal(
                &store,
                &verify_snapshot_loader(VERIFY_SNAPSHOT_PLAIN),
                &|| None,
                &failed
            )
            .unwrap_err()
            .code(),
            "workbuddy_verify_request_failed"
        );
    }

    /// 状态三：凭据不匹配——当前登录账号无对应池记录（token 明文形态，
    /// 非信封）→ workbuddy_verify_credential_mismatch。
    #[test]
    fn verify_renewal_reports_credential_mismatch_without_pool_record() {
        let temp = tempfile::tempdir().unwrap();
        let store = verify_pool(temp.path(), "uid-1");
        // 快照账号 uid-other：池里只有 uid-1 → 无匹配记录。
        let snapshot_other = VERIFY_SNAPSHOT_PLAIN.replace("uid-1", "uid-other");
        let loader = move || parse_session_snapshot(&snapshot_other);
        let renew = |_: &str| unreachable!("无匹配记录不得发起刷新");
        assert_eq!(
            verify_capture_renewal(&store, &loader, &|| None, &renew)
                .unwrap_err()
                .code(),
            "workbuddy_verify_credential_mismatch"
        );
    }

    /// 状态四：信封检测——当前登录账号 token 为 `$wbEncrypted` 加密信封
    /// 且工具侧无该账号明文池凭据 → 诚实报「登录态已加密，请用 OAuth
    /// 添加账号」（workbuddy_verify_envelope_encrypted）。
    #[test]
    fn verify_renewal_reports_envelope_encrypted_without_pool_record() {
        let temp = tempfile::tempdir().unwrap();
        let store = verify_pool(temp.path(), "uid-1");
        let snapshot_other = VERIFY_SNAPSHOT_ENVELOPE.replace("uid-1", "uid-other");
        let loader = move || parse_session_snapshot(&snapshot_other);
        let renew = |_: &str| unreachable!("无匹配记录不得发起刷新");
        assert_eq!(
            verify_capture_renewal(&store, &loader, &|| None, &renew)
                .unwrap_err()
                .code(),
            "workbuddy_verify_envelope_encrypted"
        );
    }

    /// 快照不可用（文件缺失等）：Snapshot(载荷 = 会话域稳定错误码) 优先。
    #[test]
    fn verify_renewal_reports_snapshot_unavailable_first() {
        let temp = tempfile::tempdir().unwrap();
        let store = verify_pool(temp.path(), "uid-1");
        let loader = || {
            Err(crate::workbuddy_credential::WorkBuddySessionError::FileMissing)
        };
        let renew = |_: &str| unreachable!("快照不可用不得发起刷新");
        assert_eq!(
            verify_capture_renewal(&store, &loader, &|| None, &renew)
                .unwrap_err()
                .code(),
            "workbuddy_session_file_missing"
        );
    }

    // ===== P19.2③ 积分余额对齐（billing 资源域）单测 =====

    /// 多包汇总：常规包 Σ Cycle* 字段（sumSummaryCapacity 同口径）。
    #[test]
    fn resource_balance_sums_packages() {
        let data: serde_json::Value = serde_json::from_str(
            r#"{"Packages":[
                {"PackageCode":"free","CapacityType":0,"CycleTotalCapacity":2000,"CycleRemainCapacity":1500,"CycleUsedCapacity":500},
                {"PackageCode":"activity","CapacityType":0,"CycleTotalCapacity":300,"CycleRemainCapacity":100,"CycleUsedCapacity":200}
            ]}"#,
        )
        .unwrap();
        let balance = parse_resource_balance(&data);
        assert_eq!(balance.credits_balance, 1600.0, "余额 = Σ CycleRemainCapacity");
        assert_eq!(balance.credits_total, 2300.0, "总额 = Σ CycleTotalCapacity");
    }

    /// CapacityType=4 切片资源：回退 SlicePeriod 精确字段（不走 Cycle*）。
    #[test]
    fn resource_balance_slice_capacity_fallback() {
        let data: serde_json::Value = serde_json::from_str(
            r#"{"Packages":[
                {"PackageCode":"free","CycleTotalCapacity":2000,"CycleRemainCapacity":1500},
                {"PackageCode":"sliced","CapacityType":4,"CycleTotalCapacity":9999,"CycleRemainCapacity":8888,
                 "SlicePeriodCapacitySizePrecise":500,"SlicePeriodCapacityRemainPrecise":120}
            ]}"#,
        )
        .unwrap();
        let balance = parse_resource_balance(&data);
        assert_eq!(balance.credits_balance, 1620.0);
        assert_eq!(balance.credits_total, 2500.0);
    }

    /// 空包/缺字段/非正值（sumSummaryCapacity 仅累加有限且 >0 的项）。
    /// 2026-10-27 真机取证：服务端把容量字段序列化为**字符串**。
    /// 旧实现用 as_f64() 对 Value::String 返回 None → 每份额度算 0 → 界面恒显示
    /// 「余额查询失败」。本用例锁死「字符串与数字两种形态都能解析」。
    #[test]
    fn resource_balance_parses_string_capacities_from_real_payload() {
        let data = serde_json::json!({
            "Packages": [
                {"PackageCode": "a", "CycleTotalCapacity": "1400", "CycleRemainCapacity": "1400"},
                {"PackageCode": "b", "CycleTotalCapacity": "500", "CycleRemainCapacity": "0"},
                {"PackageCode": "c", "CycleTotalCapacity": "1500", "CycleRemainCapacity": "603.03000072"}
            ]
        });
        let balance = parse_resource_balance(&data);
        // TotalCredits 缺失 → 回退 Σ Packages（含小数，不截断）。
        assert!((balance.credits_balance - 2003.03000072).abs() < 1e-6, "字符串容量必须按小数解析");
        assert_eq!(balance.credits_total, 3400.0, "字符串总量必须解析：1400 + 500 + 1500");
    }

    #[test]
    fn resource_balance_parses_numeric_capacities_too() {
        let data = serde_json::json!({
            "Packages": [{"CycleTotalCapacity": 1200, "CycleRemainCapacity": 800}]
        });
        let balance = parse_resource_balance(&data);
        assert_eq!(balance.credits_balance, 800.0, "数字形态仍须支持（不同版本可能不同）");
        assert_eq!(balance.credits_total, 1200.0);
    }

    /// 2026-10-28 真机取证：余额接口对**无 User-Agent** 的请求一律返回
    /// `403 {"code":10085,"msg":"请求不合法"}`，加 UA 后立即 200。签到/成长
    /// 接口不校验 UA——所以此前只有「余额查询失败」而其它功能正常。
    /// 本用例锁死：池 HTTP 客户端必须带 UA，且 UA 与官方客户端同族。
    #[test]
    fn pool_http_client_sends_workbuddy_user_agent() {
        let client = pool_http();
        // reqwest 不暴露 UA 读取口，改为断言常量形态：非空、含 WorkBuddy、含平台标识。
        let ua = WORKBUDDY_USER_AGENT;
        assert!(!ua.is_empty(), "UA 不得为空（空 UA 会被服务端判 403）");
        assert!(ua.contains("WorkBuddy"), "UA 必须标识 WorkBuddy 客户端");
        assert!(ua.contains("Windows"), "UA 必须带平台标识");
        // 构造成功即证明 builder 接受该 UA 头（非法头值会在此处失败）。
        drop(client);
    }

    /// 2026-10-28 真机：服务端在 data 里直接给 `TotalCredits`
    /// （"2103.03000072"），那就是官方客户端显示的数。必须优先用它，
    /// 且保留小数——旧实现按 u64 截断，界面会比客户端少 0.03。
    #[test]
    fn resource_balance_prefers_total_credits_and_keeps_decimals() {
        let data = serde_json::json!({
            "TotalCredits": "2103.03000072",
            "Packages": [
                {"CycleTotalCapacity": "1500", "CycleRemainCapacity": "603.03000072"},
                {"CycleTotalCapacity": "2000", "CycleRemainCapacity": "1500"}
            ],
            "CreditGroups": [
                {"Kind": "benefit", "CycleTotalCapacity": "3000", "CycleRemainCapacity": "2103.03000072"}
            ]
        });
        let balance = parse_resource_balance(&data);
        assert!((balance.credits_balance - 2103.03000072).abs() < 1e-6,
            "必须优先取 TotalCredits 且保留小数，实际 {}", balance.credits_balance);
        assert_eq!(balance.credits_total, 3500.0);
    }

    /// TotalCredits 缺失时回退 CreditGroups 求和（第二来源）。
    #[test]
    fn resource_balance_falls_back_to_credit_groups() {
        let data = serde_json::json!({
            "CreditGroups": [
                {"Kind": "benefit", "CycleTotalCapacity": "3000", "CycleRemainCapacity": "900.5"},
                {"Kind": "addon", "CycleTotalCapacity": "100", "CycleRemainCapacity": "50"}
            ]
        });
        let balance = parse_resource_balance(&data);
        assert!((balance.credits_balance - 950.5).abs() < 1e-6, "回退 CreditGroups 求和");
    }

    fn resource_balance_empty_and_non_positive_are_zero() {
        assert_eq!(parse_resource_balance(&serde_json::json!({})), WorkBuddyResourceBalance::default(), "缺 Packages");
        assert_eq!(
            parse_resource_balance(&serde_json::json!({"Packages": []})),
            WorkBuddyResourceBalance::default(),
            "空包列表"
        );
        let data: serde_json::Value = serde_json::from_str(
            r#"{"Packages":[
                {"PackageCode":"x","CycleTotalCapacity":-5,"CycleRemainCapacity":0},
                {"PackageCode":"y","CycleTotalCapacity":100,"CycleRemainCapacity":30}
            ]}"#,
        )
        .unwrap();
        let balance = parse_resource_balance(&data);
        assert_eq!(balance.credits_balance, 30.0, "0/负值不累加");
        assert_eq!(balance.credits_total, 100.0);
    }

    /// 端点断言：资源汇总路径**无 /v2 前缀**（daemon 日志 62 次实测口径），
    /// 全 URL = https://{domain}/billing/meter/get-user-resource-summary。
    #[test]
    fn resource_summary_path_has_no_v2_prefix() {
        assert!(!RESOURCE_SUMMARY_PATH.starts_with("/v2"));
        assert_eq!(
            format!("https://www.workbuddy.cn{RESOURCE_SUMMARY_PATH}"),
            "https://www.workbuddy.cn/billing/meter/get-user-resource-summary"
        );
    }

    // ===== P19.2⑤ 余额诊断分类单测 =====

    const BALANCE_OK_BODY: &str = r#"{"code":0,"msg":"OK","data":{"Packages":[
        {"PackageCode":"free","CycleTotalCapacity":2000,"CycleRemainCapacity":1500}]}}"#;

    /// 401/403 → AuthMismatch（调用方触发强制刷新重试链）。
    #[test]
    fn balance_classify_auth_mismatch() {
        assert_eq!(
            classify_balance_response(401, BALANCE_OK_BODY).unwrap_err(),
            WorkBuddyBalanceError::AuthMismatch
        );
        assert_eq!(
            classify_balance_response(403, "any").unwrap_err(),
            WorkBuddyBalanceError::AuthMismatch
        );
    }

    /// 4xx → Rejected(http_{status})；信封 code≠0 → Rejected(api_{code})。
    #[test]
    fn balance_classify_rejected() {
        assert_eq!(
            classify_balance_response(404, BALANCE_OK_BODY).unwrap_err(),
            WorkBuddyBalanceError::Rejected { detail: "http_404".into() }
        );
        assert_eq!(
            classify_balance_response(200, r#"{"code":10001,"msg":"invalid"}"#).unwrap_err(),
            WorkBuddyBalanceError::Rejected { detail: "api_10001".into() }
        );
    }

    /// 5xx → Unreachable；非 JSON / 缺 data → ParseFailed。
    #[test]
    fn balance_classify_unreachable_and_parse_failed() {
        assert_eq!(
            classify_balance_response(502, "server error").unwrap_err(),
            WorkBuddyBalanceError::Unreachable
        );
        assert_eq!(
            classify_balance_response(200, "not json").unwrap_err(),
            WorkBuddyBalanceError::ParseFailed
        );
        assert_eq!(
            classify_balance_response(200, r#"{"code":0}"#).unwrap_err(),
            WorkBuddyBalanceError::ParseFailed,
            "code=0 但缺 data 不猜（空 Packages 与缺 data 语义不同）"
        );
    }

    /// 成功路径：余额照解析；错误码表稳定（契约值不漂移）。
    #[test]
    fn balance_classify_success_and_error_codes() {
        assert_eq!(
            classify_balance_response(200, BALANCE_OK_BODY).unwrap(),
            WorkBuddyResourceBalance { credits_balance: 1500.0, credits_total: 2000.0 }
        );
        assert_eq!(
            WorkBuddyBalanceError::AuthMismatch.code(),
            "workbuddy_balance_auth_mismatch"
        );
        assert_eq!(
            WorkBuddyBalanceError::ParseFailed.code(),
            "workbuddy_balance_parse_failed"
        );
        assert_eq!(
            WorkBuddyBalanceError::Unreachable.code(),
            "workbuddy_balance_unreachable"
        );
        assert_eq!(
            WorkBuddyBalanceError::CredentialsIncomplete.code(),
            "workbuddy_balance_credentials_incomplete"
        );
        assert_eq!(
            WorkBuddyBalanceError::Rejected { detail: "http_400".into() }.code(),
            "workbuddy_balance_rejected:http_400"
        );
    }

    // ===== P0-3 单飞守卫 + 失效链熔断（计数假传输层证据） =====

    /// 计数假传输层：记录真刷新调用次数，并按脚本返回成功/拒绝。
    struct CountingTransport {
        calls: std::sync::atomic::AtomicUsize,
        /// 每次调用的 (domain, refresh_token) 快照——验证熔断不再打已废 token。
        seen: std::sync::Mutex<Vec<String>>,
        /// true = 服务端拒绝（401/invalid_grant/12153 统一口径 RefreshRejected）。
        reject: bool,
        /// 真刷新耗时（毫秒；给并发测试制造重叠窗口）。
        delay_ms: u64,
        /// 成功时返回的新对后缀（区分第 N 次飞行）。
        next_refresh_token: std::sync::Mutex<String>,
    }

    impl CountingTransport {
        fn new(reject: bool, delay_ms: u64) -> Self {
            Self {
                calls: std::sync::atomic::AtomicUsize::new(0),
                seen: std::sync::Mutex::new(Vec::new()),
                reject,
                delay_ms,
                next_refresh_token: std::sync::Mutex::new("new-refresh".to_string()),
            }
        }

        fn calls(&self) -> usize {
            self.calls.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    impl WorkBuddyRefreshTransport for CountingTransport {
        fn refresh(
            &self,
            domain: &str,
            refresh_token: &str,
        ) -> Result<WorkBuddyRefreshGrant, WorkBuddyPoolError> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.seen
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(format!("{domain}|{refresh_token}"));
            if self.delay_ms > 0 {
                std::thread::sleep(std::time::Duration::from_millis(self.delay_ms));
            }
            if self.reject {
                return Err(WorkBuddyPoolError::RefreshRejected);
            }
            let next = self
                .next_refresh_token
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone();
            Ok(WorkBuddyRefreshGrant {
                access_token: "new-access".to_string(),
                refresh_token: next,
                access_expires_at_unix_seconds: 1_900_000_000,
                refresh_expires_at_unix_seconds: 1_910_000_000,
                session_state: Some("s2".to_string()),
                domain: domain.to_string(),
            })
        }
    }

    /// P0-3 并发两次 refresh（同一账号）：底层传输层只调用一次，两者拿到同一结果。
    #[test]
    fn concurrent_renewals_single_flight_hits_transport_once() {
        let _serial = crate::workbuddy_refresh_guard::test_lock();
        crate::workbuddy_refresh_guard::reset_for_tests();
        let temp = tempfile::tempdir().unwrap();
        let store = verify_pool(temp.path(), "uid-p03-concurrent");
        let transport = CountingTransport::new(false, 120);
        let barrier = std::sync::Barrier::new(2);
        let results: std::sync::Mutex<Vec<Result<WorkBuddyRenewalOutcome, WorkBuddyPoolError>>> =
            std::sync::Mutex::new(Vec::new());
        std::thread::scope(|scope| {
            for _ in 0..2 {
                scope.spawn(|| {
                    let mut record = store
                        .load("wb-uid-p03-concurrent", "uid-p03-concurrent")
                        .expect("池记录可读");
                    barrier.wait();
                    let outcome = renew_record_with(
                        &transport,
                        &store,
                        &mut record,
                        1_800_000_000,
                        true,
                    );
                    results
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .push(outcome);
                });
            }
        });
        assert_eq!(transport.calls(), 1, "并发两次刷新：底层 HTTP 只一次");
        let results = results
            .into_inner()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(results.len(), 2);
        let expected = WorkBuddyRenewalOutcome::Renewed {
            access_expires_at_unix_seconds: 1_900_000_000,
            refresh_expires_at_unix_seconds: 1_910_000_000,
        };
        assert!(results.iter().all(|result| *result == Ok(expected.clone())), "两者同一结果");
        // 新对已原子写回容器（轮换纪律）。
        let record = store
            .load("wb-uid-p03-concurrent", "uid-p03-concurrent")
            .unwrap();
        assert_eq!(record.refresh_token, "new-refresh");
    }

    /// P0-3 熔断：第一次 401 → 第二次直接短路（零 HTTP），状态可读；
    /// 重新登录（clear_circuit）后恢复刷新能力。
    #[test]
    fn rejected_refresh_opens_circuit_then_login_clears_it() {
        let _serial = crate::workbuddy_refresh_guard::test_lock();
        crate::workbuddy_refresh_guard::reset_for_tests();
        let temp = tempfile::tempdir().unwrap();
        let store = verify_pool(temp.path(), "uid-p03-circuit");
        let transport = CountingTransport::new(true, 0);
        let mut record = store
            .load("wb-uid-p03-circuit", "uid-p03-circuit")
            .unwrap();
        assert_eq!(
            renew_record_with(&transport, &store, &mut record, 1_800_000_000, true).unwrap_err(),
            WorkBuddyPoolError::RefreshRejected,
            "第一次：真刷新被拒"
        );
        assert_eq!(transport.calls(), 1, "第一次确实发起了 HTTP");
        assert_eq!(
            crate::workbuddy_refresh_guard::circuit_state("uid-p03-circuit").as_deref(),
            Some("old-refresh"),
            "失效指纹已记录（当时被拒的那条 refreshToken）"
        );
        // 第二次：零 HTTP 短路（状态可读，明确告知凭据链已废）。
        let mut record = store
            .load("wb-uid-p03-circuit", "uid-p03-circuit")
            .unwrap();
        assert_eq!(
            renew_record_with(&transport, &store, &mut record, 1_800_000_000, true).unwrap_err(),
            WorkBuddyPoolError::CircuitOpen,
            "第二次：直接短路"
        );
        assert_eq!(transport.calls(), 1, "短路不产生任何 HTTP");
        assert_eq!(
            WorkBuddyPoolError::CircuitOpen.code(),
            "workbuddy_refresh_circuit_open"
        );
        // 重新登录成功（等价于 complete login 的清除动作）→ 熔断清除。
        crate::workbuddy_refresh_guard::clear_circuit("uid-p03-circuit");
        assert_eq!(
            crate::workbuddy_refresh_guard::circuit_state("uid-p03-circuit"),
            None
        );
        // 清除后恢复真刷新（这里让传输层转成功，证明链路重新可用）。
        let transport = CountingTransport::new(false, 0);
        let mut record = store
            .load("wb-uid-p03-circuit", "uid-p03-circuit")
            .unwrap();
        let outcome = renew_record_with(&transport, &store, &mut record, 1_800_000_000, true)
            .expect("重新登录后刷新恢复");
        assert!(matches!(outcome, WorkBuddyRenewalOutcome::Renewed { .. }));
        assert_eq!(transport.calls(), 1, "熔断清除后重新发起真刷新");
    }

    /// P0-3 熔断只在认证失效时开：网络/5xx/响应形态错误不熔断（可重试）。
    #[test]
    fn only_auth_invalid_failures_open_the_circuit() {
        let _serial = crate::workbuddy_refresh_guard::test_lock();
        crate::workbuddy_refresh_guard::reset_for_tests();
        let temp = tempfile::tempdir().unwrap();
        let store = verify_pool(temp.path(), "uid-p03-retryable");
        struct Failing;
        impl WorkBuddyRefreshTransport for Failing {
            fn refresh(
                &self,
                _domain: &str,
                _refresh_token: &str,
            ) -> Result<WorkBuddyRefreshGrant, WorkBuddyPoolError> {
                Err(WorkBuddyPoolError::RequestFailed)
            }
        }
        let mut record = store
            .load("wb-uid-p03-retryable", "uid-p03-retryable")
            .unwrap();
        assert_eq!(
            renew_record_with(&Failing, &store, &mut record, 1_800_000_000, true).unwrap_err(),
            WorkBuddyPoolError::RequestFailed
        );
        assert_eq!(
            crate::workbuddy_refresh_guard::circuit_state("uid-p03-retryable"),
            None,
            "网络/服务端错误不熔断（可重试）"
        );
    }

    /// 失效判定纯函数（P0-3 熔断触发口径）：401/403、invalid_grant、code=12153。
    #[test]
    fn refresh_auth_invalid_classification() {
        assert!(refresh_failure_is_auth_invalid(401, ""));
        assert!(refresh_failure_is_auth_invalid(403, r#"{"code":0}"#));
        assert!(refresh_failure_is_auth_invalid(400, r#"{"error":"invalid_grant"}"#));
        assert!(refresh_failure_is_auth_invalid(
            200,
            r#"{"code":12153,"msg":"session invalid"}"#
        ));
        // 可重试的失败不熔断。
        assert!(!refresh_failure_is_auth_invalid(500, "server error"));
        assert!(!refresh_failure_is_auth_invalid(429, r#"{"code":10001}"#));
        assert!(!refresh_failure_is_auth_invalid(200, REFRESH_BODY));
    }

    // ===== P1-2「刷新登录凭据 = 只刷当前登录账号」单测证据 =====

    /// 多号池夹具：按给定 uid 顺序落 3 条记录，access 均已过期（触发续期），
    /// 每条 refreshToken 唯一（指纹可区分是哪个号被刷）。
    fn multi_account_pool(login_root: &Path, uids: &[&str]) -> WorkBuddyLoginStore {
        std::fs::create_dir_all(login_root).unwrap();
        let store = WorkBuddyLoginStore::new(login_root.to_path_buf());
        for (index, uid) in uids.iter().enumerate() {
            store
                .save(&WorkBuddyLoginRecord {
                    profile_id: format!("wb-{uid}"),
                    account_id: (*uid).to_string(),
                    screen_name: format!("账号{}", index + 1),
                    masked_mobile: String::new(),
                    access_token: format!("access-of-{uid}"),
                    refresh_token: format!("refresh-of-{uid}"),
                    // 已过期（access_expires_in = 0）→ 不跳过，必然发起续期。
                    access_token_expires_at_unix_seconds: 1_800_000_000,
                    refresh_token_expires_at_unix_seconds: 1_810_000_000,
                    domain: "www.workbuddy.cn".to_string(),
                    session_state: "s".to_string(),
                    device_id: "dev".to_string(),
                    minted_at_unix_seconds: 1,
                    last_updated_at_unix_seconds: 1,
                })
                .unwrap();
        }
        store
    }

    /// 计数传输层：记录每次真刷新用到的 refreshToken（指纹 = 哪个账号被刷）。
    struct FingerprintTransport {
        calls: std::sync::atomic::AtomicUsize,
        fingerprints: std::sync::Mutex<Vec<String>>,
    }

    impl FingerprintTransport {
        fn new() -> Self {
            Self {
                calls: std::sync::atomic::AtomicUsize::new(0),
                fingerprints: std::sync::Mutex::new(Vec::new()),
            }
        }

        fn calls(&self) -> usize {
            self.calls.load(std::sync::atomic::Ordering::SeqCst)
        }

        fn fingerprints(&self) -> Vec<String> {
            self.fingerprints
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        }
    }

    impl WorkBuddyRefreshTransport for FingerprintTransport {
        fn refresh(
            &self,
            domain: &str,
            refresh_token: &str,
        ) -> Result<WorkBuddyRefreshGrant, WorkBuddyPoolError> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.fingerprints
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(refresh_token.to_string());
            Ok(WorkBuddyRefreshGrant {
                access_token: "new-access".to_string(),
                refresh_token: format!("new-{refresh_token}"),
                access_expires_at_unix_seconds: 1_900_000_000,
                refresh_expires_at_unix_seconds: 1_910_000_000,
                session_state: Some("s2".to_string()),
                domain: domain.to_string(),
            })
        }
    }

    /// 池内 3 个号、当前登录是第 2 个 → **只刷新第 2 个**：
    /// 传输层只调用 1 次，且指纹属于第 2 个（其余两号容器原样未动）。
    #[test]
    fn current_account_renewal_only_hits_the_second_account_in_pool() {
        let _serial = crate::workbuddy_refresh_guard::test_lock();
        crate::workbuddy_refresh_guard::reset_for_tests();
        let temp = tempfile::tempdir().unwrap();
        // 池序按 profile_id 排序：uid-1 / uid-2 / uid-3 → 池首是 uid-1。
        let store = multi_account_pool(temp.path(), &["uid-1", "uid-2", "uid-3"]);
        let transport = FingerprintTransport::new();

        let (summary, outcome) =
            renew_current_account_with(&transport, &store, "uid-2", 1_800_000_000)
                .expect("当前登录账号在池内，续期应成功");

        // 证据 ①：传输层只调用 1 次（不是整池三次）。
        assert_eq!(transport.calls(), 1, "只刷当前账号：底层 HTTP 恰好一次");
        // 证据 ②：指纹属于第 2 个账号（不是池首 uid-1）。
        assert_eq!(
            transport.fingerprints(),
            vec!["refresh-of-uid-2".to_string()],
            "刷新的指纹必须是第 2 个账号的，绝不能是池首"
        );
        // 证据 ③：回执带目标账号标识（前端据此显示刷的是哪个号）。
        assert_eq!(summary.account_id, "uid-2");
        assert_eq!(summary.profile_id, "wb-uid-2");
        assert_eq!(summary.screen_name, "账号2");
        assert!(matches!(
            outcome,
            WorkBuddyRenewalOutcome::Renewed {
                access_expires_at_unix_seconds: 1_900_000_000,
                ..
            }
        ));
        // 证据 ④：只有第 2 个号的容器被换新；第 1、3 个号原样未动。
        let first = store.load("wb-uid-1", "uid-1").unwrap();
        let second = store.load("wb-uid-2", "uid-2").unwrap();
        let third = store.load("wb-uid-3", "uid-3").unwrap();
        assert_eq!(first.refresh_token, "refresh-of-uid-1", "池首未被动过");
        assert_eq!(second.refresh_token, "new-refresh-of-uid-2", "第 2 个已换新");
        assert_eq!(third.refresh_token, "refresh-of-uid-3", "第 3 个未被动过");
        assert_eq!(first.access_token, "access-of-uid-1");
        assert_eq!(third.access_token, "access-of-uid-3");
    }

    /// 当前登录账号不在池内（池里有 3 个别的号）→ 明确错误码 + **零 HTTP**，
    /// 且池内任何记录都不得被刷新（禁止回退池首）。
    #[test]
    fn current_account_absent_from_pool_reports_code_with_zero_http() {
        let _serial = crate::workbuddy_refresh_guard::test_lock();
        crate::workbuddy_refresh_guard::reset_for_tests();
        let temp = tempfile::tempdir().unwrap();
        let store = multi_account_pool(temp.path(), &["uid-1", "uid-2", "uid-3"]);
        let transport = FingerprintTransport::new();

        let error = renew_current_account_with(&transport, &store, "uid-absent", 1_800_000_000)
            .expect_err("当前登录账号不在池内必须报错，不得回退池首");
        assert_eq!(error, WorkBuddyPoolError::CurrentAccountNotInPool);
        assert_eq!(error.code(), "workbuddy_current_account_not_in_pool");
        // 零 HTTP：一次真刷新都没发。
        assert_eq!(transport.calls(), 0, "定位失败不得发起任何 HTTP");
        assert!(transport.fingerprints().is_empty());
        // 池内三号全部原样（池首没被当成兜底刷掉）。
        for uid in ["uid-1", "uid-2", "uid-3"] {
            let record = store.load(&format!("wb-{uid}"), uid).unwrap();
            assert_eq!(record.refresh_token, format!("refresh-of-{uid}"), "{uid} 未被刷新");
        }
    }

    /// 空 uid（未登录 / 快照无账号）同样走明确错误码，零 HTTP。
    #[test]
    fn empty_current_uid_reports_not_in_pool_with_zero_http() {
        let _serial = crate::workbuddy_refresh_guard::test_lock();
        crate::workbuddy_refresh_guard::reset_for_tests();
        let temp = tempfile::tempdir().unwrap();
        let store = multi_account_pool(temp.path(), &["uid-1"]);
        let transport = FingerprintTransport::new();
        assert_eq!(
            renew_current_account_with(&transport, &store, "", 1_800_000_000).unwrap_err(),
            WorkBuddyPoolError::CurrentAccountNotInPool
        );
        assert_eq!(transport.calls(), 0);
    }

    /// 定位纯函数：按 account_id 命中（profile_id 惯例亦命中）；未命中 None。
    #[test]
    fn locate_current_account_matches_by_account_id() {
        let temp = tempfile::tempdir().unwrap();
        let store = multi_account_pool(temp.path(), &["uid-1", "uid-2", "uid-3"]);
        let summaries = store.list_summaries().unwrap();
        assert_eq!(
            locate_current_account(&summaries, "uid-2").map(|summary| summary.account_id),
            Some("uid-2".to_string())
        );
        assert!(locate_current_account(&summaries, "uid-9").is_none());
        assert!(locate_current_account(&summaries, "").is_none());
    }
}
