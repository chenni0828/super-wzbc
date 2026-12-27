//! 浏览器轻量适配。只有日程输入和计算结果进出 WASM，不传题干、答案或登录数据。
use crate::history::{
    apply_recorded_answers, reschedule_first, timestamp, today_counts, StudyHistory,
};
use crate::model::{BankReplayConfig, LearningEvent, QuestionStateView};
use crate::replay::replay_with_snapshots;
use crate::srs::{days_until_exam_date, review_date};
use crate::study::{daily_plan, memory_analytics};
use serde::Deserialize;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Bank {
    #[serde(flatten)]
    config: BankReplayConfig,
    daily_new_limit: u32,
    daily_plan_mode: String,
    exam_finish_buffer_days: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Question {
    id: String,
    bank_id: String,
    state: QuestionStateView,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    op: String,
    now: String,
    bank_id: Option<String>,
    #[serde(default)]
    event_ids: Vec<String>,
    banks: Vec<Bank>,
    events: Vec<LearningEvent>,
    #[serde(default)]
    questions: Vec<Question>,
}

fn calculate(mut req: Request) -> Result<Value, String> {
    let now = timestamp(&req.now).ok_or("学习时间无效")?;
    let today = now.date_naive();
    let banks: HashMap<_, _> = req
        .banks
        .iter()
        .map(|b| (b.config.bank_id.as_str(), &b.config))
        .collect();
    match req.op.as_str() {
        "apply" => {
            let first = req.questions.first().ok_or("缺少原题状态")?;
            let bank = banks
                .get(first.bank_id.as_str())
                .ok_or("找不到作答所属题库")?;
            let count = req.questions.len();
            if req.event_ids.len() != count
                || req.questions.iter().any(|q| q.bank_id != bank.bank_id)
            {
                return Err("提交的作答不属于同一份练习".into());
            }
            let pending: HashMap<_, _> = req
                .event_ids
                .into_iter()
                .zip(req.questions.into_iter().map(|q| (q.id, q.state)))
                .collect();
            if pending.len() != count {
                return Err("作答编号重复".into());
            }
            Ok(json!(apply_recorded_answers(
                &req.events,
                now,
                &bank.bank_id,
                bank.target_exam_date.as_deref(),
                bank.wrong_auto_resolve_streak,
                pending
            )?))
        }
        "replay" => {
            let configs = req
                .banks
                .into_iter()
                .map(|b| (b.config.bank_id.clone(), b.config))
                .collect();
            let snapshots = req
                .questions
                .into_iter()
                .map(|q| (q.id, (q.bank_id, q.state)))
                .collect();
            Ok(json!(replay_with_snapshots(
                &req.events,
                &configs,
                &req.now,
                snapshots
            )))
        }
        "migrate" => {
            let history = StudyHistory::new(&req.events, now);
            let first = history.first_reviews();
            let mut changed = HashMap::new();
            for q in &mut req.questions {
                let Some(bank) = banks.get(q.bank_id.as_str()) else {
                    continue;
                };
                if reschedule_first(
                    &mut q.state,
                    first.get(q.id.as_str()).copied(),
                    bank.target_exam_date.as_deref(),
                ) {
                    q.state.is_due = q
                        .state
                        .srs_due_at
                        .as_deref()
                        .and_then(review_date)
                        .is_some_and(|d| d <= today);
                    changed.insert(&q.id, &q.state);
                }
            }
            Ok(json!(changed))
        }
        "plans" => {
            let mut output = HashMap::new();
            let mut events = HashMap::<String, Vec<LearningEvent>>::new();
            for ev in req.events {
                events.entry(ev.bank_id.clone()).or_default().push(ev);
            }
            let mut questions = HashMap::<String, Vec<Question>>::new();
            for q in req.questions {
                questions.entry(q.bank_id.clone()).or_default().push(q);
            }
            for bank in req.banks {
                let id = bank.config.bank_id;
                let items = questions.remove(&id).unwrap_or_default();
                let mut due = 0;
                let mut overdue = 0;
                let mut tomorrow = 0;
                let mut unseen = 0;
                for q in &items {
                    if q.state.attempts_count == 0 {
                        unseen += 1;
                    }
                    if let Some(date) = q.state.srs_due_at.as_deref().and_then(review_date) {
                        let delta = (date - today).num_days();
                        if delta <= 0 {
                            due += 1;
                        }
                        if delta < 0 {
                            overdue += 1;
                        }
                        if delta == 1 {
                            tomorrow += 1;
                        }
                    }
                }
                let (new_count, answered) = today_counts(
                    &events.remove(&id).unwrap_or_default(),
                    items.iter().map(|q| {
                        (
                            q.id.as_str(),
                            q.state.attempts_count,
                            q.state.last_answered_at.as_deref(),
                        )
                    }),
                    today,
                );
                let left = days_until_exam_date(bank.config.target_exam_date.as_deref(), now);
                let plan = daily_plan(
                    due,
                    overdue,
                    tomorrow,
                    unseen,
                    new_count,
                    bank.daily_new_limit,
                    &bank.daily_plan_mode,
                    bank.exam_finish_buffer_days,
                    left,
                );
                output.insert(
                    id,
                    json!({"plan": plan, "answeredToday": answered, "daysUntilExam": left}),
                );
            }
            Ok(json!(output))
        }
        "analytics" => {
            let history = StudyHistory::new(&req.events, now);
            let target = req
                .bank_id
                .as_deref()
                .and_then(|id| banks.get(id))
                .and_then(|b| b.target_exam_date.clone());
            let left = if req.bank_id.is_some() {
                days_until_exam_date(target.as_deref(), now)
            } else {
                banks
                    .values()
                    .filter_map(|b| days_until_exam_date(b.target_exam_date.as_deref(), now))
                    .filter(|days| *days >= 0)
                    .min()
            };
            let items = req
                .questions
                .iter()
                .filter(|q| req.bank_id.as_ref().is_none_or(|id| *id == q.bank_id))
                .map(|q| (q.id.as_str(), &q.state))
                .collect::<Vec<_>>();
            Ok(json!(memory_analytics(
                &history,
                items.iter().copied(),
                items.len() as u32,
                req.bank_id,
                target,
                left,
                now
            )))
        }
        _ => Err("不支持的题库计算".into()),
    }
}

// 一次同步调用使用一个 WASM 实例私有缓冲区。调用方先写入 UTF-8，计算后立即复制输出。
// Rust 管理分配、扩容和释放，宿主无需传入指针或额外安装 wasm-bindgen CLI。
thread_local! {
    static BUFFER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn qb_prepare(length: usize) -> *mut u8 {
    BUFFER.with_borrow_mut(|bytes| {
        bytes.resize(length, 0);
        bytes.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn qb_run() -> usize {
    BUFFER.with_borrow_mut(|bytes| {
        let result = serde_json::from_slice::<Request>(bytes)
            .map_err(|e| format!("学习记录格式无效：{e}"))
            .and_then(calculate);
        bytes.clear();
        serde_json::to_writer(&mut *bytes, &result).expect("serializable study result");
        bytes.len()
    })
}

#[no_mangle]
pub extern "C" fn qb_output() -> *const u8 {
    BUFFER.with_borrow(|bytes| bytes.as_ptr())
}
