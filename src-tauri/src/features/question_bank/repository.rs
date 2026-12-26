use crate::features::exams::{models::ExamReference, repository as exams};
use crate::features::question_bank::models::{
    resolve_type_label, ActiveSessionBrief, BankDailyStudyPlan, BankDetailResponse, BankExamLink,
    BankMemoryAnalytics, ChapterStats, DailyReviewTrendPoint, DraftQuestion, DuplicateStrategy,
    ExamConfigInput, ExamItemDetail, ExamSessionDetail, ExamSessionSummary,
    GlobalCalibrationStats, GradeExamSubjectiveInput, ImportCommitResult, LinkedExamCandidate,
    MemoryStageDistribution, PracticeFilter, PracticeMode, PracticeResult, PracticeSessionDetail,
    PracticeSessionSlot, QuestionAnswer, QuestionBankOverviewSummary, QuestionBankSummary,
    QuestionItem, QuestionOption, QuestionStateView, QuestionType, ReviewForecastPoint,
    SaveExamAnswerInput, SearchQuestionsInput, SearchQuestionsResult, SectionStats,
    StartPracticeInput, TypeCountItem, UpdateBankInput, UpdateSessionCursorInput,
    UpsertQuestionInput, UserAnswer, WrongReason,
};
use crate::features::question_bank::parser::{
    compute_question_fingerprint, grade_objective_answer,
};
use crate::features::question_bank::srs::{
    baseline_stage_minutes, build_forgetting_curve, calibrate_global_recall_scale,
    days_until_exam_date, estimate_item_retention, review_date, review_day_cutoff,
    schedule_review_with_recall, CalibrationSample, SrsSnapshot,
};
use crate::shared::db::{active_owner_space_id, local_device_id, Database};
use crate::shared::time::{now_iso_shanghai, now_shanghai, now_shanghai_ms};
use chrono::{DateTime, Duration, FixedOffset, NaiveDate};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};

static ID_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn generate_id(prefix: &str) -> String {
    let ts = now_shanghai_ms().max(0) as u64;
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{}_{:x}_{:04x}", prefix, ts, seq & 0xffff)
}

/// 追加一条不可变学习事件到 Layer B `qb_learning_events`（供云同步去重与三端确定性重放）。
#[allow(clippy::too_many_arguments)]
pub(crate) fn append_learning_event_on_tx(
    tx: &Transaction<'_>,
    bank_id: &str,
    question_id: &str,
    event_type: &str,
    target_event_id: Option<&str>,
    source_mode: Option<&str>,
    rating: Option<u8>,
    result: Option<&str>,
    bool_value: Option<bool>,
    occurred_at: &str,
) -> Result<String, String> {
    let space = active_owner_space_id(tx)?;
    let device_id = local_device_id(tx)?;
    let event_id = generate_id("ev");
    tx.execute(
        "INSERT INTO qb_learning_events (
             event_id, owner_space_id, device_id, bank_id, question_id,
             event_type, target_event_id, source_mode, rating, result, bool_value, occurred_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            &event_id,
            &space,
            &device_id,
            bank_id,
            question_id,
            event_type,
            target_event_id,
            source_mode,
            rating.map(|r| r as i64),
            result,
            bool_value.map(|b| if b { 1i64 } else { 0i64 }),
            occurred_at,
        ],
    )
    .map_err(|e| format!("记录学习事件失败：{}", e))?;
    Ok(event_id)
}

fn shuffle_in_place<T>(items: &mut [T], seed_extra: u64) {
    if items.len() <= 1 {
        return;
    }
    let mut state = (now_shanghai_ms() as u64)
        ^ seed_extra.wrapping_mul(0x9E37_79B9_7F4A_7C15)
        ^ ID_SEQ.fetch_add(1, Ordering::Relaxed).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    if state == 0 {
        state = 0xDEAD_BEEF_CAFE_BABE;
    }
    for i in (1..items.len()).rev() {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        let j = (state as usize) % (i + 1);
        items.swap(i, j);
    }
}

/// 读取首页指标卡与功能箱状态行所需的全局题库概览摘要（与单库工作台今日学习口径完全一致）。
pub async fn get_overview_summary(db: &Database) -> Result<QuestionBankOverviewSummary, String> {
    let now = now_shanghai();
    let today_prefix = now.format("%Y-%m-%d").to_string();

    db.read(move |conn| {
        let space = active_owner_space_id(conn)?;
        let banks = load_banks_on_conn(conn, now)?;
        if banks.is_empty() {
            return Ok(QuestionBankOverviewSummary::default());
        }

        let answered_today: i64 = conn
            .query_row(
                "SELECT COUNT(DISTINCT l.question_id) FROM qb_review_logs l
                 JOIN qb_questions q ON q.id = l.question_id AND q.owner_space_id = l.owner_space_id
                 WHERE l.owner_space_id = ?1 AND q.deleted_at IS NULL
                   AND l.answered_at LIKE ?2 AND l.is_in_session_retry = 0",
                params![&space, format!("{}%", today_prefix)],
                |row| row.get(0),
            )
            .unwrap_or(0);

        let mut total_questions = 0u32;
        let mut due_count = 0u32;
        let mut today_new_remaining = 0u32;
        let mut wrong_count = 0u32;
        let mut favorite_count = 0u32;
        let mut nearest_exam_days: Option<i64> = None;
        let mut primary: Option<(&QuestionBankSummary, u32)> = None;

        for bank in &banks {
            total_questions = total_questions.saturating_add(bank.total_questions);
            due_count = due_count.saturating_add(bank.due_count);
            today_new_remaining = today_new_remaining.saturating_add(bank.today_new_remaining);
            wrong_count = wrong_count.saturating_add(bank.wrong_count);
            favorite_count = favorite_count.saturating_add(bank.favorite_count);

            if let Some(days) = bank.days_until_exam {
                if days >= 0 {
                    nearest_exam_days = Some(match nearest_exam_days {
                        Some(prev) => prev.min(days),
                        None => days,
                    });
                }
            }

            let bank_today = bank.due_count.saturating_add(bank.today_new_remaining);
            let should_take = match primary {
                None => true,
                Some((_, best_today)) => bank_today > best_today,
            };
            if should_take {
                primary = Some((bank, bank_today));
            }
        }

        let (primary_bank_id, primary_bank_name) = match primary {
            Some((b, _)) => (Some(b.id.clone()), Some(b.name.clone())),
            None => (None, None),
        };
        let today_total_remaining = due_count.saturating_add(today_new_remaining);

        Ok(QuestionBankOverviewSummary {
            bank_count: banks.len() as u32,
            total_questions,
            due_count,
            today_new_remaining,
            today_total_remaining,
            wrong_count,
            favorite_count,
            answered_today: answered_today.max(0) as u32,
            primary_bank_id,
            primary_bank_name,
            nearest_exam_days,
        })
    })
    .await
}

/// 列出全部题库及其学习/待复习/今日待学/错题统计。
pub async fn list_banks(db: &Database) -> Result<Vec<QuestionBankSummary>, String> {
    let now = now_shanghai();

    db.read(move |conn| load_banks_on_conn(conn, now)).await
}

fn load_banks_on_conn(
    conn: &Connection,
    now: DateTime<FixedOffset>,
) -> Result<Vec<QuestionBankSummary>, String> {
    let space = active_owner_space_id(conn)?;
    let mut stmt = conn
        .prepare(
            "SELECT
                b.id,
                b.name,
                b.description,
                b.target_exam_date,
                b.shuffle_options_default,
                b.wrong_auto_resolve_streak,
                b.created_at,
                b.updated_at,
                (SELECT COUNT(*) FROM qb_questions q WHERE q.bank_id = b.id AND q.deleted_at IS NULL) AS total_q,
                (SELECT COUNT(*) FROM qb_question_states s JOIN qb_questions q ON q.id = s.question_id AND q.deleted_at IS NULL WHERE s.bank_id = b.id AND s.attempts_count > 0) AS answered_q,
                (SELECT COUNT(*) FROM qb_question_states s JOIN qb_questions q ON q.id = s.question_id AND q.deleted_at IS NULL WHERE s.bank_id = b.id AND s.srs_stage >= 2 AND s.is_wrong = 0) AS mastered_q,
                (SELECT COUNT(*) FROM qb_question_states s JOIN qb_questions q ON q.id = s.question_id AND q.deleted_at IS NULL WHERE s.bank_id = b.id AND s.srs_due_at IS NOT NULL AND s.srs_due_at < ?1) AS due_q,
                (SELECT COUNT(*) FROM qb_question_states s JOIN qb_questions q ON q.id = s.question_id AND q.deleted_at IS NULL WHERE s.bank_id = b.id AND s.is_wrong = 1) AS wrong_q,
                (SELECT COUNT(*) FROM qb_question_states s JOIN qb_questions q ON q.id = s.question_id AND q.deleted_at IS NULL WHERE s.bank_id = b.id AND s.is_favorite = 1) AS fav_q,
                b.daily_new_limit,
                b.daily_plan_mode,
                b.exam_finish_buffer_days,
                b.official_item_id,
                b.official_version,
                b.official_content_sha256
             FROM qb_banks b
             WHERE b.owner_space_id = ?2 AND b.deleted_at IS NULL
             ORDER BY b.updated_at DESC, b.created_at DESC",
        )
        .map_err(|e| format!("查询题库列表失败：{}", e))?;

    let rows = stmt
        .query_map(params![review_day_cutoff(now), &space], |row| {
            let target_exam_date: Option<String> = row.get(3)?;
            let days_until_exam = days_until_exam_date(target_exam_date.as_deref(), now);
            let mode_raw: String = row.get(15)?;
            let daily_plan_mode = if mode_raw == "custom" {
                "custom".to_string()
            } else {
                "auto".to_string()
            };
            let official_version = row
                .get::<_, Option<i64>>(18)?
                .and_then(|v| if v > 0 { Some(v as u32) } else { None });
            Ok(QuestionBankSummary {
                id: row.get(0)?,
                name: row.get(1)?,
                description: row.get(2)?,
                target_exam_date,
                days_until_exam,
                shuffle_options_default: row.get::<_, i64>(4)? != 0,
                wrong_auto_resolve_streak: row.get::<_, i64>(5)?.max(1) as u32,
                daily_new_limit: row.get::<_, i64>(14)?.clamp(0, 500) as u32,
                daily_plan_mode,
                exam_finish_buffer_days: row.get::<_, i64>(16)?.clamp(1, 30) as u32,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
                total_questions: row.get::<_, i64>(8)?.max(0) as u32,
                answered_count: row.get::<_, i64>(9)?.max(0) as u32,
                mastered_count: row.get::<_, i64>(10)?.max(0) as u32,
                due_count: row.get::<_, i64>(11)?.max(0) as u32,
                today_new_remaining: 0,
                wrong_count: row.get::<_, i64>(12)?.max(0) as u32,
                favorite_count: row.get::<_, i64>(13)?.max(0) as u32,
                official_item_id: row.get(17)?,
                official_version,
                official_content_sha256: row.get(19)?,
            })
        })
        .map_err(|e| format!("遍历题库列表失败：{}", e))?;

    let mut out = Vec::new();
    for item in rows {
        let mut bank = item.map_err(|e| format!("读取题库记录失败：{}", e))?;
        let plan = load_bank_daily_study_plan(conn, &bank.id, bank.days_until_exam, now)?;
        bank.today_new_remaining = plan.new_remaining;
        out.push(bank);
    }
    Ok(out)
}

fn load_single_bank_on_conn(
    conn: &Connection,
    bank_id: &str,
    now: DateTime<FixedOffset>,
) -> Result<Option<QuestionBankSummary>, String> {
    let all = load_banks_on_conn(conn, now)?;
    Ok(all.into_iter().find(|b| b.id == bank_id))
}

