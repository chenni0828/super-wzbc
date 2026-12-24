use super::*;
use crate::features::question_bank::models::FinalExamAnswer;

/// 生成模拟考试试卷（按题型规则与可选章节随机组卷）。
pub async fn start_exam(
    db: &Database,
    input: ExamConfigInput,
) -> Result<ExamSessionDetail, String> {
    let now_iso = now_iso_shanghai();
    db.write_tx(move |tx| {
        let space = active_owner_space_id(tx)?;
        let device_id = local_device_id(tx)?;
        let bank_name: String = tx
            .query_row(
                "SELECT name FROM qb_banks WHERE id = ?1 AND owner_space_id = ?2 AND deleted_at IS NULL",
                params![&input.bank_id, &space],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("查询题库名称失败：{}", e))?
            .ok_or_else(|| "题库不存在".to_string())?;

        let mut picked: Vec<(String, f64)> = Vec::new();
        let mut total_score = 0.0f64;

        for rule in &input.type_rules {
            if rule.count == 0 {
                continue;
            }
            let score = if rule.score_per_question > 0.0 {
                rule.score_per_question
            } else {
                1.0
            };

            let mut sql = String::from(
                "SELECT id FROM qb_questions WHERE bank_id = ?1 AND type_label = ?2
                 AND owner_space_id = ?3 AND deleted_at IS NULL",
            );
            let mut bind_values: Vec<rusqlite::types::Value> = vec![
                input.bank_id.clone().into(),
                rule.type_label.trim().to_string().into(),
                space.clone().into(),
            ];
            if !input.chapters.is_empty() {
                let mut clauses = Vec::new();
                for ch in &input.chapters {
                    if ch == "未分章" {
                        clauses.push("chapter = ''".to_string());
                    } else {
                        bind_values.push(ch.clone().into());
                        clauses.push(format!("chapter = ?{}", bind_values.len()));
                    }
                }
                sql.push_str(&format!(" AND ({})", clauses.join(" OR ")));
            }

            let mut stmt = tx
                .prepare(&sql)
                .map_err(|e| format!("准备模拟考抽题失败：{}", e))?;
            let mut pool: Vec<String> = stmt
                .query_map(rusqlite::params_from_iter(bind_values.iter()), |row| {
                    row.get(0)
                })
                .map_err(|e| format!("读取模拟考候选池失败：{}", e))?
                .flatten()
                .collect();

            shuffle_in_place(&mut pool, picked.len() as u64 + 77);
            pool.truncate(rule.count);
            for qid in pool {
                total_score += score;
                picked.push((qid, score));
            }
        }

        if picked.is_empty() {
            return Err("当前组卷条件下没有可抽取的题目，请调整题型数量或章节范围".to_string());
        }

        let exam_id = generate_id("exam");
        let title = input
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("{} · 模拟考试", bank_name));
        let duration = input.duration_minutes.clamp(5, 300);
        let config_json =
            serde_json::to_string(&input).unwrap_or_else(|_| "{}".to_string());

        tx.execute(
            "INSERT INTO qb_exam_sessions (
                id, owner_space_id, bank_id, title, duration_minutes, total_score, earned_score,
                config_json, status, started_at, submitted_at, elapsed_seconds,
                writer_device_id, revision, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, 'in_progress', ?8, NULL, 0, ?9, 1, ?8)",
            params![
                &exam_id,
                &space,
                &input.bank_id,
                &title,
                duration as i64,
                total_score,
                config_json,
                &now_iso,
                &device_id,
            ],
        )
        .map_err(|e| format!("创建模拟考试会话失败：{}", e))?;

        for (idx, (qid, score)) in picked.iter().enumerate() {
            tx.execute(
                "INSERT INTO qb_exam_items (
                    exam_id, question_id, item_order, max_score, grading_revision,
                    question_type, chapter, section, order_in_bank, stem, options_json,
                    answer_json, explanation, created_at, updated_at, type_label)
                 SELECT ?1, id, ?3, ?4, grading_revision, question_type, chapter, section,
                        order_in_bank,stem,options_json,answer_json,explanation,created_at,updated_at,type_label
                 FROM qb_questions WHERE id=?2",
                params![&exam_id, qid, idx as i64, *score],
            )
            .map_err(|e| format!("写入模拟考试题目明细失败：{}", e))?;
        }

        load_exam_detail_on_conn(tx, &exam_id, &now_iso)?
            .ok_or_else(|| "创建后读取模拟考详情失败".to_string())
    })
    .await
}

