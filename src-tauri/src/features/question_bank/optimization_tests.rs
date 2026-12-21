use super::models::{
    DuplicateStrategy, ExamConfigInput, ExamTypeRule, FinalExamAnswer, ImportFormat,
    PracticeFilter, PracticeMode, StartPracticeInput, SubmitAnswerInput, UpdateBankInput,
    UpdateSessionCursorInput, UserAnswer,
};
use super::{parser, repository::*, srs};
use crate::shared::db::{Database, CURRENT_SCHEMA_VERSION};
use crate::shared::time::now_shanghai;
use chrono::Duration;
use rusqlite::{params, Connection};

fn build_jsonl_questions(count: usize) -> String {
    (1..=count)
        .map(|i| {
            format!(
                r#"{{"t":"single","c":"第1章","s":"基础","q":"测试题目编号 {i} 的正确答案是什么？","o":["选项一","选项二","选项三","选项四"],"a":"A","e":"解析 {i}"}}"#
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

async fn import_bank(db: &Database, name: &str, count: usize, exam_date: Option<String>) -> String {
    let raw = build_jsonl_questions(count);
    let parsed = parser::parse_import_payload(&raw, ImportFormat::Jsonl);
    assert_eq!(parsed.questions.len(), count);
    commit_import_questions(
        db,
        None,
        Some(name.into()),
        None,
        None,
        exam_date,
        None,
        None,
        parsed.questions,
        DuplicateStrategy::Skip,
        false,
        0,
    )
    .await
    .unwrap()
    .bank_id
}

#[test]
fn schema_v7_migrates_losslessly_to_v8() {
    let db_path = std::env::temp_dir().join(format!("{}.db", generate_id("legacy_v7")));
    let _ = std::fs::remove_file(&db_path);
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE qb_banks (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT,
                course_name TEXT,
                target_exam_date TEXT,
                shuffle_options_default INTEGER NOT NULL DEFAULT 0,
                wrong_auto_resolve_streak INTEGER NOT NULL DEFAULT 2,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                daily_new_limit INTEGER NOT NULL DEFAULT 20
            );
            INSERT INTO qb_banks (id, name, created_at, updated_at, daily_new_limit)
            VALUES ('bank_old', '既有题库', '2026-01-01T00:00:00+08:00', '2026-01-01T00:00:00+08:00', 15);
            PRAGMA user_version = 7;",
        )
        .unwrap();
    }

    let db = Database::open(db_path.clone()).unwrap();
    db.read_sync(|conn| {
        let ver: u32 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ver, CURRENT_SCHEMA_VERSION);
        let (name, limit, mode, buf): (String, i64, String, i64) = conn
            .query_row(
                "SELECT name, daily_new_limit, daily_plan_mode, exam_finish_buffer_days FROM qb_banks WHERE id = 'bank_old'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(name, "既有题库");
        assert_eq!(limit, 15);
        assert_eq!(mode, "auto");
        assert_eq!(buf, 1);
        Ok(())
    })
    .unwrap();
    drop(db);
    let _ = std::fs::remove_file(&db_path);
    let _ = std::fs::remove_file(db_path.with_extension("db-wal"));
    let _ = std::fs::remove_file(db_path.with_extension("db-shm"));
}

#[test]
fn global_bayesian_calibration_behaves_scientifically() {
    // 1. 少于 5 个有效延迟样本保持中性 1.0 且未启动校准
    let few: Vec<srs::CalibrationSample> = (0..4)
        .map(|_| srs::CalibrationSample {
            elapsed_minutes: 1440.0,
            expected_stability_minutes: 1440.0,
            outcome: 1.0,
            age_days: 1.0,
        })
        .collect();
    let res_few = srs::calibrate_global_recall_scale(&few);
    assert!(!res_few.active);
    assert_eq!(res_few.interval_scale, 1.0);
    assert_eq!(res_few.sample_count, 4);

    // 2. 精确匹配 80% 保持率时倍率应精准贴近 1.0
    let mut exact = Vec::new();
    for i in 0..20 {
        exact.push(srs::CalibrationSample {
            elapsed_minutes: 2880.0,
            expected_stability_minutes: 2880.0,
            outcome: if i < 16 { 1.0 } else { 0.0 },
            age_days: 2.0,
        });
    }
    let res_exact = srs::calibrate_global_recall_scale(&exact);
    assert!(res_exact.active);
    assert!((res_exact.interval_scale - 1.0).abs() < 0.01);
    assert_eq!(res_exact.observed_recall_pct, Some(80));

    // 3. 高保持率应平滑拉长复习间隔，且不超过上限 1.35
    let high: Vec<srs::CalibrationSample> = (0..25)
        .map(|i| srs::CalibrationSample {
            elapsed_minutes: 2880.0,
            expected_stability_minutes: 2880.0,
            outcome: 1.0,
            age_days: (i % 10) as f64,
        })
        .collect();
    let res_high = srs::calibrate_global_recall_scale(&high);
    assert!(res_high.active);
    assert!(res_high.interval_scale > 1.08);
    assert!(res_high.interval_scale <= 1.35);

    // 4. 低保持率应平滑缩短复习间隔，且不低于下限 0.70
    let low: Vec<srs::CalibrationSample> = (0..25)
        .map(|i| srs::CalibrationSample {
            elapsed_minutes: 2880.0,
            expected_stability_minutes: 2880.0,
            outcome: if i < 5 { 1.0 } else { 0.0 },
            age_days: (i % 10) as f64,
        })
        .collect();
    let res_low = srs::calibrate_global_recall_scale(&low);
    assert!(res_low.active);
    assert!(res_low.interval_scale < 0.90);
    assert!(res_low.interval_scale >= 0.70);
}

#[tokio::test]
async fn global_calibration_spans_all_banks_and_applies_globally() {
    let db = Database::open_in_memory().unwrap();
    let bank_a = import_bank(&db, "课程A", 12, None).await;
    let bank_b = import_bank(&db, "课程B", 5, None).await;

    let now = now_shanghai();
    let day_prev = (now - Duration::days(3)).format("%Y-%m-%dT10:00:00+08:00").to_string();
    let day_curr = (now - Duration::days(1)).format("%Y-%m-%dT10:00:00+08:00").to_string();
    let day_retry = (now - Duration::days(1)).format("%Y-%m-%dT10:05:00+08:00").to_string();

    // 在课程 A 跨 sequential / topic / ebbinghaus 写入 10 组全部记住的跨日正式复习（并混入同轮错题复测以验证被过滤）
    db.write_tx_sync(move |tx| {
        let mut stmt = tx
            .prepare("SELECT id FROM qb_questions WHERE bank_id = ?1 ORDER BY order_in_bank ASC LIMIT 10")
            .unwrap();
        let qids: Vec<String> = stmt
            .query_map([&bank_a], |r| r.get(0))
            .unwrap()
            .flatten()
            .collect();
        let modes = ["ebbinghaus", "sequential", "topic"];
        for (idx, qid) in qids.iter().enumerate() {
            let mode = modes[idx % modes.len()];
            tx.execute(
                "INSERT INTO qb_review_logs (bank_id, question_id, source_mode, rating, is_correct, answered_at, result, is_in_session_retry)
                 VALUES (?1, ?2, ?3, 3, 1, ?4, 'correct', 0)",
                params![bank_a, qid, mode, day_prev],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO qb_review_logs (bank_id, question_id, source_mode, rating, is_correct, answered_at, result, is_in_session_retry)
                 VALUES (?1, ?2, ?3, 3, 1, ?4, 'correct', 0)",
                params![bank_a, qid, mode, day_curr],
            )
            .unwrap();
            // 同轮复测答错不应污染校准样本
            tx.execute(
                "INSERT INTO qb_review_logs (bank_id, question_id, source_mode, rating, is_correct, answered_at, result, is_in_session_retry)
                 VALUES (?1, ?2, ?3, 1, 0, ?4, 'wrong', 1)",
                params![bank_a, qid, mode, day_retry],
            )
            .unwrap();
            tx.execute(
                "INSERT OR REPLACE INTO qb_question_states
                 (question_id, bank_id, attempts_count, correct_count, wrong_count, consecutive_correct, is_wrong, is_favorite, srs_stage, srs_ease, srs_interval_minutes, srs_due_at, last_answered_at)
                 VALUES (?1, ?2, 2, 2, 0, 2, 0, 0, 2, 2.5, 2880, ?3, ?4)",
                params![qid, bank_a, (now + Duration::days(2)).format("%Y-%m-%dT00:00:00+08:00").to_string(), day_curr],
            )
            .unwrap();
        }
        Ok(())
    })
    .unwrap();

    // 全局汇总分析（bank_id = None）与单库分析（课程 B）应共享同一个全局个性化校准结果
    let global = get_bank_memory_analytics(&db, None).await.unwrap().unwrap();
    assert_eq!(global.bank_id, None);
    assert_eq!(global.total_questions, 17);
    assert_eq!(global.learned_count, 10);
    assert_eq!(
        global.mastered_count,
        global.stage_distribution.medium_term + global.stage_distribution.long_term
    );
    assert!(global.calibration.active);
    assert_eq!(global.calibration.sample_count, 10);
    assert!(global.calibration.interval_scale > 1.05);

    let bank_b_analytics = get_bank_memory_analytics(&db, Some(bank_b.clone()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(bank_b_analytics.bank_id.as_deref(), Some(bank_b.as_str()));
    assert_eq!(
        bank_b_analytics.calibration.interval_scale,
        global.calibration.interval_scale
    );

    // 验证课程 B 处于第 3 阶的题目答对后，间隔受到全局倍率 (> 1.0) 拉长（标准 4 阶为 7 天，拉长后 > 7 天）
    let b_qid: String = db
        .read_sync({
            let bank_b = bank_b.clone();
            move |conn| {
                Ok(conn
                    .query_row(
                        "SELECT id FROM qb_questions WHERE bank_id = ?1 ORDER BY order_in_bank ASC LIMIT 1",
                        [&bank_b],
                        |r| r.get(0),
                    )
                    .unwrap())
            }
        })
        .unwrap();
    let b_qid_clone = b_qid.clone();
    let bank_b_clone = bank_b.clone();
    db.write_tx_sync(move |tx| {
        tx.execute(
            "INSERT OR REPLACE INTO qb_question_states
             (question_id, bank_id, attempts_count, correct_count, wrong_count, consecutive_correct, is_wrong, is_favorite, srs_stage, srs_ease, srs_interval_minutes, srs_due_at)
             VALUES (?1, ?2, 3, 3, 0, 3, 0, 0, 3, 2.5, 5760, ?3)",
            params![b_qid_clone, bank_b_clone, now.format("%Y-%m-%dT00:00:00+08:00").to_string()],
        )
        .unwrap();
        Ok(())
    })
    .unwrap();

    let session = start_or_resume_practice_session(
        &db,
        StartPracticeInput {
            bank_id: bank_b.clone(),
            mode: PracticeMode::Ebbinghaus,
            filter: None,
            force_new: Some(true),
            resume_session_id: None,
        },
    )
    .await
    .unwrap();
    let target_slot = session
        .slots
        .iter()
        .find(|s| s.question_id == b_qid)
        .unwrap();
    let res = submit_answer(
        &db,
        SubmitAnswerInput {
            session_id: session.id,
            slot_id: target_slot.id.clone(),
            enqueue_retry: Some(false),
            question_id: b_qid,
            source_mode: PracticeMode::Ebbinghaus,
            user_answer: UserAnswer::Single { choice: "A".into() },
        },
    )
    .await
    .unwrap();
    assert!(res.is_correct);
    assert!(
        res.state.srs_interval_minutes > 7 * 1440,
        "预期全局高保持率倍率拉长新题库第 4 阶间隔 (> 7 天)，实际为 {} 分钟",
        res.state.srs_interval_minutes
    );
}

#[tokio::test]
async fn daily_plan_supports_auto_buffer_custom_mode_and_overview_today_new() {
    let db = Database::open_in_memory().unwrap();
    let exam_date = (now_shanghai().date_naive() + Duration::days(6))
        .format("%Y-%m-%d")
        .to_string();
    let bank_id = import_bank(&db, "数据结构", 30, Some(exam_date)).await;

    // 默认 auto + buffer=1：30 题 / 6 天 = 5 题/天
    let overview = get_overview_summary(&db).await.unwrap();
    assert_eq!(overview.due_count, 0);
    assert_eq!(overview.today_new_remaining, 5);
    assert_eq!(overview.today_total_remaining, 5);

    // 考前预留 3 天冲刺：有效新学天数 = 6 - (3 - 1) = 4 天 -> ceil(30 / 4) = 8 题/天
    update_bank(
        &db,
        UpdateBankInput {
            bank_id: bank_id.clone(),
            name: None,
            description: None,
            course_name: None,
            target_exam_date: None,
            linked_exam: None,
            daily_new_limit: None,
            daily_plan_mode: Some("auto".into()),
            exam_finish_buffer_days: Some(3),
            shuffle_options_default: None,
            wrong_auto_resolve_streak: None,
        },
    )
    .await
    .unwrap();
    let detail_buf = get_bank_detail(&db, bank_id.clone()).await.unwrap().unwrap();
    assert_eq!(detail_buf.daily_study_plan.new_target, 8);
    assert_eq!(detail_buf.daily_study_plan.recommended_daily_new, Some(8));

    // 切换为 custom 并设置每日 12 题：即使有未来考期也遵循自定义 12 题
    update_bank(
        &db,
        UpdateBankInput {
            bank_id: bank_id.clone(),
            name: None,
            description: None,
            course_name: None,
            target_exam_date: None,
            linked_exam: None,
            daily_new_limit: Some(12),
            daily_plan_mode: Some("custom".into()),
            exam_finish_buffer_days: None,
            shuffle_options_default: None,
            wrong_auto_resolve_streak: None,
        },
    )
    .await
    .unwrap();
    let detail_custom = get_bank_detail(&db, bank_id).await.unwrap().unwrap();
    assert_eq!(detail_custom.daily_study_plan.daily_plan_mode, "custom");
    assert_eq!(detail_custom.daily_study_plan.new_target, 12);
    assert_eq!(detail_custom.daily_study_plan.new_remaining, 12);
    let overview_custom = get_overview_summary(&db).await.unwrap();
    assert_eq!(overview_custom.today_new_remaining, 12);
}

#[tokio::test]
async fn daily_extra_sequential_study_resumes_cleanly_on_halfway_exit() {
    let db = Database::open_in_memory().unwrap();
    let bank_id = import_bank(&db, "计算机网络", 10, None).await;
    update_bank(
        &db,
        UpdateBankInput {
            bank_id: bank_id.clone(),
            name: None,
            description: None,
            course_name: None,
            target_exam_date: None,
            linked_exam: None,
            daily_new_limit: Some(3),
            daily_plan_mode: Some("custom".into()),
            exam_finish_buffer_days: None,
            shuffle_options_default: None,
            wrong_auto_resolve_streak: None,
        },
    )
    .await
    .unwrap();

    // 1. 完成今日计划（前 3 题）并结束会话
    let daily = start_or_resume_practice_session(
        &db,
        StartPracticeInput {
            bank_id: bank_id.clone(),
            mode: PracticeMode::Ebbinghaus,
            filter: None,
            force_new: Some(false),
            resume_session_id: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(daily.slots.len(), 3);
    for slot in &daily.slots {
        submit_answer(
            &db,
            SubmitAnswerInput {
                session_id: daily.id.clone(),
                slot_id: slot.id.clone(),
                enqueue_retry: Some(false),
                question_id: slot.question_id.clone(),
                source_mode: PracticeMode::Ebbinghaus,
                user_answer: UserAnswer::Single { choice: "A".into() },
            },
        )
        .await
        .unwrap();
    }
    update_session_cursor(
        &db,
        UpdateSessionCursorInput {
            session_id: daily.id.clone(),
            slot_id: daily.slots.last().unwrap().id.clone(),
            mark_completed: Some(true),
        },
    )
    .await
    .unwrap();

    let detail = get_bank_detail(&db, bank_id.clone()).await.unwrap().unwrap();
    assert_eq!(detail.daily_study_plan.new_remaining, 0);
    assert_eq!(detail.daily_study_plan.unseen, 7);
    assert_eq!(detail.daily_study_plan.extra_batch_size, 3);

    // 2. 开启顺序加练（下一批 3 题：第 4、5、6 题）
    let extra = start_or_resume_practice_session(
        &db,
        StartPracticeInput {
            bank_id: bank_id.clone(),
            mode: PracticeMode::Ebbinghaus,
            filter: Some(PracticeFilter {
                extra_new_count: Some(3),
                ..Default::default()
            }),
            force_new: Some(true),
            resume_session_id: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(extra.slots.len(), 3);
    assert_eq!(extra.questions[0].order_in_bank, 4);
    assert_eq!(extra.questions[1].order_in_bank, 5);
    assert_eq!(extra.questions[2].order_in_bank, 6);

    // 3. 加练打一半退出（只答第 4 题，留第 5、6 题未答）
    submit_answer(
        &db,
        SubmitAnswerInput {
            session_id: extra.id.clone(),
            slot_id: extra.slots[0].id.clone(),
            enqueue_retry: Some(false),
            question_id: extra.slots[0].question_id.clone(),
            source_mode: PracticeMode::Ebbinghaus,
            user_answer: UserAnswer::Single { choice: "A".into() },
        },
    )
    .await
    .unwrap();
    update_session_cursor(
        &db,
        UpdateSessionCursorInput {
            session_id: extra.id.clone(),
            slot_id: extra.slots[1].id.clone(),
            mark_completed: Some(false),
        },
    )
    .await
    .unwrap();

    // 4. 中途在自由组合里把第 6 题刷掉了
    let q6_id = extra.slots[2].question_id.clone();
    let topic = start_or_resume_practice_session(
        &db,
        StartPracticeInput {
            bank_id: bank_id.clone(),
            mode: PracticeMode::Topic,
            filter: Some(PracticeFilter {
                custom_question_ids: Some(vec![q6_id.clone()]),
                ..Default::default()
            }),
            force_new: Some(true),
            resume_session_id: None,
        },
    )
    .await
    .unwrap();
    submit_answer(
        &db,
        SubmitAnswerInput {
            session_id: topic.id,
            slot_id: topic.slots[0].id.clone(),
            enqueue_retry: Some(false),
            question_id: q6_id.clone(),
            source_mode: PracticeMode::Topic,
            user_answer: UserAnswer::Single { choice: "A".into() },
        },
    )
    .await
    .unwrap();

    // 5. 恢复加练会话：第 4 题（已答）和第 5 题（未答）均保留，第 6 题（已在其他模式刷完）自动剔除！
    let resumed = start_or_resume_practice_session(
        &db,
        StartPracticeInput {
            bank_id: bank_id.clone(),
            mode: PracticeMode::Ebbinghaus,
            filter: None,
            force_new: Some(false),
            resume_session_id: Some(extra.id.clone()),
        },
    )
    .await
    .unwrap();
    assert!(resumed.resumed);
    assert_eq!(resumed.slots.len(), 2);
    assert_eq!(resumed.slots[0].question_id, extra.slots[0].question_id);
    assert!(resumed.slots[0].result.is_some());
    assert_eq!(resumed.slots[1].question_id, extra.slots[1].question_id);
    assert!(resumed.slots[1].result.is_none());
    assert_eq!(resumed.current_index, 1);
}

#[tokio::test]
async fn abandon_exam_deletes_in_progress_only_and_never_pollutes_states() {
    let db = Database::open_in_memory().unwrap();
    let bank_id = import_bank(&db, "操作系统", 6, None).await;

    let exam = start_exam(
        &db,
        ExamConfigInput {
            bank_id: bank_id.clone(),
            title: Some("中途放弃测试卷".into()),
            duration_minutes: 30,
            chapters: vec![],
            type_rules: vec![ExamTypeRule {
                type_label: "单选题".into(),
                count: 4,
                score_per_question: 2.0,
            }],
        },
    )
    .await
    .unwrap();
    assert_eq!(exam.summary.status, "in_progress");

    // 放弃未交卷模拟考应成功且完全不写入 qb_question_states / qb_review_logs
    assert!(abandon_exam(&db, exam.summary.id.clone()).await.unwrap());
    assert!(get_exam_detail(&db, exam.summary.id).await.unwrap().is_none());
    db.read_sync(|conn| {
        let state_cnt: i64 = conn
            .query_row("SELECT COUNT(*) FROM qb_question_states", [], |r| r.get(0))
            .unwrap();
        let log_cnt: i64 = conn
            .query_row("SELECT COUNT(*) FROM qb_review_logs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(state_cnt, 0);
        assert_eq!(log_cnt, 0);
        Ok(())
    })
    .unwrap();

    // 已交卷的模拟考禁止放弃
    let exam2 = start_exam(
        &db,
        ExamConfigInput {
            bank_id,
            title: Some("已交卷测试".into()),
            duration_minutes: 30,
            chapters: vec![],
            type_rules: vec![ExamTypeRule {
                type_label: "单选题".into(),
                count: 2,
                score_per_question: 5.0,
            }],
        },
    )
    .await
    .unwrap();
    let answers: Vec<FinalExamAnswer> = exam2
        .items
        .iter()
        .map(|item| FinalExamAnswer {
            question_id: item.question.id.clone(),
            user_answer: Some(UserAnswer::Single { choice: "A".into() }),
            is_flagged: false,
        })
        .collect();
    submit_exam(&db, exam2.summary.id.clone(), 60, answers)
        .await
        .unwrap();
    assert!(abandon_exam(&db, exam2.summary.id).await.is_err());
}