/// 获取单个题库工作台详情（含题型统计、两级章节树、活跃断点、模拟考记录与教务考试候选）。
pub async fn get_bank_detail(
    db: &Database,
    bank_id: String,
) -> Result<Option<BankDetailResponse>, String> {
    let now = now_shanghai();
    let now_iso = now.format("%Y-%m-%dT%H:%M:%S+08:00").to_string();

    db.read(move |conn| {
        let Some(bank) = load_single_bank_on_conn(conn, &bank_id, now)? else {
            return Ok(None);
        };
        let space = active_owner_space_id(conn)?;

        // 1. 业务题型分布（按题库实际展示题型名 type_label 聚合，按交互内核顺序 + 首次出现排序）
        let mut type_entries: Vec<(u8, i64, TypeCountItem)> = Vec::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT type_label, question_type, COUNT(*), MIN(order_in_bank) AS first_ord
                     FROM qb_questions
                     WHERE bank_id = ?1 AND deleted_at IS NULL
                     GROUP BY type_label
                     ORDER BY first_ord ASC",
                )
                .map_err(|e| format!("查询题型分布失败：{}", e))?;
            let rows = stmt
                .query_map([&bank_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?.max(0) as u32,
                        row.get::<_, i64>(3)?,
                    ))
                })
                .map_err(|e| format!("读取题型分布失败：{}", e))?;
            for r in rows.flatten() {
                let qt = QuestionType::from_db_str(&r.1).unwrap_or(QuestionType::OpenEnded);
                let label = resolve_type_label(qt, Some(&r.0));
                if r.2 > 0 {
                    type_entries.push((
                        qt.sort_rank(),
                        r.3,
                        TypeCountItem {
                            question_type: qt,
                            label,
                            count: r.2,
                        },
                    ));
                }
            }
        }
        type_entries.sort_by_key(|(rank, ord, _)| (*rank, *ord));
        let type_counts: Vec<TypeCountItem> =
            type_entries.into_iter().map(|(_, _, item)| item).collect();

        // 2. 两级章节树（保持首次出现顺序）
        let mut chapter_order: Vec<String> = Vec::new();
        let mut chapter_totals: HashMap<String, (u32, u32, u32)> = HashMap::new();
        let mut chapter_sections: HashMap<String, Vec<SectionStats>> = HashMap::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT
                        q.chapter,
                        q.section,
                        COUNT(*) AS total_cnt,
                        SUM(CASE WHEN COALESCE(s.attempts_count, 0) > 0 THEN 1 ELSE 0 END) AS answered_cnt,
                        SUM(CASE WHEN COALESCE(s.is_wrong, 0) = 1 THEN 1 ELSE 0 END) AS wrong_cnt,
                        MIN(q.order_in_bank) AS first_ord
                     FROM qb_questions q
                     LEFT JOIN qb_question_states s ON s.question_id = q.id
                     WHERE q.bank_id = ?1 AND q.deleted_at IS NULL
                     GROUP BY q.chapter, q.section
                     ORDER BY first_ord ASC",
                )
                .map_err(|e| format!("查询章节统计失败：{}", e))?;

            let rows = stmt
                .query_map([&bank_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?.max(0) as u32,
                        row.get::<_, i64>(3)?.max(0) as u32,
                        row.get::<_, i64>(4)?.max(0) as u32,
                    ))
                })
                .map_err(|e| format!("读取章节统计失败：{}", e))?;

            for r in rows.flatten() {
                let (chapter_raw, section_raw, total, answered, wrong) = r;
                let chapter = if chapter_raw.trim().is_empty() {
                    "未分章".to_string()
                } else {
                    chapter_raw
                };
                if !chapter_totals.contains_key(&chapter) {
                    chapter_order.push(chapter.clone());
                }
                let entry = chapter_totals.entry(chapter.clone()).or_insert((0, 0, 0));
                entry.0 += total;
                entry.1 += answered;
                entry.2 += wrong;

                if !section_raw.trim().is_empty() {
                    chapter_sections
                        .entry(chapter)
                        .or_default()
                        .push(SectionStats {
                            section: section_raw,
                            total_count: total,
                            answered_count: answered,
                            wrong_count: wrong,
                        });
                }
            }
        }
        // 2.1 按章节统计各业务题型数量（用于模拟考试选章节时动态更新可用题数）
        let mut chapter_type_entries: HashMap<String, Vec<(u8, i64, TypeCountItem)>> =
            HashMap::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT chapter, type_label, question_type, COUNT(*), MIN(order_in_bank) AS first_ord
                     FROM qb_questions
                     WHERE bank_id = ?1 AND deleted_at IS NULL
                     GROUP BY chapter, type_label
                     ORDER BY first_ord ASC",
                )
                .map_err(|e| format!("查询章节题型分布失败：{}", e))?;
            let rows = stmt
                .query_map([&bank_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(3)?.max(0) as u32,
                        row.get::<_, i64>(4)?,
                    ))
                })
                .map_err(|e| format!("读取章节题型分布失败：{}", e))?;
            for r in rows.flatten() {
                let ch = if r.0.trim().is_empty() {
                    "未分章".to_string()
                } else {
                    r.0
                };
                let qt = QuestionType::from_db_str(&r.2).unwrap_or(QuestionType::OpenEnded);
                let label = resolve_type_label(qt, Some(&r.1));
                if r.3 > 0 {
                    chapter_type_entries.entry(ch).or_default().push((
                        qt.sort_rank(),
                        r.4,
                        TypeCountItem {
                            question_type: qt,
                            label,
                            count: r.3,
                        },
                    ));
                }
            }
        }

        let chapters: Vec<ChapterStats> = chapter_order
            .into_iter()
            .map(|ch| {
                let (total_count, answered_count, wrong_count) =
                    chapter_totals.get(&ch).copied().unwrap_or((0, 0, 0));
                let sections = chapter_sections.remove(&ch).unwrap_or_default();
                let mut ch_entries = chapter_type_entries.remove(&ch).unwrap_or_default();
                ch_entries.sort_by_key(|(rank, ord, _)| (*rank, *ord));
                let ch_type_counts: Vec<TypeCountItem> =
                    ch_entries.into_iter().map(|(_, _, item)| item).collect();
                ChapterStats {
                    chapter: ch,
                    total_count,
                    answered_count,
                    wrong_count,
                    sections,
                    type_counts: ch_type_counts,
                }
            })
            .collect();

        // 3. 按练习模式和筛选条件保留断点；今日学习只显示当天的计划。
        let mut active_sessions: Vec<ActiveSessionBrief> = Vec::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT p.id, p.mode, p.filter_json, p.current_index, p.updated_at,
                            COUNT(*), COUNT(s.result)
                     FROM qb_practice_sessions p JOIN qb_practice_slots s ON s.session_id = p.id
                     JOIN qb_questions q ON q.id = s.question_id AND q.owner_space_id = p.owner_space_id
                     WHERE p.bank_id = ?1 AND p.status = 'active' AND p.study_day IS NOT NULL
                       AND p.owner_space_id = ?3 AND q.deleted_at IS NULL
                       AND (p.mode != 'ebbinghaus' OR p.study_day = ?2)
                       AND p.mode NOT IN ('wrong', 'favorite')
                     GROUP BY p.id ORDER BY p.updated_at DESC, p.rowid DESC",
                )
                .map_err(|e| format!("查询活跃练习会话失败：{}", e))?;
            let rows = stmt.query_map(params![bank_id, now.date_naive().to_string(), &space], |row| {
                let mode: String = row.get(1)?;
                let raw: Option<String> = row.get(2)?;
                let total = row.get::<_, u32>(5)? as usize;
                Ok(ActiveSessionBrief {
                    id: row.get(0)?,
                    mode: PracticeMode::from_db_str(&mode).ok_or(rusqlite::Error::InvalidQuery)?,
                    current_index: (row.get::<_, u32>(3)? as usize).min(total - 1),
                    updated_at: row.get(4)?,
                    total_count: total,
                    answered_count: row.get::<_, u32>(6)? as usize,
                    filter_summary: format_practice_filter_summary(raw.as_deref()),
                    filter: raw.and_then(|json| serde_json::from_str(&json).ok()),
                })
            }).map_err(|e| format!("读取活跃练习失败：{e}"))?;
            for row in rows {
                active_sessions.push(row.map_err(|e| format!("读取答题进度失败：{e}"))?);
            }
        }

        // 4. 最近模拟考试记录
        let recent_exams = load_exam_history_on_conn(conn, &bank_id, 10)?;

        let linked_exam_candidates = load_linked_exam_candidates(conn, &space, &now_iso)?;
        let exam_link = load_bank_exam_link(conn, &bank_id, &space)?;
        let daily_study_plan = load_bank_daily_study_plan(conn, &bank_id, bank.days_until_exam, now)?;

        Ok(Some(BankDetailResponse {
            bank,
            type_counts,
            chapters,
            active_sessions,
            recent_exams,
            linked_exam_candidates,
            exam_link,
            daily_study_plan,
        }))
    })
    .await
}

fn format_practice_filter_summary(filter_json: Option<&str>) -> Option<String> {
    let raw = filter_json?.trim();
    if raw.is_empty() {
        return None;
    }
    let filter: PracticeFilter = serde_json::from_str(raw).ok()?;
    let mut parts: Vec<String> = Vec::new();
    if filter
        .custom_question_ids
        .as_ref()
        .map(|v| !v.is_empty())
        .unwrap_or(false)
    {
        parts.push("搜题题单".to_string());
    }
    if !filter.chapters.is_empty() {
        if filter.chapters.len() == 1 {
            parts.push(filter.chapters[0].clone());
        } else {
            parts.push(format!("{} 等 {} 章", filter.chapters[0], filter.chapters.len()));
        }
    }
    if !filter.sections.is_empty() {
        if filter.sections.len() == 1 {
            parts.push(filter.sections[0].clone());
        } else {
            parts.push(format!("{} 个小节", filter.sections.len()));
        }
    }
    if !filter.type_labels.is_empty() {
        if filter.type_labels.len() == 1 {
            parts.push(filter.type_labels[0].clone());
        } else {
            parts.push(format!("{} 种题型", filter.type_labels.len()));
        }
    } else if !filter.question_types.is_empty() {
        if filter.question_types.len() == 1 {
            parts.push(filter.question_types[0].default_label_cn().to_string());
        } else {
            parts.push(format!("{} 种题型", filter.question_types.len()));
        }
    }
    if filter.only_unanswered.unwrap_or(false) {
        parts.push("仅未做".to_string());
    } else if filter.only_wrong.unwrap_or(false) {
        parts.push("仅错题".to_string());
    }
    if filter.shuffle_questions.unwrap_or(false) {
        parts.push("随机序".to_string());
    }
    if filter.extra_new_count.is_some() {
        parts.push("顺序加练".to_string());
    } else if filter.advance_review_tomorrow.unwrap_or(false) {
        parts.push("提前复习".to_string());
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" · "))
    }
}

pub async fn import_exam_candidates(
    db: &Database,
) -> Result<(Option<String>, Vec<LinkedExamCandidate>), String> {
    db.read(|conn| {
        let space = active_owner_space_id(conn)?;
        let exams = load_linked_exam_candidates(conn, &space, &now_iso_shanghai())?;
        Ok((Some(space), exams))
    })
    .await
}

fn load_linked_exam_candidates(
    conn: &Connection,
    space: &str,
    now_iso: &str,
) -> Result<Vec<LinkedExamCandidate>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT e.academic_year, e.term_code, e.exam_type_id, e.exam_id,
                    e.course_name, e.exam_name, substr(e.starts_at, 1, 10), e.starts_at, e.ends_at
             FROM exam_items e
             JOIN exam_terms s USING (owner_space_id, academic_year, term_code, exam_type_id)
             WHERE s.owner_space_id = ?1 AND e.starts_at > ?2
             ORDER BY e.starts_at, length(e.exam_type_id), e.exam_id",
        )
        .map_err(|e| format!("查询可关联考试失败：{}", e))?;
    let rows = stmt
        .query_map(params![space, now_iso], |row| {
            Ok(LinkedExamCandidate {
                reference: ExamReference {
                    academic_year: row.get(0)?,
                    term_code: row.get(1)?,
                    exam_type_id: row.get(2)?,
                    exam_id: row.get(3)?,
                },
                course_name: row.get(4)?,
                exam_name: row.get(5)?,
                exam_date: row.get(6)?,
                starts_at: row.get(7)?,
                ends_at: row.get(8)?,
            })
        })
        .map_err(|e| format!("读取可关联考试失败：{}", e))?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for row in rows {
        let candidate = row.map_err(|e| format!("读取可关联考试失败：{}", e))?;
        let reference = &candidate.reference;
        if seen.insert((
            reference.academic_year.clone(),
            reference.term_code.clone(),
            reference.exam_id.clone(),
            candidate.exam_name.clone(),
        )) {
            out.push(candidate);
        }
    }
    Ok(out)
}

fn load_bank_exam_link(
    conn: &Connection,
    bank_id: &str,
    space: &str,
) -> Result<Option<BankExamLink>, String> {
    conn.query_row(
        "SELECT l.academic_year, l.term_code, l.exam_type_id, l.exam_id, l.course_name,
                l.exam_name, l.starts_at, l.ends_at, l.confirmed_at, l.needs_review,
                EXISTS(SELECT 1 FROM exam_items e
                       JOIN exam_terms s USING (owner_space_id, academic_year, term_code, exam_type_id)
                       WHERE e.owner_space_id = l.owner_space_id
                         AND e.academic_year = l.academic_year AND e.term_code = l.term_code
                         AND e.exam_type_id = l.exam_type_id AND e.exam_id = l.exam_id)
         FROM qb_bank_exam_links l WHERE l.bank_id = ?1 AND l.owner_space_id = ?2",
        params![bank_id, space],
        |row| {
            Ok(BankExamLink {
                reference: ExamReference {
                    academic_year: row.get(0)?,
                    term_code: row.get(1)?,
                    exam_type_id: row.get(2)?,
                    exam_id: row.get(3)?,
                },
                course_name: row.get(4)?,
                exam_name: row.get(5)?,
                starts_at: row.get(6)?,
                ends_at: row.get(7)?,
                confirmed_at: row.get(8)?,
                needs_review: row.get::<_, i64>(9)? != 0 || !row.get::<_, bool>(10)?,
            })
        },
    )
    .optional()
    .map_err(|e| format!("读取题库目标考试失败：{}", e))
}

fn load_bank_daily_study_plan(
    conn: &Connection,
    bank_id: &str,
    days_until_exam: Option<i64>,
    now: DateTime<FixedOffset>,
) -> Result<BankDailyStudyPlan, String> {
    let today = format!("{}T00:00:00+08:00", now.date_naive());
    let cutoff = review_day_cutoff(now);
    let tomorrow_cutoff = review_day_cutoff(now + Duration::days(1));
    let (review_due, overdue, unseen, tomorrow_review_due) = conn
        .query_row(
            "SELECT COUNT(CASE WHEN s.srs_due_at < ?2 THEN 1 END),
                    COUNT(CASE WHEN s.srs_due_at < ?3 THEN 1 END),
                    COUNT(CASE WHEN COALESCE(s.attempts_count, 0) = 0 THEN 1 END),
                    COUNT(CASE WHEN s.srs_due_at >= ?2 AND s.srs_due_at < ?4 THEN 1 END)
             FROM qb_questions q
             LEFT JOIN qb_question_states s ON s.question_id = q.id
             WHERE q.bank_id = ?1 AND q.deleted_at IS NULL",
            params![bank_id, cutoff, today, tomorrow_cutoff],
            |row| Ok((row.get::<_, u32>(0)?, row.get(1)?, row.get::<_, u32>(2)?, row.get(3)?)),
        )
        .map_err(|e| format!("计算今日学习任务失败：{}", e))?;
    let new_completed = conn
        .query_row(
            "SELECT COUNT(DISTINCT today_log.question_id)
             FROM qb_review_logs today_log
             JOIN qb_questions q ON q.id = today_log.question_id AND q.owner_space_id = today_log.owner_space_id
             WHERE today_log.bank_id = ?1 AND today_log.answered_at >= ?2 AND today_log.answered_at < ?3
               AND q.deleted_at IS NULL AND today_log.is_in_session_retry = 0
               AND NOT EXISTS (
                   SELECT 1 FROM qb_review_logs earlier_log
                   WHERE earlier_log.bank_id = today_log.bank_id
                     AND earlier_log.owner_space_id = today_log.owner_space_id
                     AND earlier_log.question_id = today_log.question_id
                     AND earlier_log.answered_at < ?2
                     AND earlier_log.is_in_session_retry = 0
               )",
            params![bank_id, today, cutoff],
            |row| row.get::<_, u32>(0),
        )
        .map_err(|e| format!("统计今日新学题数失败：{}", e))?;
    let (daily_new_limit, raw_plan_mode, raw_buffer_days): (u32, String, u32) = conn
        .query_row(
            "SELECT daily_new_limit, daily_plan_mode, exam_finish_buffer_days FROM qb_banks WHERE id = ?1",
            [bank_id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?.clamp(0, 500) as u32,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?.clamp(1, 30) as u32,
                ))
            },
        )
        .map_err(|e| format!("读取每日新题计划设置失败：{e}"))?;
    let daily_plan_mode = if raw_plan_mode == "custom" {
        "custom".to_string()
    } else {
        "auto".to_string()
    };
    let exam_finish_buffer_days = raw_buffer_days.clamp(1, 30);
    let unlearned_today = unseen.saturating_add(new_completed);
    let recommended_daily_new = match days_until_exam {
        Some(n) if n > 0 => {
            let study_days = (n - i64::from(exam_finish_buffer_days.saturating_sub(1))).max(1) as u32;
            Some(unlearned_today.div_ceil(study_days))
        }
        _ => None,
    };
    // 今天已经学过的新题也计入分母，避免中途退出、再进入时反复追加。
    let target = |unlearned: u32, days: Option<i64>| -> u32 {
        if daily_plan_mode == "custom" {
            match days {
                Some(0) => 0,
                _ => unlearned.min(daily_new_limit),
            }
        } else {
            match days {
                Some(0) => 0,
                Some(n) if n > 0 => {
                    let study_days =
                        (n - i64::from(exam_finish_buffer_days.saturating_sub(1))).max(1) as u32;
                    unlearned.div_ceil(study_days)
                }
                _ => unlearned.min(daily_new_limit),
            }
        }
    };
    let new_target = target(unlearned_today, days_until_exam);
    let new_remaining = new_target.saturating_sub(new_completed).min(unseen);
    let tomorrow_new_target = target(
        unseen.saturating_sub(new_remaining),
        days_until_exam.map(|d| d - 1),
    );
    let preferred_batch = if daily_new_limit > 0 {
        daily_new_limit.min(50)
    } else {
        20
    };
    let extra_batch_size = unseen.min(preferred_batch);
    Ok(BankDailyStudyPlan {
        review_due,
        overdue,
        new_remaining,
        tomorrow_new_target,
        daily_new_limit,
        daily_plan_mode,
        exam_finish_buffer_days,
        recommended_daily_new,
        extra_batch_size,
        new_target,
        new_completed,
        unseen,
        tomorrow_review_due,
    })
}