fn exam_status(conn: &Connection, exam_id: &str) -> Result<String, String> {
    conn.query_row(
        "SELECT e.status FROM qb_exam_sessions e JOIN qb_banks b ON b.id = e.bank_id
         WHERE e.id = ?1 AND e.owner_space_id = ?2 AND b.owner_space_id = ?2
           AND e.deleted_at IS NULL AND b.deleted_at IS NULL",
        params![exam_id, active_owner_space_id(conn)?],
        |row| row.get(0),
    )
    .optional()
    .map_err(|e| format!("查询模拟考状态失败：{e}"))?
    .ok_or_else(|| "未找到该模拟考试记录".to_string())
}

/// 实时保存模拟考试单题作答、疑难标记与已用时间。
pub async fn save_exam_answer(
    db: &Database,
    input: SaveExamAnswerInput,
) -> Result<(), String> {
    db.write_tx(move |tx| {
        if exam_status(tx, &input.exam_id)? != "in_progress" {
            return Err("试卷已交卷".into());
        }
        let active: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM qb_exam_items WHERE exam_id=?1 AND question_id=?2)",
            params![input.exam_id, input.question_id], |r| r.get(0),
        ).map_err(|e| e.to_string())?;
        if !active { return Err("试卷已交卷或题目不存在".into()); }
        if let Some(ans) = input.user_answer {
            let ans_json = serde_json::to_string(&ans)
                .map_err(|e| format!("序列化模拟考答案失败：{}", e))?;
            tx.execute(
                "UPDATE qb_exam_items SET user_answer_json = ?1 WHERE exam_id = ?2 AND question_id = ?3",
                params![ans_json, &input.exam_id, &input.question_id],
            )
            .map_err(|e| format!("保存模拟考单题答案失败：{}", e))?;
        }
        if let Some(flagged) = input.is_flagged {
            tx.execute(
                "UPDATE qb_exam_items SET is_flagged = ?1 WHERE exam_id = ?2 AND question_id = ?3",
                params![if flagged { 1 } else { 0 }, &input.exam_id, &input.question_id],
            )
            .map_err(|e| format!("保存疑难标记失败：{}", e))?;
        }
        if let Some(elapsed) = input.elapsed_seconds {
            tx.execute(
                "UPDATE qb_exam_sessions SET elapsed_seconds = MAX(elapsed_seconds, ?1) WHERE id = ?2",
                params![elapsed.max(0), &input.exam_id],
            )
            .map_err(|e| format!("保存模拟考已用时间失败：{}", e))?;
        }
        Ok(())
    })
    .await
}

