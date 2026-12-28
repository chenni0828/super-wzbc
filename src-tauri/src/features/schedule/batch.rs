use super::*;
use crate::shared::db::portal_account_key;
use std::collections::BTreeSet;
type Term = (String, String);
#[derive(Default, Serialize)]
pub(crate) struct Batch {
    #[serde(skip)]
    pub version: u64,
    #[serde(skip)]
    auto: bool,
    #[serde(skip)]
    expand: bool,
    running: bool,
    done: usize,
    total: usize,
    added: usize,
    failures: Vec<(String, String, String)>,
    discovery: bool,
    #[serde(skip)]
    queue: Vec<Term>,
    #[serde(skip)]
    completed: Vec<Term>,
}
pub(super) fn valid_term(y: &str, t: &str) -> bool {
    y.len() == 4
        && y.bytes().all(|x| x.is_ascii_digit())
        && !y.starts_with('0')
        && matches!(t, "3" | "12" | "16")
}
pub(super) fn expired(status: u16, url: &str) -> bool {
    status == 901 || crate::shared::school::active_school_manifest().is_cas_redirect_url(url)
}

pub fn targets(current: &Term, html: &str) -> (Vec<Term>, bool) {
    let page = scraper::Html::parse_document(html);
    let selector =
        scraper::Selector::parse("select#xnm:not([disabled]) option:not([disabled])").unwrap();
    let mut years = BTreeSet::new();
    for option in page.select(&selector) {
        if option
            .ancestors()
            .filter_map(scraper::ElementRef::wrap)
            .any(|x| x.value().attr("disabled").is_some())
        {
            continue;
        }
        if let Some(y) = option
            .value()
            .attr("value")
            .map(str::trim)
            .filter(|y| valid_term(y, "3") && *y >= current.0.as_str())
        {
            years.insert(y.to_owned());
        }
    }
    let incomplete = years.is_empty();
    years.insert(current.0.clone());
    let mut list = vec![current.clone()];
    for y in years {
        for t in ["3", "12", "16"] {
            let term = (y.clone(), t.to_owned());
            if &term != current {
                list.push(term)
            }
        }
    }
    (list, incomplete)
}
pub async fn sync_from_jwxt(
    state: &AppState,
    input: Option<ScheduleSyncInput>,
) -> ApiResponse<ScheduleSnapshot> {
    start_batch(state, input, false).await
}