/// 检查一批指纹在指定目标题库中的重复数量（供导入 Dry-Run 预检使用）。
pub async fn preview_duplicates(
    db: &Database,
    bank_id: String,
    questions: Vec<DraftQuestion>,
) -> Result<(usize, Vec<String>), String> {
    db.read(move |conn| {
        let space = active_owner_space_id(conn)?;
        let mut stmt = conn
            .prepare(
                "SELECT options_json, answer_json FROM qb_questions
                 WHERE bank_id = ?1 AND fingerprint = ?2 AND owner_space_id = ?3 AND deleted_at IS NULL",
            )
            .map_err(|e| e.to_string())?;
        let mut count = 0;
        let mut warnings = Vec::new();
        for q in questions {
            let existing: Option<(Option<String>, String)> = stmt
                .query_row(params![bank_id, q.fingerprint, &space], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .optional()
                .map_err(|e| e.to_string())?;
            if let Some((options, answer)) = existing {
                count += 1;
                let mut fields = Vec::new();
                if serde_json::from_str::<Vec<QuestionOption>>(options.as_deref().unwrap_or("[]"))
                    .ok()
                    .as_ref()
                    != Some(&q.options)
                {
                    fields.push("选项");
                }
                if serde_json::from_str::<QuestionAnswer>(&answer)
                    .ok()
                    .as_ref()
                    != Some(&q.answer)
                {
                    fields.push("答案");
                }
                if !fields.is_empty() && warnings.len() < 20 {
                    warnings.push(format!(
                        "「{}」{}不同，将保留原题的选项与答案",
                        q.stem.chars().take(30).collect::<String>(),
                        fields.join("和")
                    ));
                }
            }
        }
        Ok((count, warnings))
    })
    .await
}

/// 为旧版未归一化的官方题库指纹生成等价题型别名候选（例如 `official:single:...` ↔ `official:single_choice:...`），
/// 确保存量已导入题库在新版规范化更新时不会产生重复题并完整保留刷题进度。
fn legacy_official_fingerprint_aliases(fp: &str) -> Vec<String> {
    let Some(rest) = fp.strip_prefix("official:") else {
        return Vec::new();
    };
    let (prefix, body) = if let Some(after_repeat) = rest.strip_prefix("repeat:") {
        let Some((occ, tail)) = after_repeat.split_once(':') else {
            return Vec::new();
        };
        (format!("official:repeat:{occ}:"), tail)
    } else {
        ("official:".to_string(), rest)
    };
    let Some((raw_type, suffix)) = body.split_once(':') else {
        return Vec::new();
    };
    let group: &[&str] = match raw_type {
        "single" | "single_choice" => &["single", "single_choice"],
        "multi" | "multiple" | "multiple_choice" => &["multi", "multiple", "multiple_choice"],
        "judge" | "true_false" => &["judge", "true_false"],
        "blank" | "fill_blank" => &["blank", "fill_blank"],
        "open" | "open_ended" | "short_answer" => &["open", "open_ended", "short_answer"],
        _ => return Vec::new(),
    };
    group
        .iter()
        .filter(|&&alias| alias != raw_type)
        .map(|alias| format!("{prefix}{alias}:{suffix}"))
        .collect()
}

fn check_official_target(
    tx: &Transaction<'_>,
    bank_id: &str,
    item_id: &str,
    version: Option<u32>,
) -> Result<(), String> {
    let valid: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM qb_banks WHERE id = ?1 AND deleted_at IS NULL
         AND (official_item_id IS NULL OR official_item_id = ?2)
         AND COALESCE(official_version, 0) <= ?3)",
        params![bank_id, item_id, version.unwrap_or(0)],
        |row| row.get(0),
    ).map_err(|e| format!("检查本地题库版本失败：{e}"))?;
    if !valid {
        return Err("本地题库已变更，请刷新后重试".into());
    }
    Ok(())
}

/// 单事务批量导入题目（新建题库、增量追加或官方云题库无损更新，支持指纹去重与已下线官方题安全清理）。
#[allow(clippy::too_many_arguments)]
pub async fn commit_import_questions(
    db: &Database,
    bank_id: Option<String>,
    official_bank_id: Option<String>,
    official_item_id: Option<String>,
    official_version: Option<u32>,
    official_content_sha256: Option<String>,
    remove_obsolete_official: bool,
    new_bank_name: Option<String>,
    description: Option<String>,
    target_exam_date: Option<String>,
    linked_exam: Option<ExamReference>,
    exam_account_key: Option<String>,
    questions: Vec<DraftQuestion>,
    duplicate_strategy: DuplicateStrategy,
    truncated_tail_ignored: bool,
    warning_count: usize,
) -> Result<ImportCommitResult, String> {
    let now_iso = now_iso_shanghai();
    db.write_tx(move |tx| {
        let space = active_owner_space_id(tx)?;
        let clean_official_item = official_item_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let clean_official_sha = official_content_sha256
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let clean_official_ver = official_version.map(|v| v as i64);

        let is_existing_bank = bank_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some();

        let (target_bank_id, target_bank_name) = if let Some(bid) = bank_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let name: String = tx
                .query_row(
                    "SELECT name FROM qb_banks WHERE id = ?1 AND owner_space_id = ?2 AND deleted_at IS NULL",
                    params![bid, &space],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| format!("查询目标题库失败：{}", e))?
                .ok_or_else(|| "目标题库不存在，可能已被删除".to_string())?;
            if let Some(item_id) = &clean_official_item {
                check_official_target(tx, bid, item_id, official_version)?;
            }
            (bid.to_string(), name)
        } else {
            if let Some(item_id) = &clean_official_item {
                let installed: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM qb_banks
                     WHERE owner_space_id = ?1 AND official_item_id = ?2 AND deleted_at IS NULL)",
                    params![&space, item_id], |row| row.get(0),
                ).map_err(|e| format!("检查云题库是否已导入失败：{e}"))?;
                if installed {
                    return Err("题库已导入，请刷新后重试".into());
                }
            }
            let clean_name = new_bank_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("未命名题库")
                .to_string();
            let bid = match official_bank_id {
                Some(id) if id.starts_with("official_") && id.len() <= 96 => id,
                Some(_) => return Err("官方题库标识无效".into()),
                None => generate_id("bank"),
            };
            let clean_desc = description
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let clean_date = target_exam_date
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            tx.execute(
                "INSERT INTO qb_banks (
                    id, owner_space_id, name, description, target_exam_date,
                    shuffle_options_default, wrong_auto_resolve_streak,
                    official_item_id, official_version, official_content_sha256,
                    created_at, updated_at, revision
                 ) VALUES (?1, ?2, ?3, ?4, ?5, 0, 2, ?6, ?7, ?8, ?9, ?9, 1)",
                params![
                    bid,
                    &space,
                    clean_name,
                    clean_desc,
                    clean_date,
                    clean_official_item,
                    clean_official_ver,
                    clean_official_sha,
                    now_iso
                ],
            )
            .map_err(|e| format!("创建题库失败：{}", e))?;
            if let Some(exam) = linked_exam {
                if let Some(expected_space) = exam_account_key.as_deref() {
                    if expected_space != space {
                        return Err("数据空间已切换，请重新选择考试".into());
                    }
                }
                exams::bind_bank_exam_on_tx(tx, &bid, &exam, &now_iso)?;
            }
            (bid, clean_name)
        };

        let mut next_order: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(order_in_bank), 0) FROM qb_questions WHERE bank_id = ?1 AND deleted_at IS NULL",
                [&target_bank_id],
                |row| row.get(0),
            )
            .unwrap_or(0);

        let is_official_update = duplicate_strategy == DuplicateStrategy::OfficialUpdate;
        let incoming_len = questions.len() as i64;
        let mut inserted_count = 0usize;
        let mut updated_count = 0usize;
        let mut skipped_count = 0usize;
        let mut removed_count = 0usize;
        let mut seen_official_qids: HashSet<String> = HashSet::new();

        for (idx, q) in questions.into_iter().enumerate() {
            let mut existing_id: Option<String> = tx
                .query_row(
                    "SELECT id FROM qb_questions
                     WHERE owner_space_id = ?1 AND bank_id = ?2 AND fingerprint = ?3 AND deleted_at IS NULL",
                    params![&space, &target_bank_id, &q.fingerprint],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| format!("检查重复题失败：{}", e))?;

            if existing_id.is_none() && is_official_update {
                for alias in legacy_official_fingerprint_aliases(&q.fingerprint) {
                    if let Some(found) = tx
                        .query_row(
                            "SELECT id FROM qb_questions
                             WHERE owner_space_id = ?1 AND bank_id = ?2 AND fingerprint = ?3 AND deleted_at IS NULL",
                            params![&space, &target_bank_id, &alias],
                            |row| row.get(0),
                        )
                        .optional()
                        .map_err(|e| format!("检查兼容指纹失败：{}", e))?
                    {
                        existing_id = Some(found);
                        break;
                    }
                }
            }

            let options_json = if q.options.is_empty() {
                None
            } else {
                Some(
                    serde_json::to_string(&q.options)
                        .map_err(|e| format!("序列化选项失败：{}", e))?,
                )
            };
            let answer_json = serde_json::to_string(&q.answer)
                .map_err(|e| format!("序列化答案失败：{}", e))?;
            let resolved_label = resolve_type_label(q.question_type, Some(&q.type_label));
            let target_order = (idx + 1) as i64;

            if let Some(qid) = existing_id {
                match duplicate_strategy {
                    DuplicateStrategy::Skip => {
                        skipped_count += 1;
                    }
                    DuplicateStrategy::OfficialUpdate => {
                        tx.execute(
                            "UPDATE qb_questions SET options_json=?1, answer_json=?2, explanation=?3,
                             chapter=?4, section=?5, type_label=?6, order_in_bank=?7, fingerprint=?8,
                             updated_at=?9, revision=revision+1, stem=?10
                             WHERE id=?11 AND owner_space_id=?12 AND bank_id=?13",
                            params![
                                options_json,
                                answer_json,
                                q.explanation,
                                q.chapter,
                                q.section,
                                resolved_label,
                                target_order,
                                q.fingerprint,
                                now_iso,
                                q.stem,
                                qid,
                                &space,
                                &target_bank_id
                            ],
                        )
                        .map_err(|e| format!("更新官方题目失败：{e}"))?;
                        seen_official_qids.insert(qid);
                        updated_count += 1;
                    }
                    DuplicateStrategy::OverwriteMeta => {
                        tx.execute(
                            "UPDATE qb_questions SET
                                chapter = COALESCE(NULLIF(?1, ''), chapter),
                                section = COALESCE(NULLIF(?2, ''), section),
                                explanation = COALESCE(NULLIF(?3, ''), explanation),
                                revision = revision + 1,
                                updated_at = ?4 WHERE id = ?5",
                            params![q.chapter, q.section, q.explanation, now_iso, qid],
                        )
                        .map_err(|e| format!("覆盖更新重复题元数据失败：{}", e))?;
                        updated_count += 1;
                    }
                }
            } else {
                let order_val = if is_official_update {
                    target_order
                } else {
                    next_order += 1;
                    next_order
                };
                let qid = generate_id("q");
                tx.execute(
                    "INSERT INTO qb_questions (
                        id, owner_space_id, bank_id, question_type, type_label, chapter, section, order_in_bank,
                        stem, options_json, answer_json, explanation, user_note, media_json,
                        fingerprint, created_at, updated_at, revision
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, NULL, NULL, ?13, ?14, ?14, 1)",
                    params![
                        qid,
                        &space,
                        target_bank_id,
                        q.question_type.as_db_str(),
                        resolved_label,
                        q.chapter,
                        q.section,
                        order_val,
                        q.stem,
                        options_json,
                        answer_json,
                        q.explanation,
                        q.fingerprint,
                        now_iso,
                    ],
                )
                .map_err(|e| format!("写入题目失败：{}", e))?;
                if is_official_update {
                    seen_official_qids.insert(qid);
                }
                inserted_count += 1;
            }
        }

        // 保留的旧题和自建题接在新版题目后面，避免它们占用同一题号。
        if is_official_update && is_existing_bank {
            let mut retained_stmt = tx
                .prepare(
                    "SELECT id FROM qb_questions
                     WHERE owner_space_id = ?1 AND bank_id = ?2
                       AND deleted_at IS NULL AND (?3 = 0 OR fingerprint NOT LIKE 'official:%')
                     ORDER BY order_in_bank ASC, created_at ASC, id ASC",
                )
                .map_err(|e| format!("查询保留题目顺序失败：{e}"))?;
            let retained = retained_stmt
                .query_map(params![&space, &target_bank_id, remove_obsolete_official], |row| row.get::<_, String>(0))
                .map_err(|e| format!("遍历保留题目失败：{e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("读取保留题目失败：{e}"))?;
            drop(retained_stmt);
            for (offset, qid) in retained.into_iter().filter(|id| !seen_official_qids.contains(id)).enumerate() {
                let desired_order = incoming_len + (offset as i64) + 1;
                tx.execute(
                    "UPDATE qb_questions SET order_in_bank = ?1 WHERE id = ?2 AND order_in_bank <> ?1",
                    params![desired_order, qid],
                )
                .map_err(|e| format!("调整保留题目顺序失败：{e}"))?;
            }
        }

        // 若启用「移除官方已下线旧题」，仅软删除 official:* 前缀且新版不再包含的旧题，绝不触碰用户自建题与历史学习事件。
        if is_official_update && is_existing_bank && remove_obsolete_official {
            let mut obsolete_stmt = tx
                .prepare(
                    "SELECT id FROM qb_questions
                     WHERE owner_space_id = ?1 AND bank_id = ?2
                       AND deleted_at IS NULL AND fingerprint LIKE 'official:%'",
                )
                .map_err(|e| format!("扫描已下线官方题目失败：{}", e))?;
            let mut obsolete_ids = obsolete_stmt
                .query_map(params![&space, &target_bank_id], |row| row.get::<_, String>(0))
                .map_err(|e| format!("读取已下线官方题目失败：{}", e))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("读取已下线官方题目失败：{e}"))?;
            obsolete_ids.retain(|qid| !seen_official_qids.contains(qid));
            drop(obsolete_stmt);

            for obsolete_qid in &obsolete_ids {
                tx.execute(
                    "UPDATE qb_questions
                     SET deleted_at = ?1, updated_at = ?1, revision = revision + 1
                     WHERE id = ?2 AND owner_space_id = ?3 AND bank_id = ?4 AND deleted_at IS NULL",
                    params![&now_iso, obsolete_qid, &space, &target_bank_id],
                )
                .map_err(|e| format!("软删除已下线官方题目失败：{}", e))?;
                removed_count += 1;
            }

            // 清理引用到已软删题目的活跃练习断点，避免恢复断点时因缺题报错。
            if !obsolete_ids.is_empty() {
                tx.execute(
                    "UPDATE qb_practice_sessions
                     SET status = 'completed', updated_at = ?1
                     WHERE owner_space_id = ?2 AND bank_id = ?3 AND status = 'active'
                       AND EXISTS (
                           SELECT 1 FROM qb_practice_slots s
                           JOIN qb_questions q ON q.id = s.question_id
                           WHERE s.session_id = qb_practice_sessions.id
                             AND q.deleted_at IS NOT NULL
                       )",
                    params![&now_iso, &space, &target_bank_id],
                )
                .map_err(|e| format!("清理失效练习断点失败：{}", e))?;
            }
        }

        if is_existing_bank && (clean_official_item.is_some() || clean_official_ver.is_some() || clean_official_sha.is_some()) {
            let clean_desc = description.as_deref().map(str::trim);
            tx.execute(
                "UPDATE qb_banks SET
                    official_item_id = COALESCE(?1, official_item_id),
                    official_version = COALESCE(?2, official_version),
                    official_content_sha256 = COALESCE(?3, official_content_sha256),
                    description = CASE WHEN ?4 IS NULL THEN description ELSE NULLIF(?4, '') END,
                    updated_at = ?5,
                    revision = revision + 1
                 WHERE id = ?6",
                params![
                    clean_official_item,
                    clean_official_ver,
                    clean_official_sha,
                    clean_desc,
                    now_iso,
                    target_bank_id
                ],
            )
            .map_err(|e| format!("更新官方题库元数据失败：{}", e))?;
        } else {
            tx.execute(
                "UPDATE qb_banks SET updated_at = ?1, revision = revision + 1 WHERE id = ?2",
                params![now_iso, target_bank_id],
            )
            .map_err(|e| format!("更新题库时间戳失败：{}", e))?;
        }

        Ok(ImportCommitResult {
            bank_id: target_bank_id,
            bank_name: target_bank_name,
            inserted_count,
            updated_count,
            skipped_count,
            removed_count,
            truncated_tail_ignored,
            warning_count,
        })
    })
    .await
}