/// 交卷并即时判分全部客观题；若含简答/计算题则进入待自评阶段，否则直接出成绩单。
pub async fn submit_exam(
    db: &Database,
    exam_id: String,
    elapsed_seconds: i64,
    answers: Vec<FinalExamAnswer>,
) -> Result<ExamSessionDetail, String> {
    let now = now_shanghai();
    let now_iso = now.format("%Y-%m-%dT%H:%M:%S+08:00").to_string();

    db.write_tx(move |tx| {
        if exam_status(tx, &exam_id)? != "in_progress" {
            return load_exam_detail_on_conn(tx, &exam_id, &now_iso)?
                .ok_or_else(|| "找不到试卷".to_string());
        }
        // 主键保证题目唯一，逐行更新还会校验题目归属。出错时整笔事务回滚。
        let count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM qb_exam_items WHERE exam_id=?1", [&exam_id], |r| r.get(0)
        ).map_err(|e| e.to_string())?;
        let mut seen = HashSet::new();
        if count == 0
            || answers.len() as i64 != count
            || answers.iter().any(|a| !seen.insert(a.question_id.as_str()))
        {
            return Err("请为每道题提交一次作答状态".into());
        }
        for item in answers {
            let answer = item
                .user_answer
                .map(|a| serde_json::to_string(&a))
                .transpose()
                .map_err(|e| e.to_string())?;
            let changed = tx.execute(
                "UPDATE qb_exam_items SET user_answer_json=?1, is_flagged=?2
                 WHERE exam_id=?3 AND question_id=?4",
                params![answer, item.is_flagged, exam_id, item.question_id],
            ).map_err(|e| e.to_string())?;
            if changed != 1 {
                return Err("题目不属于当前试卷".into());
            }
        }
        let Some(detail) = load_exam_detail_on_conn(tx, &exam_id, &now_iso)? else {
            return Err("模拟考试记录不存在".to_string());
        };
        let (target_exam_date, streak_threshold): (Option<String>, u32) = tx
            .query_row(
                "SELECT target_exam_date, wrong_auto_resolve_streak FROM qb_banks WHERE id = ?1",
                [&detail.summary.bank_id],
                |row| Ok((row.get(0)?, row.get::<_, i64>(1)?.max(1) as u32)),
            )
            .unwrap_or((None, 2));

        let mut objective_earned = 0.0f64;
        let mut has_subjective = false;

        for item in &detail.items {
            if item.question.question_type.is_objective() {
                let is_correct = item
                    .user_answer
                    .as_ref()
                    .and_then(|ua| {
                        grade_objective_answer(
                            item.question.question_type,
                            &item.question.answer,
                            ua,
                        )
                    })
                    .unwrap_or(false);
                let earned = if is_correct { item.max_score } else { 0.0 };
                objective_earned += earned;

                tx.execute(
                    "UPDATE qb_exam_items SET is_correct = ?1, earned_score = ?2
                     WHERE exam_id = ?3 AND question_id = ?4",
                    params![
                        if is_correct { 1 } else { 0 },
                        earned,
                        &exam_id,
                        &item.question.id
                    ],
                )
                .map_err(|e| format!("保存客观题判分失败：{}", e))?;

                apply_exam_outcome_to_state(
                    tx,
                    &exam_id,
                    &detail.summary.bank_id,
                    &item.question.id,
                    is_correct,
                    streak_threshold,
                    target_exam_date.as_deref(),
                    now,
                    &now_iso,
                )?;
            } else {
                has_subjective = true;
            }
        }

        let next_status = if has_subjective {
            "pending_self_grade"
        } else {
            "completed"
        };
        let earned_opt = if has_subjective {
            None
        } else {
            Some((objective_earned * 100.0).round() / 100.0)
        };
        let final_elapsed = elapsed_seconds
            .max(detail.summary.elapsed_seconds);

        tx.execute(
            "UPDATE qb_exam_sessions
             SET status = ?1, earned_score = ?2, submitted_at = ?3, elapsed_seconds = ?4
             WHERE id = ?5",
            params![next_status, earned_opt, &now_iso, final_elapsed, &exam_id],
        )
        .map_err(|e| format!("更新模拟考交卷状态失败：{}", e))?;

        load_exam_detail_on_conn(tx, &exam_id, &now_iso)?
            .ok_or_else(|| "交卷后读取成绩单失败".to_string())
    })
    .await
}

/// 完成模拟考试主观题逐题自评给分并生成最终成绩单。
pub async fn grade_exam_subjective(
    db: &Database,
    input: GradeExamSubjectiveInput,
) -> Result<ExamSessionDetail, String> {
    let now = now_shanghai();
    let now_iso = now.format("%Y-%m-%dT%H:%M:%S+08:00").to_string();

    db.write_tx(move |tx| {
        let Some(detail) = load_exam_detail_on_conn(tx, &input.exam_id, &now_iso)? else {
            return Err("模拟考试记录不存在".to_string());
        };
        if detail.summary.status == "completed" { return Ok(detail); }
        let mut pending: std::collections::HashSet<_> = detail.items.iter()
            .filter(|i| !i.question.question_type.is_objective() && i.earned_score.is_none())
            .map(|i| i.question.id.as_str()).collect();
        if detail.summary.status != "pending_self_grade"
            || input.grades.iter().any(|g| !pending.remove(g.question_id.as_str()))
            || !pending.is_empty() {
            return Err("请为每道主观题打分一次".into());
        }
        let (target_exam_date, streak_threshold): (Option<String>, u32) = tx
            .query_row(
                "SELECT target_exam_date, wrong_auto_resolve_streak FROM qb_banks WHERE id = ?1",
                [&detail.summary.bank_id],
                |row| Ok((row.get(0)?, row.get::<_, i64>(1)?.max(1) as u32)),
            )
            .unwrap_or((None, 2));

        let max_score_map: HashMap<&str, f64> = detail
            .items
            .iter()
            .map(|i| (i.question.id.as_str(), i.max_score))
            .collect();

        for g in &input.grades {
            let max_s = max_score_map
                .get(g.question_id.as_str())
                .copied()
                .unwrap_or(10.0);
            let clamped = g.earned_score.clamp(0.0, max_s);
            let pass_by_score = clamped >= max_s * 0.6;
            let should_add_wrong = g.add_to_wrong.unwrap_or(!pass_by_score);
            let is_correct = !should_add_wrong && pass_by_score;

            tx.execute(
                "UPDATE qb_exam_items SET earned_score = ?1, is_correct = ?2
                 WHERE exam_id = ?3 AND question_id = ?4",
                params![
                    (clamped * 100.0).round() / 100.0,
                    if is_correct { 1 } else { 0 },
                    &input.exam_id,
                    &g.question_id
                ],
            )
            .map_err(|e| format!("保存主观题自评分数失败：{}", e))?;

            apply_exam_outcome_to_state(
                tx,
                &input.exam_id,
                &detail.summary.bank_id,
                &g.question_id,
                is_correct,
                streak_threshold,
                target_exam_date.as_deref(),
                now,
                &now_iso,
            )?;
        }

        let total_earned: f64 = tx
            .query_row(
                "SELECT COALESCE(SUM(COALESCE(earned_score, 0.0)), 0.0) FROM qb_exam_items WHERE exam_id = ?1",
                [&input.exam_id],
                |row| row.get(0),
            )
            .unwrap_or(0.0);

        tx.execute(
            "UPDATE qb_exam_sessions SET status = 'completed', earned_score = ?1 WHERE id = ?2",
            params![(total_earned * 100.0).round() / 100.0, &input.exam_id],
        )
        .map_err(|e| format!("更新模拟考最终成绩失败：{}", e))?;

        load_exam_detail_on_conn(tx, &input.exam_id, &now_iso)?
            .ok_or_else(|| "自评后读取成绩单失败".to_string())
    })
    .await
}

