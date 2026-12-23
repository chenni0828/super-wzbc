use crate::features::account::models::AccountConnectionStatus;
use crate::features::account::service as account_service;
use crate::features::electricity::models::{
    ElectricityDetail, ElectricityPreferencesInput, ElectricityRechargeRecord, ElectricitySummary,
};
use crate::features::electricity::parser::{
    hydrate_summary_prediction, parse_recharge_page, parse_usage_response, ElectricityApiOutcome,
};
use crate::features::electricity::repository as repo;
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, now_shanghai_ms};
use crate::shared::ApiResponse;
use std::collections::HashSet;

pub const ELECTRICITY_MAIN_URL_DEFAULT: &str =
    "http://qd.wzbc.edu.cn/index.php/view/service/electric/main";
pub const ELECTRICITY_API_URL_DEFAULT: &str =
    "http://qd.wzbc.edu.cn/index.php/data/service/electric/index?opt=operation_elec";
const MAX_RECHARGE_PAGES: u32 = 50;

pub fn electricity_main_url() -> &'static str {
    crate::shared::school::active_school_manifest()
        .electricity
        .main_url
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(ELECTRICITY_MAIN_URL_DEFAULT)
}

pub fn electricity_api_url() -> &'static str {
    crate::shared::school::active_school_manifest()
        .electricity
        .api_url
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(ELECTRICITY_API_URL_DEFAULT)
}

pub fn empty_summary() -> ElectricitySummary {
    ElectricitySummary {
        room_label: None,
        custom_room_alias: None,
        remaining_kwh: None,
        avg_daily_kwh: None,
        estimated_days_left: None,
        predicted_depletion_at: None,
        total_used_kwh: None,
        total_recharged_kwh: None,
        latest_reading_date: None,
        tariff_cny_per_kwh: None,
        last_synced_at: None,
    }
}

fn apply_preferences(
    mut summary: ElectricitySummary,
    prefs: Option<&ElectricityPreferencesInput>,
) -> ElectricitySummary {
    if let Some(p) = prefs {
        summary.custom_room_alias = p
            .custom_room_alias
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        summary.tariff_cny_per_kwh = p.tariff_cny_per_kwh;
    }
    summary
}