fn is_active_bank(conn: &Connection, bank_id: &str) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM qb_banks WHERE id = ?1 AND owner_space_id = ?2 AND deleted_at IS NULL)",
        params![bank_id, active_owner_space_id(conn)?],
        |row| row.get(0),
    )
    .map_err(|e| format!("查询题库存在性失败：{}", e))
}

/// 更新题库配置（名称、目标考试日、每日计划、默认选项乱序、连续答对消错阈值）。
pub async fn update_bank(
    db: &Database,
    input: UpdateBankInput,
) -> Result<Option<QuestionBankSummary>, String> {
    let now = now_shanghai();
    let now_iso = now.format("%Y-%m-%dT%H:%M:%S+08:00").to_string();
    let bank_id = input.bank_id.clone();

    db.write_tx(move |tx| {
        if !is_active_bank(tx, &bank_id)? {
            return Ok(None);
        }
        if let Some(item_id) = input.official_item_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            check_official_target(tx, &bank_id, item_id, input.official_version)?;
        }

        if let Some(name) = input.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            tx.execute(
                "UPDATE qb_banks SET name = ?1 WHERE id = ?2",
                params![name, &bank_id],
            )
            .map_err(|e| format!("更新题库名称失败：{}", e))?;
        }
        if let Some(desc) = input.description {
            let val = desc.trim();
            let opt = if val.is_empty() { None } else { Some(val) };
            tx.execute(
                "UPDATE qb_banks SET description = ?1 WHERE id = ?2",
                params![opt, &bank_id],
            )
            .map_err(|e| format!("更新题库简介失败：{}", e))?;
        }
        if let Some(limit) = input.daily_new_limit {
            tx.execute(
                "UPDATE qb_banks SET daily_new_limit = ?1 WHERE id = ?2",
                params![limit.min(500), &bank_id],
            )
            .map_err(|e| format!("更新每日新题量失败：{e}"))?;
        }
        if let Some(mode) = input.daily_plan_mode.as_deref().map(str::trim) {
            if matches!(mode, "auto" | "custom") {
                tx.execute(
                    "UPDATE qb_banks SET daily_plan_mode = ?1 WHERE id = ?2",
                    params![mode, &bank_id],
                )
                .map_err(|e| format!("更新每日计划模式失败：{e}"))?;
            }
        }
        if let Some(buffer_days) = input.exam_finish_buffer_days {
            tx.execute(
                "UPDATE qb_banks SET exam_finish_buffer_days = ?1 WHERE id = ?2",
                params![buffer_days.clamp(1, 30), &bank_id],
            )
            .map_err(|e| format!("更新考前预留天数失败：{e}"))?;
        }
        if let Some(exam) = &input.linked_exam {
            exams::bind_bank_exam_on_tx(tx, &bank_id, exam, &now_iso)?;
        } else if let Some(date_raw) = input.target_exam_date {
            let val = date_raw.trim();
            let opt = if val.is_empty() { None } else { Some(val) };
            tx.execute(
                "UPDATE qb_banks SET target_exam_date = ?1 WHERE id = ?2",
                params![opt, &bank_id],
            )
            .map_err(|e| format!("更新考试日期失败：{}", e))?;
            tx.execute("DELETE FROM qb_bank_exam_links WHERE bank_id = ?1", [&bank_id])
                .map_err(|e| format!("解除考试关联失败：{}", e))?;
        }
        if let Some(shuffle) = input.shuffle_options_default {
            tx.execute(
                "UPDATE qb_banks SET shuffle_options_default = ?1 WHERE id = ?2",
                params![if shuffle { 1 } else { 0 }, &bank_id],
            )
            .map_err(|e| format!("更新选项乱序开关失败：{}", e))?;
        }
        if let Some(streak) = input.wrong_auto_resolve_streak {
            let clamped = streak.clamp(1, 10) as i64;
            tx.execute(
                "UPDATE qb_banks SET wrong_auto_resolve_streak = ?1 WHERE id = ?2",
                params![clamped, &bank_id],
            )
            .map_err(|e| format!("更新错题自动移出阈值失败：{}", e))?;
        }
        if let Some(item_id) = input
            .official_item_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            tx.execute(
                "UPDATE qb_banks SET official_item_id = ?1 WHERE id = ?2",
                params![item_id, &bank_id],
            )
            .map_err(|e| format!("更新官方题库关联标识失败：{}", e))?;
        }
        if let Some(ver) = input.official_version {
            tx.execute(
                "UPDATE qb_banks SET official_version = ?1 WHERE id = ?2",
                params![ver as i64, &bank_id],
            )
            .map_err(|e| format!("更新官方题库版本号失败：{}", e))?;
        }
        if let Some(sha) = input
            .official_content_sha256
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            tx.execute(
                "UPDATE qb_banks SET official_content_sha256 = ?1 WHERE id = ?2",
                params![sha, &bank_id],
            )
            .map_err(|e| format!("更新官方题库内容摘要失败：{}", e))?;
        }

        tx.execute(
            "UPDATE qb_banks SET updated_at = ?1, revision = revision + 1 WHERE id = ?2",
            params![&now_iso, &bank_id],
        )
        .map_err(|e| format!("更新题库修改时间失败：{}", e))?;

        load_single_bank_on_conn(tx, &bank_id, now)
    })
    .await
}

/// 软删除整个题库（触发器精确清理 FTS5，但保留 `qb_learning_events` 历史记录避免资产级联丢失）。
pub async fn delete_bank(db: &Database, bank_id: String) -> Result<bool, String> {
    let now_iso = now_iso_shanghai();
    db.write_tx(move |tx| {
        let space = active_owner_space_id(tx)?;
        tx.execute(
            "UPDATE qb_questions
             SET deleted_at = ?1, updated_at = ?1, revision = revision + 1
             WHERE bank_id = ?2 AND owner_space_id = ?3 AND deleted_at IS NULL",
            params![&now_iso, &bank_id, &space],
        )
        .map_err(|e| format!("软删除题库题目失败：{}", e))?;
        let deleted = tx
            .execute(
                "UPDATE qb_banks
                 SET deleted_at = ?1, updated_at = ?1, revision = revision + 1
                 WHERE id = ?2 AND owner_space_id = ?3 AND deleted_at IS NULL",
                params![&now_iso, &bank_id, &space],
            )
            .map_err(|e| format!("软删除题库失败：{}", e))?;
        Ok(deleted > 0)
    })
    .await
}

/// 重置单个题库的学习进度（或仅清空错题标记），并写入 `bank_progress_reset` 不可变事件。
pub async fn reset_bank_progress(
    db: &Database,
    bank_id: String,
    wrong_only: bool,
) -> Result<usize, String> {
    let now_iso = now_iso_shanghai();
    db.write_tx(move |tx| {
        if !is_active_bank(tx, &bank_id)? {
            return Err("题库不存在".into());
        }
        let affected = if wrong_only {
            tx.execute(
                "UPDATE qb_question_states SET is_wrong = 0, wrong_reason = NULL, consecutive_correct = 0 WHERE bank_id = ?1 AND is_wrong = 1",
                [&bank_id],
            )
            .map_err(|e| format!("清空题库错题本失败：{}", e))?
        } else {
            let a = tx
                .execute(
                    "UPDATE qb_question_states
                     SET attempts_count = 0,
                         correct_count = 0,
                         wrong_count = 0,
                         consecutive_correct = 0,
                         is_wrong = 0,
                         wrong_reason = NULL,
                         last_result = NULL,
                         last_answered_at = NULL,
                         srs_stage = 0,
                         srs_ease = 2.5,
                         srs_interval_minutes = 0,
                         srs_due_at = NULL
                     WHERE bank_id = ?1",
                    [&bank_id],
                )
                .map_err(|e| format!("重置题库学习进度失败：{}", e))?;
            tx.execute(
                "DELETE FROM qb_practice_sessions WHERE bank_id = ?1",
                [&bank_id],
            )
            .map_err(|e| format!("清理题库练习断点失败：{}", e))?;
            tx.execute("DELETE FROM qb_review_logs WHERE bank_id = ?1", [&bank_id])
                .map_err(|e| format!("清理题库作答日志失败：{}", e))?;
            a
        };
        append_learning_event_on_tx(
            tx,
            &bank_id,
            "*",
            "bank_progress_reset",
            None,
            None,
            None,
            None,
            Some(wrong_only),
            &now_iso,
        )?;
        tx.execute(
            "UPDATE qb_banks SET updated_at = ?1, revision = revision + 1 WHERE id = ?2",
            params![now_iso, bank_id],
        )
        .map_err(|e| format!("更新题库时间戳失败：{}", e))?;
        Ok(affected)
    })
    .await
}