fn apply_exam_outcome_to_state(
    tx: &Transaction<'_>,
    exam_id: &str,
    bank_id: &str,
    question_id: &str,
    is_correct: bool,
    streak_threshold: u32,
    target_exam_date: Option<&str>,
    now: chrono::DateTime<chrono::FixedOffset>,
    now_iso: &str,
) -> Result<(), String> {
    if !tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM qb_questions q JOIN qb_exam_items i
                ON i.question_id=q.id AND i.grading_revision=q.grading_revision
                WHERE q.id=?1 AND q.bank_id=?2 AND i.exam_id=?3
                  AND q.owner_space_id=?4 AND q.deleted_at IS NULL)",
            params![question_id, bank_id, exam_id, active_owner_space_id(tx)?],
            |r| r.get::<_, bool>(0),
        )
        .map_err(|e| e.to_string())?
    {
        return Ok(());
    }
    ensure_question_state_row(tx, question_id, bank_id)?;
    let prev = load_question_state_on_conn(tx, question_id, now_iso)?;
    let rating: u8 = if is_correct { 3 } else { 1 };
    let recall_scale = global_recall_calibration(tx, now).interval_scale;
    let outcome = schedule_review_with_recall(
        SrsSnapshot {
            stage: prev.srs_stage,
            ease: prev.srs_ease,
            interval_minutes: prev.srs_interval_minutes,
            consecutive_correct: prev.consecutive_correct,
            is_wrong: prev.is_wrong,
        },
        rating,
        streak_threshold,
        target_exam_date,
        now,
        recall_scale,
    );
    let wrong_reason = if !outcome.is_wrong {
        None
    } else if is_correct {
        prev.wrong_reason.or(Some(WrongReason::Wrong))
    } else {
        Some(WrongReason::Wrong)
    };
    tx.execute(
        "UPDATE qb_question_states
         SET attempts_count = attempts_count + 1,
             correct_count = correct_count + ?1,
             wrong_count = wrong_count + ?2,
             consecutive_correct = ?3,
             is_wrong = ?4,
             last_result = ?5,
             last_answered_at = ?6,
             srs_stage = ?7,
             srs_ease = ?8,
             srs_interval_minutes = ?9,
             srs_due_at = ?10,
             wrong_reason = ?11
         WHERE question_id = ?12",
        params![
            if is_correct { 1 } else { 0 },
            if is_correct { 0 } else { 1 },
            outcome.consecutive_correct as i64,
            if outcome.is_wrong { 1 } else { 0 },
            if is_correct { "correct" } else { "wrong" },
            now_iso,
            outcome.next_stage as i64,
            outcome.next_ease,
            outcome.interval_minutes,
            &outcome.due_at_iso,
            wrong_reason.map(WrongReason::as_db_str),
            question_id
        ],
    )
    .map_err(|e| format!("同步模拟考错题与记忆状态失败：{}", e))?;

    let space = active_owner_space_id(tx)?;
    let result_str = if is_correct { "correct" } else { "wrong" };
    let event_id = append_learning_event_on_tx(
        tx,
        bank_id,
        question_id,
        "answer",
        None,
        Some("exam"),
        Some(rating),
        Some(result_str),
        None,
        now_iso,
    )?;
    tx.execute(
        "INSERT INTO qb_review_logs (
             owner_space_id, bank_id, question_id, source_mode, rating, is_correct,
             answered_at, result, learning_event_id
         ) VALUES (?1, ?2, ?3, 'exam', ?4, ?5, ?6, ?7, ?8)",
        params![
            space,
            bank_id,
            question_id,
            rating as i64,
            if is_correct { 1 } else { 0 },
            now_iso,
            result_str,
            event_id,
        ],
    )
    .map_err(|e| format!("记录模拟考日志失败：{}", e))?;
    Ok(())
}