pub async fn get_summary(state: &AppState) -> ApiResponse<ElectricitySummary> {
    match repo::load_summary_with_preferences(&state.db).await {
        Ok((Some(base_summary), prefs)) => {
            let mut summary = apply_preferences(base_summary, prefs.as_ref());
            hydrate_summary_prediction(&mut summary, now_shanghai_ms());
            ApiResponse::ok(summary, "已加载本地电费摘要")
        }
        Ok((None, prefs)) => ApiResponse::empty(
            apply_preferences(empty_summary(), prefs.as_ref()),
            "尚未同步宿舍电费数据",
        ),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn get_detail(state: &AppState) -> ApiResponse<ElectricityDetail> {
    match repo::load_detail_with_preferences(&state.db).await {
        Ok((Some(mut detail), prefs)) => {
            detail.summary = apply_preferences(detail.summary, prefs.as_ref());
            hydrate_summary_prediction(&mut detail.summary, now_shanghai_ms());
            ApiResponse::ok(detail, "已加载本地电费详情")
        }
        Ok((None, prefs)) => ApiResponse::empty(
            ElectricityDetail {
                summary: apply_preferences(empty_summary(), prefs.as_ref()),
                usage_records: Vec::new(),
                recharge_records: Vec::new(),
            },
            "尚未同步宿舍电费数据",
        ),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn save_preferences(
    state: &AppState,
    input: ElectricityPreferencesInput,
) -> ApiResponse<ElectricitySummary> {
    if let Some(tariff) = input.tariff_cny_per_kwh {
        if !tariff.is_finite() || tariff <= 0.0 || tariff > 10.0 {
            return ApiResponse::validation_error("电价需大于 0 且不超过 10 元/度");
        }
    }

    let normalized = ElectricityPreferencesInput {
        custom_room_alias: input
            .custom_room_alias
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        tariff_cny_per_kwh: input.tariff_cny_per_kwh,
    };

    let base_summary = match repo::save_preferences_and_load_summary(&state.db, normalized.clone())
        .await
    {
        Ok(Some(summary)) => summary,
        Ok(None) => empty_summary(),
        Err(err) => return ApiResponse::internal_error(err),
    };

    let mut summary = apply_preferences(base_summary, Some(&normalized));
    hydrate_summary_prediction(&mut summary, now_shanghai_ms());

    ApiResponse::ok(summary, "电费本地显示偏好已保存")
}

/// 校验指定 Cookie 是否为已认证的电费会话（匿名 PHPSESSID 会返回 code=2001，被判定为 Expired）。
pub async fn probe_electricity_cookies(
    state: &AppState,
    cookies: &[crate::shared::vault::StoredCookie],
) -> Result<ElectricityProbeStatus, String> {
    if cookies.is_empty() {
        return Ok(ElectricityProbeStatus::Unauthenticated);
    }
    let resp = state
        .http
        .post_form(
            electricity_api_url(),
            cookies,
            &[("act", "查看用电"), ("page", "1"), ("bh", "")],
            Some(electricity_main_url()),
        )
        .await?;
    if resp.status != 200 {
        return Err(format!("电费服务返回 HTTP {}", resp.status));
    }
    match parse_usage_response(&resp.body, now_iso_shanghai())? {
        ElectricityApiOutcome::Ok(_) => Ok(ElectricityProbeStatus::Authenticated),
        ElectricityApiOutcome::SessionExpired => Ok(ElectricityProbeStatus::Expired),
        ElectricityApiOutcome::BusinessError(msg) => Ok(ElectricityProbeStatus::Error(msg)),
    }
}

/// 供账号校验与电费刷新共用的用电主接口探测。
pub async fn probe_electricity_session(state: &AppState) -> Result<ElectricityProbeStatus, String> {
    let cookies = state.vault.load_cookies("electricity")?;
    probe_electricity_cookies(state, &cookies).await
}

pub enum ElectricityProbeStatus {
    Unauthenticated,
    Authenticated,
    Expired,
    Error(String),
}

pub async fn refresh_electricity(state: &AppState) -> ApiResponse<ElectricityDetail> {
    refresh_electricity_with_progress(state, |_, _, _| {}).await
}

pub async fn refresh_electricity_with_progress<F>(
    state: &AppState,
    mut on_progress: F,
) -> ApiResponse<ElectricityDetail>
where
    F: FnMut(Option<u32>, Option<u32>, String),
{
    let version = state.sessions.lock().await.portal;
    let cookies = match state.vault.load_cookies("electricity") {
        Ok(c) if !c.is_empty() => c,
        Ok(_) => {
            return ApiResponse::unauthenticated(
                "尚未获取电费会话（PHPSESSID），请在个人中心智慧门户中授权或补充授权电费会话",
            );
        }
        Err(err) => return ApiResponse::internal_error(err),
    };

    on_progress(None, None, "正在获取宿舍用电明细…".to_string());

    let usage_resp = match state
        .http
        .post_form(
            electricity_api_url(),
            &cookies,
            &[("act", "查看用电"), ("page", "1"), ("bh", "")],
            Some(electricity_main_url()),
        )
        .await
    {
        Ok(r) => r,
        Err(err) => {
            return ApiResponse::internal_error(format!(
                "无法连接电费服务，请检查网络后重试：{}",
                err
            ));
        }
    };

    if usage_resp.status != 200 {
        return ApiResponse::internal_error(format!(
            "电费用电接口返回异常状态码 HTTP {}",
            usage_resp.status
        ));
    }

    let now = now_iso_shanghai();
    let parsed_usage = match parse_usage_response(&usage_resp.body, now) {
        Ok(ElectricityApiOutcome::Ok(data)) => data,
        Ok(ElectricityApiOutcome::SessionExpired) => {
            let session = state.sessions.lock().await;
            if session.portal != version {
                return ApiResponse::internal_error("账号已切换，已丢弃旧会话的结果");
            }
            let _ = account_service::update_portal_subsession(
                state,
                "electricity",
                AccountConnectionStatus::Expired,
                Some("电费服务返回 code=2001，会话已失效".to_string()),
                None,
            )
            .await;
            return ApiResponse::session_expired(
                "电费会话已失效（code=2001），请在个人中心重新授权",
            );
        }
        Ok(ElectricityApiOutcome::BusinessError(msg)) => {
            return ApiResponse::internal_error(msg);
        }
        Err(err) => return ApiResponse::internal_error(err),
    };

    on_progress(
        Some(0),
        None,
        "用电明细已获取，正在查询人民币充值记录…".to_string(),
    );

    // 采集独立的人民币充值记录（page=0 为当天，page>=1 为历史分页，最多翻 50 页）
    let mut pages = RechargePages::default();
    for page in 0..=MAX_RECHARGE_PAGES {
        let page_str = page.to_string();
        let resp = match state
            .http
            .post_form(
                electricity_api_url(),
                &cookies,
                &[("act", "查看更多记录"), ("page", page_str.as_str())],
                Some(electricity_main_url()),
            )
            .await
        {
            Ok(r) if r.status == 200 => r,
            _ => break,
        };

        match pages.push(page, &resp.body) {
            Ok(true) => break,
            Ok(false) => on_progress(
                Some(page + 1),
                None,
                format!(
                    "正在拉取充值记录（第 {} 页，已获取 {} 条）…",
                    page + 1,
                    pages.records.len()
                ),
            ),
            Err(ElectricityApiOutcome::SessionExpired) => {
                return ApiResponse::session_expired("充值会话已失效，已保留上次数据");
            }
            Err(_) => break,
        }
    }
    let Some(mut recharge_records) = pages.finish() else {
        return ApiResponse::internal_error("充值记录未取全，已保留上次完整电费数据，请重试");
    };

    recharge_records.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));

    let session = state.sessions.lock().await;
    if session.portal != version {
        return ApiResponse::internal_error("账号已切换，已丢弃旧会话的结果");
    }
    let prefs = repo::load_preferences(&state.db).await.ok().flatten();

    let mut detail = ElectricityDetail {
        summary: apply_preferences(parsed_usage.summary, prefs.as_ref()),
        usage_records: parsed_usage.usage_records,
        recharge_records,
    };

    if let Err(err) = repo::save_detail(&state.db, detail.clone()).await {
        return ApiResponse::internal_error(err);
    }

    hydrate_summary_prediction(&mut detail.summary, now_shanghai_ms());

    let _ = account_service::update_portal_subsession(
        state,
        "electricity",
        AccountConnectionStatus::Authenticated,
        None,
        None,
    )
    .await;

    ApiResponse::ok(
        detail,
        "电费数据同步成功（用电明细与人民币充值记录已更新）",
    )
}

pub async fn clear_cache(state: &AppState) -> Result<(), String> {
    repo::clear_cache(&state.db).await
}

#[derive(Default)]
struct RechargePages {
    records: Vec<ElectricityRechargeRecord>,
    seen_ids: HashSet<String>,
    complete: bool,
}

impl RechargePages {
    fn push(&mut self, page: u32, raw: &str) -> Result<bool, ElectricityApiOutcome<()>> {
        let items = match parse_recharge_page(raw) {
            Ok(ElectricityApiOutcome::Ok(items)) => items,
            Ok(ElectricityApiOutcome::SessionExpired) => {
                return Err(ElectricityApiOutcome::SessionExpired)
            }
            Ok(ElectricityApiOutcome::BusinessError(msg)) | Err(msg) => {
                return Err(ElectricityApiOutcome::BusinessError(msg));
            }
        };
        if items.is_empty() {
            // 第零页仅代表今天，即使为空也必须继续查询历史。
            self.complete = page > 0;
            return Ok(self.complete);
        }
        let before = self.records.len();
        for item in items {
            if self.seen_ids.insert(item.id.clone()) {
                self.records.push(item);
            }
        }
        if self.records.len() == before {
            return Err(ElectricityApiOutcome::BusinessError("充值分页重复".into()));
        }
        Ok(false)
    }

    fn finish(self) -> Option<Vec<ElectricityRechargeRecord>> {
        self.complete.then_some(self.records)
    }
}