/// 手动新建或编辑单道题目（若未指定 `bank_id`，可自动新建题库）。
pub async fn upsert_question(
    db: &Database,
    input: UpsertQuestionInput,
) -> Result<QuestionItem, String> {
    let now = now_shanghai();
    let now_iso = now.format("%Y-%m-%dT%H:%M:%S+08:00").to_string();

    db.write_tx(move |tx| {
        let space = active_owner_space_id(tx)?;
        let stem = input.stem.trim().to_string();
        let type_label = resolve_type_label(input.question_type, input.type_label.as_deref());
        let chapter = input.chapter.unwrap_or_default().trim().to_string();
        let section = input.section.unwrap_or_default().trim().to_string();
        let options = input.options.unwrap_or_default();
        let options_json = if options.is_empty() {
            None
        } else {
            Some(
                serde_json::to_string(&options)
                    .map_err(|e| format!("序列化题目选项失败：{}", e))?,
            )
        };
        let answer_json = serde_json::to_string(&input.answer)
            .map_err(|e| format!("序列化题目答案失败：{}", e))?;
        let explanation = input
            .explanation
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let user_note = input
            .user_note
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let fingerprint = compute_question_fingerprint(input.question_type, &stem);

        let qid = if let Some(existing_id) = input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let bid = active_question_bank_id(tx, existing_id)?;
            tx.execute(
                "UPDATE qb_questions
                 SET question_type = ?1, type_label = ?2, chapter = ?3, section = ?4, stem = ?5,
                     options_json = ?6, answer_json = ?7, explanation = ?8,
                     user_note = COALESCE(?9, user_note), fingerprint = ?10,
                     updated_at = ?11, revision = revision + 1
                 WHERE id = ?12",
                params![
                    input.question_type.as_db_str(),
                    type_label,
                    chapter,
                    section,
                    stem,
                    options_json,
                    answer_json,
                    explanation,
                    user_note,
                    fingerprint,
                    now_iso,
                    existing_id
                ],
            )
            .map_err(|e| format!("更新题目失败（可能与同库另一题重复）：{}", e))?;
            tx.execute(
                "UPDATE qb_banks SET updated_at = ?1, revision = revision + 1 WHERE id = ?2",
                params![now_iso, bid],
            )
            .map_err(|e| format!("更新题库时间失败：{}", e))?;
            existing_id.to_string()
        } else {
            let target_bank_id = if let Some(bid) = input
                .bank_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if !is_active_bank(tx, bid)? {
                    return Err("目标题库不存在".to_string());
                }
                bid.to_string()
            } else {
                let bid = generate_id("bank");
                let bname = input
                    .new_bank_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("我的自建题库");
                tx.execute(
                    "INSERT INTO qb_banks (
                        id, owner_space_id, name, description, target_exam_date,
                        shuffle_options_default, wrong_auto_resolve_streak, created_at, updated_at, revision
                     ) VALUES (?1, ?2, ?3, NULL, NULL, 0, 2, ?4, ?4, 1)",
                    params![bid, &space, bname, now_iso],
                )
                .map_err(|e| format!("新建题库失败：{}", e))?;
                bid
            };

            let next_order: i64 = tx
                .query_row(
                    "SELECT COALESCE(MAX(order_in_bank), 0) + 1 FROM qb_questions WHERE bank_id = ?1 AND deleted_at IS NULL",
                    [&target_bank_id],
                    |row| row.get(0),
                )
                .unwrap_or(1);
            let new_id = generate_id("q");
            tx.execute(
                "INSERT INTO qb_questions (
                    id, owner_space_id, bank_id, question_type, type_label, chapter, section, order_in_bank,
                    stem, options_json, answer_json, explanation, user_note, media_json,
                    fingerprint, created_at, updated_at, revision
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, NULL, ?14, ?15, ?15, 1)",
                params![
                    new_id,
                    &space,
                    target_bank_id,
                    input.question_type.as_db_str(),
                    type_label,
                    chapter,
                    section,
                    next_order,
                    stem,
                    options_json,
                    answer_json,
                    explanation,
                    user_note,
                    fingerprint,
                    now_iso
                ],
            )
            .map_err(|e| format!("新增题目失败（题库中可能已存在相同题干）：{}", e))?;
            tx.execute(
                "UPDATE qb_banks SET updated_at = ?1, revision = revision + 1 WHERE id = ?2",
                params![now_iso, target_bank_id],
            )
            .map_err(|e| format!("更新题库时间失败：{}", e))?;
            new_id
        };

        load_question_by_id_on_conn(tx, &qid, &now_iso)?
            .ok_or_else(|| "保存后读取题目失败".to_string())
    })
    .await
}

/// 软删除单道题目（移出 FTS5 与题单，但不级联删除 `qb_learning_events` 历史学习记录）。
pub async fn delete_question(db: &Database, question_id: String) -> Result<bool, String> {
    let now_iso = now_iso_shanghai();
    db.write_tx(move |tx| {
        let space = active_owner_space_id(tx)?;
        let deleted = tx
            .execute(
                "UPDATE qb_questions
                 SET deleted_at = ?1, updated_at = ?1, revision = revision + 1
                 WHERE id = ?2 AND owner_space_id = ?3 AND deleted_at IS NULL",
                params![&now_iso, &question_id, &space],
            )
            .map_err(|e| format!("软删除题目失败：{}", e))?;
        Ok(deleted > 0)
    })
    .await
}

fn active_question_bank_id(conn: &Connection, question_id: &str) -> Result<String, String> {
    conn.query_row(
        "SELECT q.bank_id FROM qb_questions q JOIN qb_banks b ON b.id = q.bank_id
         WHERE q.id = ?1 AND q.owner_space_id = ?2 AND b.owner_space_id = ?2
           AND q.deleted_at IS NULL AND b.deleted_at IS NULL",
        params![question_id, active_owner_space_id(conn)?],
        |row| row.get(0),
    )
    .optional()
    .map_err(|e| format!("查询题目失败：{}", e))?
    .ok_or_else(|| "题目不存在".to_string())
}

/// 切换或设置题目收藏状态，并追加 `favorite_set` 不可变学习事件。
pub async fn toggle_favorite(
    db: &Database,
    question_id: String,
    desired: Option<bool>,
) -> Result<QuestionStateView, String> {
    let now_iso = now_iso_shanghai();
    db.write_tx(move |tx| {
        let bank_id = active_question_bank_id(tx, &question_id)?;

        ensure_question_state_row(tx, &question_id, &bank_id)?;
        let current: i64 = tx
            .query_row(
                "SELECT is_favorite FROM qb_question_states WHERE question_id = ?1",
                [&question_id],
                |row| row.get(0),
            )
            .unwrap_or(0);
        let next = desired.unwrap_or(current == 0);
        tx.execute(
            "UPDATE qb_question_states SET is_favorite = ?1 WHERE question_id = ?2",
            params![if next { 1 } else { 0 }, &question_id],
        )
        .map_err(|e| format!("更新收藏状态失败：{}", e))?;
        append_learning_event_on_tx(
            tx,
            &bank_id,
            &question_id,
            "favorite_set",
            None,
            None,
            None,
            None,
            Some(next),
            &now_iso,
        )?;
        load_question_state_on_conn(tx, &question_id, &now_iso)
    })
    .await
}

/// 更新单题个人笔记（自动同步至 FTS5 索引，支持搜题检索笔记关键词）。
pub async fn update_note(
    db: &Database,
    question_id: String,
    note: String,
) -> Result<Option<String>, String> {
    let now_iso = now_iso_shanghai();
    db.write_tx(move |tx| {
        let clean = note.trim();
        let val = if clean.is_empty() {
            None
        } else {
            Some(clean.to_string())
        };
        let updated = tx
            .execute(
                "UPDATE qb_questions
                 SET user_note = ?1, updated_at = ?2, revision = revision + 1
                 WHERE id = ?3 AND owner_space_id = ?4 AND deleted_at IS NULL",
                params![val, now_iso, question_id, active_owner_space_id(tx)?],
            )
            .map_err(|e| format!("保存个人笔记失败：{}", e))?;
        if updated == 0 {
            return Err("题目不存在".to_string());
        }
        Ok(val)
    })
    .await
}

/// 手动将题目移出错题本，并追加 `wrong_dismiss` 不可变学习事件。
pub async fn remove_from_wrong(
    db: &Database,
    question_id: String,
) -> Result<QuestionStateView, String> {
    let now_iso = now_iso_shanghai();
    db.write_tx(move |tx| {
        let bank_id = active_question_bank_id(tx, &question_id)?;
        ensure_question_state_row(tx, &question_id, &bank_id)?;
        tx.execute(
            "UPDATE qb_question_states SET is_wrong = 0, wrong_reason = NULL WHERE question_id = ?1",
            [&question_id],
        )
        .map_err(|e| format!("移出错题本失败：{}", e))?;
        append_learning_event_on_tx(
            tx,
            &bank_id,
            &question_id,
            "wrong_dismiss",
            None,
            None,
            None,
            None,
            None,
            &now_iso,
        )?;
        load_question_state_on_conn(tx, &question_id, &now_iso)
    })
    .await
}

/// 全库或单库关键词搜题与分页浏览（SQLite FTS5 trigram + 1~2 字短词自动回退 LIKE 混合检索）。
pub async fn search_questions(
    db: &Database,
    input: SearchQuestionsInput,
) -> Result<SearchQuestionsResult, String> {
    let now_iso = now_iso_shanghai();
    let limit = input.limit.unwrap_or(60).clamp(1, 200) as i64;
    let offset = input.offset.unwrap_or(0) as i64;
    let query_trimmed = input.query.trim().to_string();

    db.read(move |conn| {
        let tokens: Vec<String> = query_trimmed
            .split_whitespace()
            .filter(|t| !t.is_empty())
            .map(ToOwned::to_owned)
            .collect();

        // 若没有关键词但设置了筛选条件（如按库/按章/错题/收藏/题型浏览），走常规筛选查询
        let can_use_fts = !tokens.is_empty() && tokens.iter().all(|t| t.chars().count() >= 3);

        if can_use_fts {
            let fts_expr = tokens
                .iter()
                .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
                .collect::<Vec<_>>()
                .join(" AND ");
            let (fts_items, total_matched) = query_questions_fts(
                conn,
                &fts_expr,
                input.bank_id.as_deref(),
                input.chapter.as_deref(),
                input.question_type,
                input.type_label.as_deref(),
                input.only_wrong.unwrap_or(false),
                input.only_favorite.unwrap_or(false),
                limit,
                offset,
                &now_iso,
            )?;
            if total_matched > 0 {
                return Ok(SearchQuestionsResult {
                    items: fts_items,
                    total_matched,
                    used_fts: true,
                });
            }
        }

        let (like_items, total_matched) = query_questions_like(
            conn,
            &tokens,
            input.bank_id.as_deref(),
            input.chapter.as_deref(),
            input.question_type,
            input.type_label.as_deref(),
            input.only_wrong.unwrap_or(false),
            input.only_favorite.unwrap_or(false),
            limit,
            offset,
            &now_iso,
        )?;
        Ok(SearchQuestionsResult {
            items: like_items,
            total_matched,
            used_fts: false,
        })
    })
    .await
}

fn append_chapter_filter_sql(
    sql: &mut String,
    bind_values: &mut Vec<rusqlite::types::Value>,
    chapter: Option<&str>,
) {
    if let Some(ch) = chapter.map(str::trim).filter(|s| !s.is_empty()) {
        if ch == "未分章" {
            sql.push_str(" AND q.chapter = ''");
        } else {
            bind_values.push(ch.to_string().into());
            sql.push_str(&format!(" AND q.chapter = ?{}", bind_values.len()));
        }
    }
}

fn query_questions_fts(
    conn: &Connection,
    fts_expr: &str,
    bank_id: Option<&str>,
    chapter: Option<&str>,
    qtype: Option<QuestionType>,
    type_label: Option<&str>,
    only_wrong: bool,
    only_favorite: bool,
    limit: i64,
    offset: i64,
    now_iso: &str,
) -> Result<(Vec<QuestionItem>, usize), String> {
    let space = active_owner_space_id(conn)?;
    let mut from_where = String::from(
        " FROM qb_questions_fts f
          JOIN qb_questions q ON q.rowid = f.rowid
          JOIN qb_banks b ON b.id = q.bank_id
          LEFT JOIN qb_question_states s ON s.question_id = q.id
          WHERE qb_questions_fts MATCH ?1 AND q.owner_space_id = ?2
            AND q.deleted_at IS NULL AND b.deleted_at IS NULL",
    );
    let mut bind_values: Vec<rusqlite::types::Value> = vec![fts_expr.to_string().into(), space.into()];

    if let Some(bid) = bank_id.map(str::trim).filter(|s| !s.is_empty()) {
        bind_values.push(bid.to_string().into());
        from_where.push_str(&format!(" AND q.bank_id = ?{}", bind_values.len()));
    }
    append_chapter_filter_sql(&mut from_where, &mut bind_values, chapter);
    if let Some(qt) = qtype {
        bind_values.push(qt.as_db_str().to_string().into());
        from_where.push_str(&format!(" AND q.question_type = ?{}", bind_values.len()));
    }
    if let Some(tl) = type_label.map(str::trim).filter(|s| !s.is_empty()) {
        bind_values.push(tl.to_string().into());
        from_where.push_str(&format!(" AND q.type_label = ?{}", bind_values.len()));
    }
    if only_wrong {
        from_where.push_str(" AND COALESCE(s.is_wrong, 0) = 1");
    }
    if only_favorite {
        from_where.push_str(" AND COALESCE(s.is_favorite, 0) = 1");
    }

    let count_sql = format!("SELECT COUNT(*){}", from_where);
    let total_matched: usize = conn
        .query_row(
            &count_sql,
            rusqlite::params_from_iter(bind_values.iter()),
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| format!("统计 FTS5 搜题总数失败：{}", e))?
        .max(0) as usize;
    if total_matched == 0 {
        return Ok((Vec::new(), 0));
    }

    let mut select_sql = format!(
        "SELECT
            q.id, q.bank_id, b.name, q.question_type, q.chapter, q.section, q.order_in_bank,
            q.stem, q.options_json, q.answer_json, q.explanation, q.user_note,
            q.created_at, q.updated_at,
            COALESCE(s.attempts_count, 0), COALESCE(s.correct_count, 0), COALESCE(s.wrong_count, 0),
            COALESCE(s.consecutive_correct, 0), COALESCE(s.is_wrong, 0), COALESCE(s.is_favorite, 0),
            s.last_result, s.last_answered_at,
            COALESCE(s.srs_stage, 0), COALESCE(s.srs_ease, 2.5), COALESCE(s.srs_interval_minutes, 0),
            s.srs_due_at, q.type_label, s.wrong_reason{}",
        from_where
    );
    bind_values.push(limit.into());
    let limit_idx = bind_values.len();
    bind_values.push(offset.into());
    let offset_idx = bind_values.len();
    select_sql.push_str(&format!(
        " ORDER BY bm25(qb_questions_fts) ASC LIMIT ?{} OFFSET ?{}",
        limit_idx, offset_idx
    ));

    let mut stmt = conn
        .prepare(&select_sql)
        .map_err(|e| format!("准备 FTS5 搜题语句失败：{}", e))?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(bind_values.iter()), |row| {
            map_question_row(row, now_iso)
        })
        .map_err(|e| format!("执行 FTS5 搜题失败：{}", e))?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| format!("读取 FTS5 搜题结果失败：{}", e))?);
    }
    Ok((out, total_matched))
}