/// 放弃并删除未交卷的模拟考试（仅限 `in_progress`，不写入错题本或记忆状态）。
pub async fn abandon_exam(db: &Database, exam_id: String) -> Result<bool, String> {
    db.write_tx(move |tx| {
        if exam_status(tx, &exam_id)? != "in_progress" {
            return Err("已交卷的模拟考试记录不可放弃".to_string());
        }
        let deleted = tx
            .execute(
                "DELETE FROM qb_exam_sessions WHERE id = ?1 AND status = 'in_progress'",
                [&exam_id],
            )
            .map_err(|e| format!("放弃模拟考试失败：{e}"))?;
        Ok(deleted > 0)
    })
    .await
}

/// 列出指定题库的模拟考历史成绩单。
pub async fn list_exam_history(
    db: &Database,
    bank_id: String,
) -> Result<Vec<ExamSessionSummary>, String> {
    db.read(move |conn| load_exam_history_on_conn(conn, &bank_id, 30))
        .await
}

pub(super) fn load_exam_history_on_conn(
    conn: &Connection,
    bank_id: &str,
    limit: i64,
) -> Result<Vec<ExamSessionSummary>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT
                e.id, e.bank_id, e.title, e.duration_minutes, e.total_score,
                e.earned_score, e.status, e.started_at, e.submitted_at, e.elapsed_seconds,
                (SELECT COUNT(*) FROM qb_exam_items i WHERE i.exam_id = e.id) AS q_cnt
             FROM qb_exam_sessions e JOIN qb_banks b ON b.id = e.bank_id
             WHERE e.bank_id = ?1 AND e.owner_space_id = ?3 AND b.owner_space_id = ?3
               AND e.deleted_at IS NULL AND b.deleted_at IS NULL
             ORDER BY e.started_at DESC
             LIMIT ?2",
        )
        .map_err(|e| format!("查询模拟考历史失败：{}", e))?;
    let rows = stmt
        .query_map(params![bank_id, limit, active_owner_space_id(conn)?], |row| {
            Ok(ExamSessionSummary {
                id: row.get(0)?,
                bank_id: row.get(1)?,
                title: row.get(2)?,
                duration_minutes: row.get::<_, i64>(3)?.max(1) as u32,
                total_score: row.get(4)?,
                earned_score: row.get(5)?,
                status: row.get(6)?,
                started_at: row.get(7)?,
                submitted_at: row.get(8)?,
                elapsed_seconds: row.get(9)?,
                question_count: row.get::<_, i64>(10)?.max(0) as usize,
            })
        })
        .map_err(|e| format!("读取模拟考历史失败：{}", e))?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| format!("解析模拟考摘要失败：{}", e))?);
    }
    Ok(out)
}

/// 获取指定模拟考试的完整明细与成绩单。
pub async fn get_exam_detail(
    db: &Database,
    exam_id: String,
) -> Result<Option<ExamSessionDetail>, String> {
    let now_iso = now_iso_shanghai();
    db.read(move |conn| load_exam_detail_on_conn(conn, &exam_id, &now_iso))
        .await
}

