//! 浏览器本地计算。日程计算不需要题干和答案，题库更新使用独立入口，均不接收登录数据。
use crate::history::{
    apply_recorded_answers, timestamp, today_counts, StudyHistory,
};
use crate::model::{BankReplayConfig, LearningEvent, QuestionStateView};
use crate::replay::replay_with_snapshots;
use crate::review_plan::review_plan;
use crate::srs::days_until_exam_date;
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
        // MCP 只保存各题库每日数量变化，不暴露题号或单题记忆状态。
        "reviewTimeline" => {
            let mut groups = HashMap::<String, Vec<Question>>::new();
            for q in req.questions {
                if q.state.attempts_count > 0 {
                    groups.entry(q.bank_id.clone()).or_default().push(q);
                }
            }
            let mut output = HashMap::new();
            for bank in req.banks {
                let id = bank.config.bank_id;
                let items = groups.remove(&id).unwrap_or_default();
                let exam = bank.config.target_exam_date.as_deref();
                let mut natural = std::collections::BTreeMap::new();
                for q in &items {
                    if let Some(day) = q.state.srs_due_at.as_deref().and_then(crate::srs::review_date) {
                        *natural.entry(day.max(today)).or_insert(0usize) += 1;
                    }
                }
                let mut changes = Vec::new();
                let mut count = 0;
                let mut at = now;
                loop {
                    let day = at.date_naive();
                    let plan = review_plan(
                        items.iter().map(|q| (q.id.as_str(), &q.state)), exam, at,
                    );
                    if changes.is_empty() || count != plan.due_ids.len() {
                        count = plan.due_ids.len();
                        changes.push((day.to_string(), count));
                    }
                    // 无考前调整时，未来只需按自然到期日累加。
                    if plan.adjusted.is_empty() {
                        for (d, n) in natural {
                            if d > day {
                                count += n;
                                changes.push((d.to_string(), count));
                            }
                        }
                        break;
                    }
                    // 第二天起负荷固定，仅在有题到期或考试结束时重新计算。
                    let next = if day == today {
                        day.succ_opt()
                    } else {
                        plan.adjusted.values().copied().chain(natural.keys().copied())
                            .chain(exam.and_then(crate::srs::review_date).and_then(|d| d.succ_opt()))
                            .filter(|d| *d > day).min()
                    };
                    let Some(next) = next else { break };
                    at += next - day;
                }
                output.insert(id, changes);
            }
            Ok(json!(output))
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
                let reviews = review_plan(
                    items.iter().map(|q| (q.id.as_str(), &q.state)),
                    bank.config.target_exam_date.as_deref(),
                    now,
                );
                let unseen = items.iter().filter(|q| q.state.attempts_count == 0).count() as u32;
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
                    reviews.due_ids.len() as u32,
                    reviews.overdue,
                    reviews.tomorrow,
                    unseen,
                    new_count,
                    bank.daily_new_limit,
                    &bank.daily_plan_mode,
                    bank.exam_finish_buffer_days,
                    left,
                );
                output.insert(
                    id,
                    json!({"plan": plan, "answeredToday": answered, "daysUntilExam": left,
                        "dueIds": reviews.due_ids,
                        "adjusted": reviews.adjusted.into_iter().map(|(qid, d)|
                            (qid, format!("{d}T00:00:00+08:00"))).collect::<HashMap<_, _>>()}),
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
            let mut grouped = HashMap::<String, Vec<&mut Question>>::new();
            for question in &mut req.questions {
                grouped.entry(question.bank_id.clone()).or_default().push(question);
            }
            for (bank_id, rows) in grouped {
                let Some(exam) = banks.get(bank_id.as_str()).and_then(|b| b.target_exam_date.as_deref()) else { continue };
                let plan = review_plan(rows.iter().map(|q| (q.id.as_str(), &q.state)), Some(exam), now);
                for q in rows {
                    plan.project(&q.id, &mut q.state, today);
                }
            }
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
pub extern "C" fn qb_grade() -> usize {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Input {
        question_type: crate::model::QuestionType,
        answer: crate::model::QuestionAnswer,
        user_answer: crate::model::UserAnswer,
    }
    BUFFER.with_borrow_mut(|bytes| {
        let result = serde_json::from_slice::<Input>(bytes)
            .map_err(|e| format!("答案格式无效：{e}"))
            .map(|input| crate::parser::grade_objective_answer(
                input.question_type, &input.answer, &input.user_answer,
            ));
        bytes.clear();
        serde_json::to_writer(&mut *bytes, &result).expect("serializable grade");
        bytes.len()
    })
}

#[no_mangle]
pub extern "C" fn qb_plan_official() -> usize {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Input {
        bank_id: String,
        installed: Vec<crate::official_update::InstalledQuestion>,
        incoming: Vec<crate::model::DraftQuestion>,
    }
    BUFFER.with_borrow_mut(|bytes| {
        let result = serde_json::from_slice::<Input>(bytes)
            .map_err(|e| format!("题库更新数据格式无效：{e}"))
            .and_then(|input| crate::official_update::plan_update(&input.bank_id, input.installed, &input.incoming));
        bytes.clear();
        serde_json::to_writer(&mut *bytes, &result).expect("serializable update plan");
        bytes.len()
    })
}

#[no_mangle]
pub extern "C" fn qb_output() -> *const u8 {
    BUFFER.with_borrow(|bytes| bytes.as_ptr())
}