fn query_questions_like(
    conn: &Connection,
    tokens: &[String],
    bank_id: Option<&str>,
    chapter: Option<&str>,
    qtype: Option<QuestionType>,
    type_label: Option<&str>,
    only_wrong: bool,
    only_favorite: bool,
    limit: i64,
    offset: i64,
    now_iso: &str,
) -> Result<(Vec<QuestionItem>, usize), String> {
    let space = active_owner_space_id(conn)?;
    let mut from_where = String::from(
        " FROM qb_questions q
          JOIN qb_banks b ON b.id = q.bank_id
          LEFT JOIN qb_question_states s ON s.question_id = q.id
          WHERE q.owner_space_id = ?1 AND q.deleted_at IS NULL AND b.deleted_at IS NULL",
    );
    let mut bind_values: Vec<rusqlite::types::Value> = vec![space.into()];

    if let Some(bid) = bank_id.map(str::trim).filter(|s| !s.is_empty()) {
        bind_values.push(bid.to_string().into());
        from_where.push_str(&format!(" AND q.bank_id = ?{}", bind_values.len()));
    }
    append_chapter_filter_sql(&mut from_where, &mut bind_values, chapter);
    if let Some(qt) = qtype {
        bind_values.push(qt.as_db_str().to_string().into());
        from_where.push_str(&format!(" AND q.question_type = ?{}", bind_values.len()));
    }
    if let Some(tl) = type_label.map(str::trim).filter(|s| !s.is_empty()) {
        bind_values.push(tl.to_string().into());
        from_where.push_str(&format!(" AND q.type_label = ?{}", bind_values.len()));
    }
    if only_wrong {
        from_where.push_str(" AND COALESCE(s.is_wrong, 0) = 1");
    }
    if only_favorite {
        from_where.push_str(" AND COALESCE(s.is_favorite, 0) = 1");
    }

    for token in tokens {
        let escaped = token
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let pattern = format!("%{}%", escaped);
        bind_values.push(pattern.into());
        let idx = bind_values.len();
        from_where.push_str(&format!(
            " AND (q.stem LIKE ?{0} ESCAPE '\\' OR COALESCE(q.options_json, '') LIKE ?{0} ESCAPE '\\' OR COALESCE(q.explanation, '') LIKE ?{0} ESCAPE '\\' OR COALESCE(q.user_note, '') LIKE ?{0} ESCAPE '\\' OR q.chapter LIKE ?{0} ESCAPE '\\' OR q.section LIKE ?{0} ESCAPE '\\' OR q.type_label LIKE ?{0} ESCAPE '\\')",
            idx
        ));
    }

    let count_sql = format!("SELECT COUNT(*){}", from_where);
    let total_matched: usize = conn
        .query_row(
            &count_sql,
            rusqlite::params_from_iter(bind_values.iter()),
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| format!("统计搜题总数失败：{}", e))?
        .max(0) as usize;
    if total_matched == 0 {
        return Ok((Vec::new(), 0));
    }

    let mut select_sql = format!(
        "SELECT
            q.id, q.bank_id, b.name, q.question_type, q.chapter, q.section, q.order_in_bank,
            q.stem, q.options_json, q.answer_json, q.explanation, q.user_note,
            q.created_at, q.updated_at,
            COALESCE(s.attempts_count, 0), COALESCE(s.correct_count, 0), COALESCE(s.wrong_count, 0),
            COALESCE(s.consecutive_correct, 0), COALESCE(s.is_wrong, 0), COALESCE(s.is_favorite, 0),
            s.last_result, s.last_answered_at,
            COALESCE(s.srs_stage, 0), COALESCE(s.srs_ease, 2.5), COALESCE(s.srs_interval_minutes, 0),
            s.srs_due_at, q.type_label, s.wrong_reason{}",
        from_where
    );
    bind_values.push(limit.into());
    let limit_idx = bind_values.len();
    bind_values.push(offset.into());
    let offset_idx = bind_values.len();
    select_sql.push_str(&format!(
        " ORDER BY q.order_in_bank ASC LIMIT ?{} OFFSET ?{}",
        limit_idx, offset_idx
    ));

    let mut stmt = conn
        .prepare(&select_sql)
        .map_err(|e| format!("准备搜题查询失败：{}", e))?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(bind_values.iter()), |row| {
            map_question_row(row, now_iso)
        })
        .map_err(|e| format!("执行搜题查询失败：{}", e))?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| format!("读取搜题结果失败：{}", e))?);
    }
    Ok((out, total_matched))
}

/// 读取题库内全部题目（用于导出备份与分享）。
pub async fn load_bank_with_all_questions(
    db: &Database,
    bank_id: String,
) -> Result<Option<(QuestionBankSummary, Vec<QuestionItem>)>, String> {
    let now = now_shanghai();
    let now_iso = now.format("%Y-%m-%dT%H:%M:%S+08:00").to_string();

    db.read(move |conn| {
        let Some(bank) = load_single_bank_on_conn(conn, &bank_id, now)? else {
            return Ok(None);
        };
        let mut stmt = conn
            .prepare(
                "SELECT
                    q.id, q.bank_id, b.name, q.question_type, q.chapter, q.section, q.order_in_bank,
                    q.stem, q.options_json, q.answer_json, q.explanation, q.user_note,
                    q.created_at, q.updated_at,
                    COALESCE(s.attempts_count, 0), COALESCE(s.correct_count, 0), COALESCE(s.wrong_count, 0),
                    COALESCE(s.consecutive_correct, 0), COALESCE(s.is_wrong, 0), COALESCE(s.is_favorite, 0),
                    s.last_result, s.last_answered_at,
                    COALESCE(s.srs_stage, 0), COALESCE(s.srs_ease, 2.5), COALESCE(s.srs_interval_minutes, 0),
                    s.srs_due_at, q.type_label, s.wrong_reason
                 FROM qb_questions q
                 JOIN qb_banks b ON b.id = q.bank_id
                 LEFT JOIN qb_question_states s ON s.question_id = q.id
                 WHERE q.bank_id = ?1 AND q.deleted_at IS NULL
                 ORDER BY q.order_in_bank ASC",
            )
            .map_err(|e| format!("读取题库全部题目失败：{}", e))?;
        let rows = stmt
            .query_map([&bank_id], |row| map_question_row(row, &now_iso))
            .map_err(|e| format!("遍历导出题目失败：{}", e))?;
        let mut questions = Vec::new();
        for r in rows {
            questions.push(r.map_err(|e| format!("解析导出题目失败：{}", e))?);
        }
        Ok(Some((bank, questions)))
    })
    .await
}

#[path = "repository/practice_session.rs"]
mod practice_session;
pub use practice_session::start_or_resume_practice_session;

fn map_practice_slot(row: &Row<'_>) -> rusqlite::Result<PracticeSessionSlot> {
    let answer: Option<String> = row.get(3)?;
    let result: Option<String> = row.get(4)?;
    Ok(PracticeSessionSlot {
        id: row.get(0)?,
        question_id: row.get(1)?,
        is_retry: row.get(2)?,
        user_answer: answer.and_then(|value| serde_json::from_str(&value).ok()),
        result: result.as_deref().and_then(PracticeResult::from_db),
        rated_value: row.get(5)?,
        can_override_correct: row.get(6)?,
        revealed: row.get(7)?,
        review_log_id: row.get(8)?,
    })
}

const PRACTICE_SLOT_FIELDS: &str = "s.slot_id, s.question_id, s.retry_of IS NOT NULL,
    s.user_answer_json, s.result, s.rated_value, s.can_override, s.revealed, s.review_log_id";

fn load_practice_slots(conn: &Connection, session_id: &str) -> Result<Vec<PracticeSessionSlot>, String> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {PRACTICE_SLOT_FIELDS} FROM qb_practice_slots s
         JOIN qb_practice_sessions p ON p.id = s.session_id
         JOIN qb_questions q ON q.id = s.question_id AND q.owner_space_id = p.owner_space_id
         WHERE s.session_id = ?1 AND p.owner_space_id = ?2 AND q.deleted_at IS NULL
         ORDER BY s.position, s.slot_id",
    )).map_err(|err| format!("查询练习作答失败：{err}"))?;
    let rows = stmt.query_map(params![session_id, active_owner_space_id(conn)?], map_practice_slot)
        .map_err(|err| format!("读取练习作答失败：{err}"))?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|err| format!("解析练习作答失败：{err}"))
}

fn select_question_ids_for_mode(
    conn: &Connection,
    bank_id: &str,
    mode: PracticeMode,
    filter: &PracticeFilter,
    days_until_exam: Option<i64>,
    now: DateTime<FixedOffset>,
) -> Result<Vec<String>, String> {
    if let Some(custom_ids) = filter.custom_question_ids.as_ref() {
        // 全库搜题可以跨题库练习，但所有题目必须属于当前空间。
        let space = active_owner_space_id(conn)?;
        let mut seen = HashSet::new();
        let mut valid_ids = Vec::new();
        let mut stmt = conn
            .prepare(
                "SELECT q.id FROM qb_questions q JOIN qb_banks b ON b.id = q.bank_id
                 WHERE q.id = ?1 AND q.owner_space_id = ?2 AND b.owner_space_id = ?2
                   AND q.deleted_at IS NULL AND b.deleted_at IS NULL",
            )
            .map_err(|e| format!("校验自定义题单失败：{}", e))?;
        for raw_id in custom_ids {
            let trimmed = raw_id.trim();
            if trimmed.is_empty() || !seen.insert(trimmed.to_string()) {
                continue;
            }
            if let Ok(found) = stmt.query_row(params![trimmed, &space], |row| row.get::<_, String>(0)) {
                valid_ids.push(found);
            }
        }
        if mode == PracticeMode::Random || filter.shuffle_questions.unwrap_or(false) {
            shuffle_in_place(&mut valid_ids, 0x51a7);
        }
        if let Some(lim) = filter.limit {
            if lim > 0 && valid_ids.len() > lim {
                valid_ids.truncate(lim);
            }
        }
        return Ok(valid_ids);
    }

    let mut ids: Vec<String> = match mode {
        PracticeMode::Ebbinghaus => {
            if filter.advance_review_tomorrow.unwrap_or(false) {
                let tomorrow_cutoff = review_day_cutoff(now + Duration::days(1));
                let mut stmt = conn
                    .prepare(
                        "SELECT q.id
                         FROM qb_questions q
                         JOIN qb_question_states s ON s.question_id = q.id
                         WHERE q.bank_id = ?1 AND q.deleted_at IS NULL AND s.srs_due_at IS NOT NULL AND s.srs_due_at < ?2
                         ORDER BY s.srs_due_at ASC, q.order_in_bank ASC, q.id ASC",
                    )
                    .map_err(|e| format!("查询明日待复习队列失败：{e}"))?;
                let mut ids = stmt
                    .query_map(params![bank_id, tomorrow_cutoff], |row| row.get(0))
                    .and_then(|rows| rows.collect::<rusqlite::Result<Vec<String>>>())
                    .map_err(|e| format!("读取明日待复习队列失败：{e}"))?;
                if let Some(limit) = filter.limit.filter(|limit| *limit > 0) {
                    ids.truncate(limit);
                }
                return Ok(ids);
            }

            let mut reviews = conn
                .prepare(
                    "SELECT q.id
                     FROM qb_questions q
                     JOIN qb_question_states s ON s.question_id = q.id
                     WHERE q.bank_id = ?1 AND q.deleted_at IS NULL AND s.srs_due_at < ?2
                     ORDER BY s.srs_due_at ASC, q.order_in_bank ASC, q.id ASC",
                )
                .map_err(|e| format!("查询今日待复习队列失败：{e}"))?;
            let mut ids = reviews
                .query_map(params![bank_id, review_day_cutoff(now)], |row| row.get(0))
                .and_then(|rows| rows.collect::<rusqlite::Result<Vec<String>>>())
                .map_err(|e| format!("读取待复习队列失败：{e}"))?;
            let new_take = if let Some(extra_count) = filter.extra_new_count.filter(|n| *n > 0) {
                extra_count as u32
            } else {
                load_bank_daily_study_plan(conn, bank_id, days_until_exam, now)?.new_remaining
            };
            let mut new_questions = conn
                .prepare(
                    "SELECT q.id
                     FROM qb_questions q
                     LEFT JOIN qb_question_states s ON s.question_id = q.id
                     WHERE q.bank_id = ?1 AND q.deleted_at IS NULL AND COALESCE(s.attempts_count, 0) = 0
                     ORDER BY q.order_in_bank ASC, q.id ASC
                     LIMIT ?2",
                )
                .map_err(|e| format!("查询待学新题失败：{e}"))?;
            let new_ids = new_questions
                .query_map(params![bank_id, new_take], |row| row.get(0))
                .and_then(|rows| rows.collect::<rusqlite::Result<Vec<String>>>())
                .map_err(|e| format!("读取待学新题失败：{e}"))?;
            ids.extend(new_ids);
            if let Some(limit) = filter.limit.filter(|limit| *limit > 0) {
                ids.truncate(limit);
            }
            return Ok(ids);
        }
        PracticeMode::Wrong => {
            let mut stmt = conn
                .prepare(
                    "SELECT q.id
                     FROM qb_questions q
                     JOIN qb_question_states s ON s.question_id = q.id
                     WHERE q.bank_id = ?1 AND q.deleted_at IS NULL AND s.is_wrong = 1
                     ORDER BY s.wrong_count DESC, s.last_answered_at ASC, q.order_in_bank ASC",
                )
                .map_err(|e| format!("查询错题本失败：{}", e))?;
            let out: Vec<String> = stmt
                .query_map([bank_id], |row| row.get(0))
                .map_err(|e| format!("读取错题本失败：{}", e))?
                .flatten()
                .collect();
            out
        }
        PracticeMode::Favorite => {
            let mut stmt = conn
                .prepare(
                    "SELECT q.id
                     FROM qb_questions q
                     JOIN qb_question_states s ON s.question_id = q.id
                     WHERE q.bank_id = ?1 AND q.deleted_at IS NULL AND s.is_favorite = 1
                     ORDER BY q.order_in_bank ASC",
                )
                .map_err(|e| format!("查询收藏夹失败：{}", e))?;
            let out: Vec<String> = stmt
                .query_map([bank_id], |row| row.get(0))
                .map_err(|e| format!("读取收藏夹失败：{}", e))?
                .flatten()
                .collect();
            out
        }
        PracticeMode::Sequential | PracticeMode::Random | PracticeMode::Memorize | PracticeMode::Topic => {
            let mut sql = String::from(
                "SELECT q.id
                 FROM qb_questions q
                 LEFT JOIN qb_question_states s ON s.question_id = q.id
                 WHERE q.bank_id = ?1 AND q.deleted_at IS NULL",
            );
            let mut bind_values: Vec<rusqlite::types::Value> = vec![bank_id.to_string().into()];

            if !filter.chapters.is_empty() {
                let mut clauses = Vec::new();
                for ch in &filter.chapters {
                    if ch == "未分章" {
                        clauses.push("q.chapter = ''".to_string());
                    } else {
                        bind_values.push(ch.clone().into());
                        clauses.push(format!("q.chapter = ?{}", bind_values.len()));
                    }
                }
                sql.push_str(&format!(" AND ({})", clauses.join(" OR ")));
            }

            if !filter.sections.is_empty() {
                let mut clauses = Vec::new();
                for sec in &filter.sections {
                    bind_values.push(sec.clone().into());
                    clauses.push(format!("q.section = ?{}", bind_values.len()));
                }
                sql.push_str(&format!(" AND ({})", clauses.join(" OR ")));
            }

            if !filter.type_labels.is_empty() {
                let mut clauses = Vec::new();
                for tl in &filter.type_labels {
                    bind_values.push(tl.clone().into());
                    clauses.push(format!("q.type_label = ?{}", bind_values.len()));
                }
                sql.push_str(&format!(" AND ({})", clauses.join(" OR ")));
            }

            if !filter.question_types.is_empty() {
                let mut clauses = Vec::new();
                for qt in &filter.question_types {
                    bind_values.push(qt.as_db_str().to_string().into());
                    clauses.push(format!("q.question_type = ?{}", bind_values.len()));
                }
                sql.push_str(&format!(" AND ({})", clauses.join(" OR ")));
            }

            if filter.only_unanswered.unwrap_or(false) {
                sql.push_str(" AND COALESCE(s.attempts_count, 0) = 0");
            }
            if filter.only_wrong.unwrap_or(false) {
                sql.push_str(" AND COALESCE(s.is_wrong, 0) = 1");
            }

            sql.push_str(" ORDER BY q.order_in_bank ASC");
            let mut stmt = conn
                .prepare(&sql)
                .map_err(|e| format!("构建练习队列查询失败：{}", e))?;
            let out: Vec<String> = stmt
                .query_map(rusqlite::params_from_iter(bind_values.iter()), |row| {
                    row.get::<_, String>(0)
                })
                .map_err(|e| format!("读取练习队列失败：{}", e))?
                .flatten()
                .collect();
            out
        }
    };

    if mode == PracticeMode::Random || filter.shuffle_questions.unwrap_or(false) {
        shuffle_in_place(&mut ids, 0x51a7);
    }
    if let Some(lim) = filter.limit {
        if lim > 0 && ids.len() > lim {
            ids.truncate(lim);
        }
    }
    Ok(ids)
}