fn load_exam_detail_on_conn(
    conn: &Connection,
    exam_id: &str,
    now_iso: &str,
) -> Result<Option<ExamSessionDetail>, String> {
    let summary_row: Option<(ExamSessionSummary, String)> = conn
        .query_row(
            "SELECT
                e.id, e.bank_id, e.title, e.duration_minutes, e.total_score,
                e.earned_score, e.status, e.started_at, e.submitted_at, e.elapsed_seconds,
                b.name
             FROM qb_exam_sessions e
             JOIN qb_banks b ON b.id = e.bank_id
             WHERE e.id = ?1 AND e.owner_space_id = ?2 AND b.owner_space_id = ?2
               AND e.deleted_at IS NULL AND b.deleted_at IS NULL",
            params![exam_id, active_owner_space_id(conn)?],
            |row| {
                Ok((
                    ExamSessionSummary {
                        id: row.get(0)?,
                        bank_id: row.get(1)?,
                        title: row.get(2)?,
                        duration_minutes: row.get::<_, i64>(3)?.max(1) as u32,
                        total_score: row.get(4)?,
                        earned_score: row.get(5)?,
                        status: row.get(6)?,
                        started_at: row.get(7)?,
                        submitted_at: row.get(8)?,
                        elapsed_seconds: row.get(9)?,
                        question_count: 0,
                    },
                    row.get::<_, String>(10)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("查询模拟考主记录失败：{}", e))?;

    let Some((mut summary, bank_name)) = summary_row else {
        return Ok(None);
    };

    let mut stmt = conn
        .prepare(
            "SELECT
                i.item_order, i.max_score, i.user_answer_json, i.is_flagged, i.is_correct, i.earned_score,
                i.question_id, b.id, b.name, i.question_type, i.chapter, i.section, i.order_in_bank,
                i.stem, i.options_json, i.answer_json, i.explanation, q.user_note,
                i.created_at, i.updated_at,
                COALESCE(s.attempts_count, 0), COALESCE(s.correct_count, 0), COALESCE(s.wrong_count, 0),
                COALESCE(s.consecutive_correct, 0), COALESCE(s.is_wrong, 0), COALESCE(s.is_favorite, 0),
                s.last_result, s.last_answered_at,
                COALESCE(s.srs_stage, 0), COALESCE(s.srs_ease, 2.5), COALESCE(s.srs_interval_minutes, 0),
                s.srs_due_at, i.type_label, s.wrong_reason
             FROM qb_exam_items i
             JOIN qb_exam_sessions es ON es.id=i.exam_id
             JOIN qb_banks b ON b.id=es.bank_id
             LEFT JOIN qb_questions q ON q.id = i.question_id AND q.grading_revision=i.grading_revision
                AND q.owner_space_id = es.owner_space_id AND q.deleted_at IS NULL
             LEFT JOIN qb_question_states s ON s.question_id = q.id AND s.owner_space_id = q.owner_space_id
             WHERE i.exam_id = ?1
             ORDER BY i.item_order ASC",
        )
        .map_err(|e| format!("查询模拟考明细失败：{}", e))?;

    let rows = stmt
        .query_map([exam_id], |row| {
            let item_order = row.get::<_, i64>(0)?.max(0) as usize;
            let max_score: f64 = row.get(1)?;
            let user_answer_raw: Option<String> = row.get(2)?;
            let user_answer: Option<UserAnswer> = user_answer_raw
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok());
            let is_flagged = row.get::<_, i64>(3)? != 0;
            let is_correct: Option<bool> = row.get::<_, Option<i64>>(4)?.map(|v| v != 0);
            let earned_score: Option<f64> = row.get(5)?;
            let question = map_question_row_offset(row, 6, now_iso)?;
            Ok(ExamItemDetail {
                item_order,
                max_score,
                user_answer,
                is_flagged,
                is_correct,
                earned_score,
                question,
            })
        })
        .map_err(|e| format!("遍历模拟考明细失败：{}", e))?;

    let mut items = Vec::new();
    let mut objective_earned = 0.0f64;
    let mut objective_total = 0.0f64;
    let mut subjective_total = 0.0f64;
    let mut pending_subjective_count = 0usize;
    let mut wrong_question_ids = Vec::new();

    for r in rows {
        let item = r.map_err(|e| format!("解析模拟考题目失败：{}", e))?;
        if item.question.question_type.is_objective() {
            objective_total += item.max_score;
            objective_earned += item.earned_score.unwrap_or(0.0);
        } else {
            subjective_total += item.max_score;
            if item.earned_score.is_none() {
                pending_subjective_count += 1;
            }
        }
        if item.is_correct == Some(false) {
            wrong_question_ids.push(item.question.id.clone());
        }
        items.push(item);
    }

    summary.question_count = items.len();
    Ok(Some(ExamSessionDetail {
        summary,
        bank_name,
        objective_earned: (objective_earned * 100.0).round() / 100.0,
        objective_total: (objective_total * 100.0).round() / 100.0,
        subjective_total: (subjective_total * 100.0).round() / 100.0,
        pending_subjective_count,
        wrong_question_ids,
        items,
    }))
}