pub async fn start_batch(
    state: &AppState,
    input: Option<ScheduleSyncInput>,
    retry: bool,
) -> ApiResponse<ScheduleSnapshot> {
    let session = state.sessions.lock().await;
    let version = session.portal;
    let cookies = match state.vault.load_cookies("jwxt") {
        Ok(v) if !v.is_empty() => v,
        _ => return ApiResponse::unauthenticated("请先登录智慧门户"),
    };
    let account = match state.db.read(portal_account_key).await {
        Ok(Some(key)) => key,
        _ => return ApiResponse::unauthenticated("请先校验教务身份"),
    };
    let current = infer_term_by_date(today_shanghai());
    let mut first = current.clone();
    let mut discover = true;
    if let Some(input) = input {
        let y = input.academic_year.and_then(trim_non_empty);
        let t = input.term_code.and_then(trim_non_empty);
        if y.is_some() || t.is_some() {
            let settings = match repo::load_settings(&state.db).await {
                Ok(s) => s.unwrap_or_else(default_settings),
                Err(e) => return ApiResponse::internal_error(e),
            };
            first = (
                y.or(settings.academic_year).unwrap_or(first.0),
                t.or(settings.term_code).unwrap_or(first.1),
            );
            discover = false;
        }
    }
    if !valid_term(&first.0, &first.1) {
        return ApiResponse::validation_error("学年需为四位起始年，学期需为 3、12 或 16");
    }
    let mut batch = state.schedule.lock().await;
    if batch.version == version && batch.running {
        if discover && !batch.auto {
            batch.auto = true;
            batch.expand = true;
        }
        if !batch.queue.contains(&first)
            && !batch.completed.contains(&first)
            && !batch
                .failures
                .iter()
                .any(|(y, t, _)| (&first.0, &first.1) == (y, t))
        {
            batch.queue.push(first.clone());
            batch.total += 1;
        }
        drop(batch);
        let mut res = get_snapshot(state, Some(first)).await;
        res.message = "已合并到进行中的课表同步，请在课程清单查看进度".into();
        return res;
    }
    if retry {
        if batch.version != version || batch.queue.is_empty() && !batch.discovery {
            return ApiResponse::validation_error("没有待重试学期");
        }
        discover = batch.discovery;
        batch.running = true;
        batch.failures.clear();
        batch.done = batch.completed.len();
    } else {
        *batch = Batch {
            version,
            auto: discover,
            running: true,
            queue: vec![first],
            total: 1,
            ..Default::default()
        };
    }
    drop(batch);
    drop(session);
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let state = state.clone();
    tokio::spawn(async move {
        let mut reply = Some(sender);
        let mut failed = Vec::new();
        let mut stop = false;
        // 首项先返回。入口页只决定后续学年的范围。
        let mut lookup = discover;
        let mut initial = !retry;
        loop {
            let session = state.sessions.lock().await;
            if session.portal != version {
                break;
            }
            let mut b = state.schedule.lock().await;
            if b.expand {
                lookup = true;
                b.expand = false;
            }
            if stop || b.queue.is_empty() && (!lookup || initial) {
                b.queue.extend(failed);
                b.discovery |= lookup;
                b.running = false;
                if let Some(update) = &state.schedule_updated {
                    update(false);
                }
                if let Some(tx) = reply.take() {
                    let mut res = get_snapshot(&state, None).await;
                    if b.discovery {
                        res = ApiResponse::internal_error("未来学年范围仍待补查")
                    } else {
                        res.message = "未来学年范围已更新".into()
                    }
                    let _ = tx.send(res);
                }
                break;
            }
            if lookup && !initial {
                drop(b);
                drop(session);
                let index = state
                    .http
                    .get_text(&jwxt_schedule_index_url(), &cookies, None)
                    .await;
                let session = state.sessions.lock().await;
                if session.portal != version {
                    break;
                }
                let mut b = state.schedule.lock().await;
                let html = match &index {
                    Ok(r) if expired(r.status, &r.final_url) => {
                        let _ = account_service::update_portal_subsession(
                            &state,
                            "jwxt",
                            AccountConnectionStatus::Expired,
                            None,
                            None,
                        )
                        .await;
                        stop = true;
                        ""
                    }
                    Ok(r) if r.status == 429 => {
                        stop = true;
                        ""
                    }
                    Ok(r) if r.status == 200 => &r.body,
                    _ => "",
                };
                let (list, incomplete) = targets(&current, html);
                b.discovery = incomplete;
                for key in list {
                    if !b.completed.contains(&key)
                        && !failed.contains(&key)
                        && !b.queue.contains(&key)
                    {
                        b.queue.push(key);
                    }
                }
                b.total = b.done + b.queue.len();
                lookup = false;
                continue;
            }
            let key = b.queue[0].clone();
            let (y, t) = key.clone();
            drop(b);
            drop(session);
            let result = post_jwxt_schedule_query(&state, &cookies, &y, &t).await;
            let session = state.sessions.lock().await;
            if session.portal != version {
                break;
            }
            let mut logout = false;
            let saved = match result {
                Ok(JwxtFetchOutcome::Ok { parsed, .. }) => {
                    let account = account.clone();
                    let (year, term) = key.clone();
                    state
                        .db
                        .write_tx(move |tx| repo::merge_term(tx, &account, &year, &term, parsed))
                        .await
                }
                Ok(_) => {
                    stop = true;
                    logout = true;
                    let _ = account_service::update_portal_subsession(
                        &state,
                        "jwxt",
                        AccountConnectionStatus::Expired,
                        None,
                        None,
                    )
                    .await;
                    Err("教务会话已失效，请重新登录".into())
                }
                Err(e) => {
                    stop = e.contains("HTTP 429");
                    Err(e)
                }
            };
            let mut b = state.schedule.lock().await;
            b.queue.remove(0);
            b.done += 1;
            match saved {
                Ok(n) => {
                    if reply.is_some() {
                        let _ = account_service::update_portal_subsession(
                            &state,
                            "jwxt",
                            AccountConnectionStatus::Authenticated,
                            None,
                            None,
                        )
                        .await;
                    }
                    b.added += n;
                    b.completed.push(key);
                    if let Some(tx) = reply.take() {
                        let mut response = get_snapshot(&state, Some((y.clone(), t.clone()))).await;
                        response.message.push_str(&format!("，新增 {n} 条"));
                        if discover {
                            response.message.push_str("，其余学期后台查询中")
                        }
                        let _ = tx.send(response);
                    }
                }
                Err(e) => {
                    let unavailable =
                        e == crate::features::schedule::parser::JWXT_TERM_UNAVAILABLE_MSG;
                    let y_err = y.clone();
                    let t_err = t.clone();
                    let attempt_state = if logout {
                        "expired"
                    } else if unavailable {
                        "unavailable"
                    } else {
                        "failed"
                    };
                    let _ = state
                        .db
                        .write_tx(move |tx| repo::attempt(tx, &y_err, &t_err, attempt_state))
                        .await;
                    if unavailable {
                        b.completed.push(key);
                        if let Some(tx) = reply.take() {
                            let response = get_snapshot(&state, Some((y.clone(), t.clone()))).await;
                            let _ = tx.send(response);
                        }
                    } else {
                        failed.push(key);
                        b.failures.push((y.clone(), t.clone(), e.clone()));
                        if let Some(tx) = reply.take() {
                            let msg = format!("{} · {e}", format_term_display(&y, &t, None));
                            let _ = tx.send(if logout {
                                ApiResponse::session_expired(msg)
                            } else {
                                ApiResponse::internal_error(msg)
                            });
                        }
                    }
                }
            }
            if let Some(update) = &state.schedule_updated {
                let target = (y.clone(), t.clone());
                update(
                    state
                        .db
                        .read(repo::active_term_on_conn)
                        .await
                        .is_ok_and(|cur| cur == target),
                );
            }
            initial = false;
            drop(b);
            drop(session);
            if !stop {
                tokio::time::sleep(std::time::Duration::from_millis(350)).await;
            }
        }
        if let Some(tx) = reply {
            let _ = tx.send(ApiResponse::internal_error(
                "会话已切换或没有新增可查询学期",
            ));
        }
    });
    receiver
        .await
        .unwrap_or_else(|_| ApiResponse::internal_error("同步任务中断"))
}