#[path = "repository/practice_answer.rs"]
mod practice_answer;

pub use practice_answer::{
    mark_practice_unknown, rate_memory, save_practice_slot, submit_answer, undo_practice_answer,
};

fn parse_shanghai_timestamp(raw: &str) -> Option<DateTime<FixedOffset>> {
    DateTime::parse_from_rfc3339(raw.trim()).ok()
}

// 全库校准与单库学习趋势必须使用同一批有效作答，避免旧空间或已删题目影响复习计划。
const REVIEW_LOGS_SQL: &str =
    "SELECT l.question_id, l.rating, l.is_correct, l.answered_at, l.result
     FROM qb_review_logs l
     JOIN qb_questions q ON q.id = l.question_id AND q.owner_space_id = l.owner_space_id
     JOIN qb_banks b ON b.id = q.bank_id AND b.owner_space_id = q.owner_space_id
     WHERE l.owner_space_id = ?1 AND (?2 IS NULL OR l.bank_id = ?2)
       AND l.is_in_session_retry = 0 AND q.deleted_at IS NULL AND b.deleted_at IS NULL
     ORDER BY l.question_id, l.answered_at, l.id";

/// 跨全部题库与全部正式作答模式采集近 90 天延迟回忆样本（≥12h），执行贝叶斯 MAP 全局个性化校准。
pub(super) fn global_recall_calibration(
    conn: &Connection,
    now: DateTime<FixedOffset>,
) -> GlobalCalibrationStats {
    let Ok(space) = active_owner_space_id(conn) else {
        return calibrate_global_recall_scale(&[]);
    };
    let Ok(mut stmt) = conn.prepare(REVIEW_LOGS_SQL) else {
        return calibrate_global_recall_scale(&[]);
    };
    let Ok(rows) = stmt.query_map(params![space, None::<String>], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, i64>(2)? != 0,
            row.get::<_, String>(3)?,
            row.get::<_, Option<String>>(4)?,
        ))
    }) else {
        return calibrate_global_recall_scale(&[]);
    };

    let mut samples: Vec<CalibrationSample> = Vec::new();
    let mut prev_qid: Option<String> = None;
    let mut prev_ts: Option<DateTime<FixedOffset>> = None;
    let mut stage = 0u32;

    for r in rows.flatten() {
        let (qid, rating, is_correct, answered_at, result) = r;
        let Some(ts) = parse_shanghai_timestamp(&answered_at) else {
            continue;
        };
        let outcome = match result.as_deref() {
            Some("correct") => 1.0,
            Some("partial") => 0.5,
            Some("wrong" | "unknown") => 0.0,
            _ => {
                if rating >= 3 || is_correct {
                    1.0
                } else if rating == 2 {
                    0.5
                } else {
                    0.0
                }
            }
        };

        let same_question = prev_qid.as_deref() == Some(qid.as_str());
        if !same_question {
            stage = 0;
        } else if let Some(pts) = prev_ts {
            let elapsed_minutes = (ts - pts).num_seconds() as f64 / 60.0;
            let age_days = ((now - ts).num_seconds() as f64 / 86400.0).max(0.0);
            if elapsed_minutes >= 720.0 && age_days <= 90.0 {
                samples.push(CalibrationSample {
                    elapsed_minutes,
                    expected_stability_minutes: baseline_stage_minutes(stage),
                    outcome,
                    age_days,
                });
            }
        }

        if outcome >= 0.99 {
            stage = stage.saturating_add(1);
        } else if outcome >= 0.49 {
            stage = stage.max(1);
        } else {
            stage = 0;
        }
        prev_qid = Some(qid);
        prev_ts = Some(ts);
    }

    calibrate_global_recall_scale(&samples)
}

/// 聚合艾宾浩斯记忆分析（`bank_id = None` 汇总全部题库，`Some(id)` 查看单库；均应用全库个性化校准倍率）。
pub async fn get_bank_memory_analytics(
    db: &Database,
    bank_id: Option<String>,
) -> Result<Option<BankMemoryAnalytics>, String> {
    let now = now_shanghai();
    let today = now.date_naive();
    let scoped_bank_id = bank_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    db.read(move |conn| {
        let space = active_owner_space_id(conn)?;
        let (target_exam_date, days_until_exam, total_questions): (Option<String>, Option<i64>, u32) =
            if let Some(ref bid) = scoped_bank_id {
                let bank_row: Option<Option<String>> = conn
                    .query_row(
                        "SELECT target_exam_date FROM qb_banks
                         WHERE id = ?1 AND owner_space_id = ?2 AND deleted_at IS NULL",
                        params![bid, &space],
                        |row| row.get::<_, Option<String>>(0),
                    )
                    .optional()
                    .map_err(|e| format!("查询题库信息失败：{}", e))?;
                let Some(exam_date) = bank_row else {
                    return Ok(None);
                };
                let total: u32 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM qb_questions
                         WHERE bank_id = ?1 AND owner_space_id = ?2 AND deleted_at IS NULL",
                        params![bid, &space],
                        |row| row.get::<_, i64>(0),
                    )
                    .map_err(|e| format!("统计题库总题数失败：{}", e))?
                    .max(0) as u32;
                let days = days_until_exam_date(exam_date.as_deref(), now);
                (exam_date, days, total)
            } else {
                let total: u32 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM qb_questions q JOIN qb_banks b ON b.id = q.bank_id
                         WHERE q.owner_space_id = ?1 AND b.owner_space_id = ?1
                           AND q.deleted_at IS NULL AND b.deleted_at IS NULL",
                        [&space],
                        |row| row.get::<_, i64>(0),
                    )
                    .map_err(|e| format!("统计全库总题数失败：{}", e))?
                    .max(0) as u32;
                let mut stmt = conn
                    .prepare("SELECT target_exam_date FROM qb_banks
                              WHERE owner_space_id = ?1 AND deleted_at IS NULL AND target_exam_date != ''")
                    .map_err(|e| format!("查询全库目标考试日失败：{}", e))?;
                let mut nearest: Option<i64> = None;
                let rows = stmt
                    .query_map([&space], |row| row.get::<_, String>(0))
                    .map_err(|e| format!("读取全库目标考试日失败：{}", e))?;
                for r in rows.flatten() {
                    if let Some(days) = days_until_exam_date(Some(&r), now) {
                        if days >= 0 {
                            nearest = Some(match nearest {
                                Some(prev) => prev.min(days),
                                None => days,
                            });
                        }
                    }
                }
                (None, nearest, total)
            };

        let calibration = global_recall_calibration(conn, now);
        let recall_scale = calibration.interval_scale;

        // 1. 初始化未来 14 天复习规划桶
        let mut forecast_14d: Vec<ReviewForecastPoint> = (0..14i64)
            .map(|offset| {
                let d = today + Duration::days(offset);
                let date_str = d.format("%Y-%m-%d").to_string();
                let is_exam_day = target_exam_date
                    .as_deref()
                    .map(str::trim)
                    .map(|ex| ex == date_str)
                    .unwrap_or(false);
                ReviewForecastPoint {
                    date: date_str,
                    label: d.format("%m-%d").to_string(),
                    due_count: 0,
                    overdue_count: 0,
                    due_now_count: 0,
                    is_exam_day,
                }
            })
            .collect();

        // 2. 扫描单题状态表：统计未来到期分布、4 阶段分布、当前实时保持率与遗忘曲线推演输入
        let mut stage_dist = MemoryStageDistribution::default();
        let mut state_rows_count = 0u32;
        let mut learned_count = 0u32;
        let mut due_now_count = 0u32;
        let mut due_today_count = 0u32;
        let mut overdue_count = 0u32;
        let mut learned_items: Vec<(i64, f64)> = Vec::new();
        let mut current_retention_sum = 0.0_f64;

        {
            let mut stmt = conn.prepare(
                "SELECT s.attempts_count, s.is_wrong, s.last_answered_at, s.srs_stage,
                        s.srs_ease, s.srs_interval_minutes, s.srs_due_at
                 FROM qb_question_states s
                 JOIN qb_questions q ON q.id = s.question_id AND q.owner_space_id = s.owner_space_id
                 JOIN qb_banks b ON b.id = q.bank_id AND b.owner_space_id = q.owner_space_id
                 WHERE s.owner_space_id = ?1 AND (?2 IS NULL OR s.bank_id = ?2)
                   AND q.deleted_at IS NULL AND b.deleted_at IS NULL",
            )
            .map_err(|e| format!("查询题库记忆状态失败：{}", e))?;

            let rows = stmt.query_map(params![&space, &scoped_bank_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?.max(0) as u32,
                    row.get::<_, i64>(1)? != 0,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, i64>(3)?.max(0) as u32,
                    row.get::<_, f64>(4)?,
                    row.get::<_, i64>(5)?.max(0),
                    row.get::<_, Option<String>>(6)?,
                ))
            }).map_err(|e| format!("读取题库记忆状态失败：{}", e))?;

            for row in rows {
                let (attempts, is_wrong, last_answered_at, stage, ease, interval_minutes, due_at) =
                    row.map_err(|e| format!("解析题库记忆状态失败：{}", e))?;
                state_rows_count = state_rows_count.saturating_add(1);

                if attempts == 0 {
                    stage_dist.unseen = stage_dist.unseen.saturating_add(1);
                } else {
                    learned_count = learned_count.saturating_add(1);
                    learned_items.push((interval_minutes, ease));

                    let elapsed_now = last_answered_at
                        .as_deref()
                        .and_then(parse_shanghai_timestamp)
                        .map(|ts| ((now - ts).num_seconds() as f64 / 60.0).max(0.0))
                        .unwrap_or(0.0);
                    current_retention_sum +=
                        estimate_item_retention(interval_minutes, ease, elapsed_now, recall_scale);

                    if stage >= 4 && !is_wrong {
                        stage_dist.long_term = stage_dist.long_term.saturating_add(1);
                    } else if (2..=3).contains(&stage) && !is_wrong {
                        stage_dist.medium_term = stage_dist.medium_term.saturating_add(1);
                    } else {
                        stage_dist.short_term = stage_dist.short_term.saturating_add(1);
                    }
                }

                let Some(due_date) = due_at.as_deref().and_then(review_date) else {
                    continue;
                };
                let day_diff = (due_date - today).num_days();
                if day_diff <= 0 {
                    due_today_count = due_today_count.saturating_add(1);
                    due_now_count = due_now_count.saturating_add(1);
                    forecast_14d[0].due_count = forecast_14d[0].due_count.saturating_add(1);
                    forecast_14d[0].due_now_count = forecast_14d[0].due_now_count.saturating_add(1);
                    if day_diff < 0 {
                        overdue_count = overdue_count.saturating_add(1);
                        forecast_14d[0].overdue_count =
                            forecast_14d[0].overdue_count.saturating_add(1);
                    }
                } else if let Some(point) = forecast_14d.get_mut(day_diff as usize) {
                    point.due_count = point.due_count.saturating_add(1);
                }
            }
        }

        // 尚未创建 qb_question_states 记录的题均计入「未学习」，保证 4 阶段总和等于 total_questions
        if total_questions > state_rows_count {
            stage_dist.unseen = stage_dist
                .unseen
                .saturating_add(total_questions - state_rows_count);
        }

        let mastered_count = stage_dist.medium_term.saturating_add(stage_dist.long_term);

        let current_retention_pct = if learned_count > 0 {
            Some(
                (current_retention_sum / learned_count as f64)
                    .round()
                    .clamp(0.0, 100.0) as u32,
            )
        } else {
            None
        };

        // 3. 扫描复习日志：一次有序遍历同时产出「近 30 天新学/复习趋势」与「同题相邻复习真实间隔实测对」
        let start_date = today - Duration::days(29);
        let mut trend_map: HashMap<NaiveDate, (u32, u32, u32, u32)> = HashMap::new();
        let mut review_pairs: Vec<(f64, bool)> = Vec::new();

        {
            let mut stmt = conn.prepare(REVIEW_LOGS_SQL)
                .map_err(|e| format!("查询题库复习日志失败：{}", e))?;
            let log_rows = stmt.query_map(params![&space, &scoped_bank_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)? != 0,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            }).map_err(|e| format!("读取题库复习日志失败：{}", e))?;

            let mut prev_qid: Option<String> = None;
            let mut prev_date: Option<NaiveDate> = None;
            let mut prev_ts: Option<DateTime<FixedOffset>> = None;

            for row in log_rows {
                let (qid, rating, is_correct, answered_at, result) =
                    row.map_err(|e| format!("解析题库复习日志失败：{}", e))?;
                let Some(day) = review_date(&answered_at) else {
                    continue;
                };
                let parsed_ts = parse_shanghai_timestamp(&answered_at);
                let passed = match result.as_deref() {
                    Some("correct") => true,
                    Some("wrong" | "unknown" | "partial") => false,
                    _ => rating >= 3 || is_correct,
                };
                let is_first_for_question = prev_qid.as_deref() != Some(qid.as_str());
                if !is_first_for_question {
                    if let (Some(curr_ts), Some(last_ts)) = (parsed_ts, prev_ts) {
                        let elapsed_minutes = (curr_ts - last_ts).num_seconds() as f64 / 60.0;
                        if elapsed_minutes >= 5.0 {
                            review_pairs.push((elapsed_minutes, passed));
                        }
                    } else if let Some(previous_day) = prev_date {
                        if previous_day != day {
                            review_pairs.push(((day - previous_day).num_days() as f64 * 1440.0, passed));
                        }
                    }
                }

                let same_day_repeat = !is_first_for_question && prev_date == Some(day);
                if !same_day_repeat && day >= start_date && day <= today {
                    let entry = trend_map.entry(day).or_insert((0, 0, 0, 0));
                    entry.0 = entry.0.saturating_add(1);
                    if is_first_for_question {
                        entry.1 = entry.1.saturating_add(1);
                    } else {
                        entry.2 = entry.2.saturating_add(1);
                    }
                    if passed {
                        entry.3 = entry.3.saturating_add(1);
                    }
                }

                prev_qid = Some(qid);
                prev_date = Some(day);
                prev_ts = parsed_ts;
            }
        }

        let daily_trend_30d: Vec<DailyReviewTrendPoint> = (0..30i64)
            .map(|offset| {
                let d = start_date + Duration::days(offset);
                let (total_count, new_count, review_count, pass_count) =
                    trend_map.get(&d).copied().unwrap_or((0, 0, 0, 0));
                let accuracy_pct = if total_count > 0 {
                    Some(((pass_count as f64 / total_count as f64) * 100.0).round() as u32)
                } else {
                    None
                };
                DailyReviewTrendPoint {
                    date: d.format("%Y-%m-%d").to_string(),
                    label: d.format("%m-%d").to_string(),
                    total_count,
                    new_count,
                    review_count,
                    pass_count,
                    accuracy_pct,
                }
            })
            .collect();

        let (forgetting_curve, total_review_pairs) =
            build_forgetting_curve(&learned_items, &review_pairs, recall_scale);

        Ok(Some(BankMemoryAnalytics {
            bank_id: scoped_bank_id,
            total_questions,
            learned_count,
            mastered_count,
            due_now_count,
            due_today_count,
            overdue_count,
            current_retention_pct,
            target_exam_date,
            days_until_exam,
            forecast_14d,
            daily_trend_30d,
            forgetting_curve,
            stage_distribution: stage_dist,
            total_review_pairs,
            interval_scale: recall_scale,
            calibration,
        }))
    })
    .await
}

/// 持久化当前刷题断点游标。
pub async fn update_session_cursor(
    db: &Database,
    input: UpdateSessionCursorInput,
) -> Result<(), String> {
    let now_iso = now_iso_shanghai();
    db.write_tx(move |tx| {
        let current_index: i64 = tx.query_row(
            "SELECT (SELECT COUNT(*) FROM qb_practice_slots AS earlier
                     WHERE earlier.session_id = s.session_id AND earlier.position < s.position)
             FROM qb_practice_slots s JOIN qb_practice_sessions p ON p.id = s.session_id
             JOIN qb_questions q ON q.id = s.question_id AND q.owner_space_id = p.owner_space_id
             WHERE s.session_id = ?1 AND s.slot_id = ?2 AND p.owner_space_id = ?3 AND q.deleted_at IS NULL",
            params![input.session_id, input.slot_id, active_owner_space_id(tx)?], |row| row.get(0),
        ).optional().map_err(|err| format!("查找练习位置失败：{err}"))?
            .ok_or_else(|| "这道题的练习记录已不存在".to_string())?;
        let mark_completed = input.mark_completed.unwrap_or(false);
        let updated = tx.execute(
            "UPDATE qb_practice_sessions
             SET current_index = ?1, current_slot_id = ?2,
                 status = CASE WHEN ?3 THEN 'completed' ELSE status END, updated_at = ?4
             WHERE id = ?5 AND status = 'active' AND study_day IS NOT NULL",
            params![current_index, input.slot_id, mark_completed, now_iso, input.session_id],
        )
        .map_err(|e| format!("保存练习断点失败：{}", e))?;
        if updated == 0 && mark_completed {
            let completed: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM qb_practice_sessions WHERE id = ?1 AND status = 'completed')",
                [&input.session_id], |row| row.get(0),
            ).map_err(|err| format!("核对练习结束状态失败：{err}"))?;
            if !completed {
                return Err("练习会话已不存在".to_string());
            }
        }
        Ok(())
    })
    .await
}

/// 结束/放弃指定练习断点。
pub async fn abandon_session(db: &Database, session_id: String) -> Result<(), String> {
    let now_iso = now_iso_shanghai();
    db.write_tx(move |tx| {
        tx.execute(
            "UPDATE qb_practice_sessions SET status = 'completed', updated_at = ?1
             WHERE id = ?2 AND owner_space_id = ?3",
            params![now_iso, session_id, active_owner_space_id(tx)?],
        )
        .map_err(|e| format!("关闭练习会话失败：{}", e))?;
        Ok(())
    })
    .await
}

#[path = "repository/exam.rs"]
mod exam;
use exam::load_exam_history_on_conn;
pub use exam::{
    abandon_exam, get_exam_detail, grade_exam_subjective, list_exam_history, save_exam_answer,
    start_exam, submit_exam,
};

fn ensure_question_state_row(
    tx: &Transaction<'_>,
    question_id: &str,
    bank_id: &str,
) -> Result<(), String> {
    let space = active_owner_space_id(tx)?;
    tx.execute(
        "INSERT OR IGNORE INTO qb_question_states (question_id, owner_space_id, bank_id) VALUES (?1, ?2, ?3)",
        params![question_id, &space, bank_id],
    )
    .map_err(|e| format!("初始化题目状态记录失败：{}", e))?;
    Ok(())
}

fn load_question_state_on_conn(
    conn: &Connection,
    question_id: &str,
    now_iso: &str,
) -> Result<QuestionStateView, String> {
    let row_opt = conn
        .query_row(
            "SELECT
                attempts_count, correct_count, wrong_count, consecutive_correct,
                is_wrong, is_favorite, last_result, last_answered_at,
                srs_stage, srs_ease, srs_interval_minutes, srs_due_at, wrong_reason
             FROM qb_question_states
             WHERE question_id = ?1",
            [question_id],
            |row| {
                let srs_due_at: Option<String> = row.get(11)?;
                let is_due = srs_due_at
                    .as_deref()
                    .and_then(review_date)
                    .zip(review_date(now_iso))
                    .is_some_and(|(due, today)| due <= today);
                let is_wrong = row.get::<_, i64>(4)? != 0;
                let reason: Option<String> = row.get(12)?;
                Ok(QuestionStateView {
                    attempts_count: row.get::<_, i64>(0)?.max(0) as u32,
                    correct_count: row.get::<_, i64>(1)?.max(0) as u32,
                    wrong_count: row.get::<_, i64>(2)?.max(0) as u32,
                    consecutive_correct: row.get::<_, i64>(3)?.max(0) as u32,
                    is_wrong,
                    wrong_reason: WrongReason::from_db(reason.as_deref(), is_wrong),
                    is_favorite: row.get::<_, i64>(5)? != 0,
                    last_result: row.get(6)?,
                    last_answered_at: row.get(7)?,
                    srs_stage: row.get::<_, i64>(8)?.max(0) as u32,
                    srs_ease: row.get(9)?,
                    srs_interval_minutes: row.get(10)?,
                    srs_due_at,
                    is_due,
                })
            },
        )
        .optional()
        .map_err(|e| format!("读取单题学习状态失败：{}", e))?;

    Ok(row_opt.unwrap_or_default())
}

fn load_question_by_id_on_conn(
    conn: &Connection,
    question_id: &str,
    now_iso: &str,
) -> Result<Option<QuestionItem>, String> {
    conn.query_row(
        "SELECT
            q.id, q.bank_id, b.name, q.question_type, q.chapter, q.section, q.order_in_bank,
            q.stem, q.options_json, q.answer_json, q.explanation, q.user_note,
            q.created_at, q.updated_at,
            COALESCE(s.attempts_count, 0), COALESCE(s.correct_count, 0), COALESCE(s.wrong_count, 0),
            COALESCE(s.consecutive_correct, 0), COALESCE(s.is_wrong, 0), COALESCE(s.is_favorite, 0),
            s.last_result, s.last_answered_at,
            COALESCE(s.srs_stage, 0), COALESCE(s.srs_ease, 2.5), COALESCE(s.srs_interval_minutes, 0),
            s.srs_due_at, q.type_label, s.wrong_reason
         FROM qb_questions q
         JOIN qb_banks b ON b.id = q.bank_id
         LEFT JOIN qb_question_states s ON s.question_id = q.id
         WHERE q.id = ?1 AND q.owner_space_id = ?2 AND b.owner_space_id = ?2
           AND q.deleted_at IS NULL AND b.deleted_at IS NULL",
        params![question_id, active_owner_space_id(conn)?],
        |row| map_question_row(row, now_iso),
    )
    .optional()
    .map_err(|e| format!("读取题目详情失败：{}", e))
}

fn load_questions_by_ids_ordered(
    conn: &Connection,
    ids: &[String],
    now_iso: &str,
) -> Result<Vec<QuestionItem>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut map: BTreeMap<String, QuestionItem> = BTreeMap::new();
    // 分块查询防止超长 SQLite 变量上限（默认 999）
    for chunk in ids.chunks(400) {
        let placeholders = (1..=chunk.len())
            .map(|i| format!("?{}", i))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT
                q.id, q.bank_id, b.name, q.question_type, q.chapter, q.section, q.order_in_bank,
                q.stem, q.options_json, q.answer_json, q.explanation, q.user_note,
                q.created_at, q.updated_at,
                COALESCE(s.attempts_count, 0), COALESCE(s.correct_count, 0), COALESCE(s.wrong_count, 0),
                COALESCE(s.consecutive_correct, 0), COALESCE(s.is_wrong, 0), COALESCE(s.is_favorite, 0),
                s.last_result, s.last_answered_at,
                COALESCE(s.srs_stage, 0), COALESCE(s.srs_ease, 2.5), COALESCE(s.srs_interval_minutes, 0),
                s.srs_due_at, q.type_label, s.wrong_reason
             FROM qb_questions q
             JOIN qb_banks b ON b.id = q.bank_id
             LEFT JOIN qb_question_states s ON s.question_id = q.id
             WHERE q.id IN ({}) AND q.deleted_at IS NULL",
            placeholders
        );
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("批量查询题目失败：{}", e))?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
                map_question_row(row, now_iso)
            })
            .map_err(|e| format!("读取批量题目失败：{}", e))?;
        for r in rows {
            let item = r.map_err(|e| format!("解析题目记录失败：{}", e))?;
            map.insert(item.id.clone(), item);
        }
    }
    let mut ordered = Vec::with_capacity(ids.len());
    for id in ids {
        if let Some(item) = map.get(id) {
            ordered.push(item.clone());
        }
    }
    Ok(ordered)
}

fn map_question_row(row: &Row<'_>, now_iso: &str) -> rusqlite::Result<QuestionItem> {
    map_question_row_offset(row, 0, now_iso)
}

fn map_question_row_offset(
    row: &Row<'_>,
    offset: usize,
    now_iso: &str,
) -> rusqlite::Result<QuestionItem> {
    let type_str: String = row.get(offset + 3)?;
    let question_type = QuestionType::from_db_str(&type_str).unwrap_or(QuestionType::OpenEnded);
    let raw_type_label: String = row.get(offset + 26)?;
    let reason: Option<String> = row.get(offset + 27)?;
    let is_wrong = row.get::<_, i64>(offset + 18)? != 0;
    let type_label = resolve_type_label(question_type, Some(&raw_type_label));
    let options_raw: Option<String> = row.get(offset + 8)?;
    let options: Vec<QuestionOption> = options_raw
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    let answer_raw: String = row.get(offset + 9)?;
    let answer: QuestionAnswer = serde_json::from_str(&answer_raw)
        .unwrap_or_else(|_| QuestionAnswer::Text { text: answer_raw });
    let srs_due_at: Option<String> = row.get(offset + 25)?;
    let is_due = srs_due_at
        .as_deref()
        .and_then(review_date)
        .zip(review_date(now_iso))
        .is_some_and(|(due, today)| due <= today);

    Ok(QuestionItem {
        id: row.get(offset)?,
        bank_id: row.get(offset + 1)?,
        bank_name: row.get(offset + 2)?,
        question_type,
        type_label,
        chapter: row.get(offset + 4)?,
        section: row.get(offset + 5)?,
        order_in_bank: row.get(offset + 6)?,
        stem: row.get(offset + 7)?,
        options,
        answer,
        explanation: row.get(offset + 10)?,
        user_note: row.get(offset + 11)?,
        created_at: row.get(offset + 12)?,
        updated_at: row.get(offset + 13)?,
        state: QuestionStateView {
            attempts_count: row.get::<_, i64>(offset + 14)?.max(0) as u32,
            correct_count: row.get::<_, i64>(offset + 15)?.max(0) as u32,
            wrong_count: row.get::<_, i64>(offset + 16)?.max(0) as u32,
            consecutive_correct: row.get::<_, i64>(offset + 17)?.max(0) as u32,
            is_wrong,
            wrong_reason: WrongReason::from_db(reason.as_deref(), is_wrong),
            is_favorite: row.get::<_, i64>(offset + 19)? != 0,
            last_result: row.get(offset + 20)?,
            last_answered_at: row.get(offset + 21)?,
            srs_stage: row.get::<_, i64>(offset + 22)?.max(0) as u32,
            srs_ease: row.get(offset + 23)?,
            srs_interval_minutes: row.get(offset + 24)?,
            srs_due_at,
            is_due,
        },
    })
}
