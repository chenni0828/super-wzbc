use crate::features::exams::{models::ExamReference, repository as exams};
use crate::features::question_bank::models::{
    resolve_type_label, ActiveSessionBrief, BankDetailResponse, BankMemoryAnalytics, ChapterStats,
    BankDailyStudyPlan, BankExamLink, DailyReviewTrendPoint, DraftQuestion,
    DuplicateStrategy, ExamConfigInput, ExamItemDetail,
    ExamSessionDetail, ExamSessionSummary, GradeExamSubjectiveInput, ImportCommitResult,
    LinkedExamCandidate, MemoryStageDistribution, PracticeFilter, PracticeMode,
    PracticeSessionDetail, QuestionAnswer, QuestionBankOverviewSummary, QuestionBankSummary,
    PracticeResult, PracticeSessionSlot, QuestionItem, QuestionOption, QuestionStateView,
    QuestionType, ReviewForecastPoint, SaveExamAnswerInput, SearchQuestionsInput,
    SearchQuestionsResult, SectionStats, StartPracticeInput, TypeCountItem, UpdateBankInput,
    UpdateSessionCursorInput, UpsertQuestionInput, UserAnswer, WrongReason,
};
use crate::features::question_bank::parser::{
    compute_question_fingerprint, grade_objective_answer,
};
use crate::features::question_bank::srs::{
    build_forgetting_curve, days_until_exam_date, estimate_item_retention,
    preview_rating_intervals, review_date, review_day_cutoff, schedule_review, SrsSnapshot,
};
use crate::shared::db::Database;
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

/// 读取首页指标卡与功能箱状态行所需的全局题库概览摘要。
pub async fn get_overview_summary(db: &Database) -> Result<QuestionBankOverviewSummary, String> {
    let now = now_shanghai();
    let due_cutoff = review_day_cutoff(now);
    let today_prefix = now.format("%Y-%m-%d").to_string();

    db.read(move |conn| {
        let bank_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM qb_banks", [], |row| row.get(0))
            .map_err(|e| format!("统计题库数量失败：{}", e))?;
        if bank_count <= 0 {
            return Ok(QuestionBankOverviewSummary::default());
        }

        let total_questions: i64 = conn
            .query_row("SELECT COUNT(*) FROM qb_questions", [], |row| row.get(0))
            .unwrap_or(0);
        let due_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM qb_question_states
                 WHERE srs_due_at IS NOT NULL AND srs_due_at < ?1",
                [&due_cutoff],
                |row| row.get(0),
            )
            .unwrap_or(0);
        let wrong_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM qb_question_states WHERE is_wrong = 1",
                [],
                |row| row.get(0),
            )
            .unwrap_or(0);
        let favorite_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM qb_question_states WHERE is_favorite = 1",
                [],
                |row| row.get(0),
            )
            .unwrap_or(0);
        let answered_today: i64 = conn
            .query_row(
                "SELECT COUNT(DISTINCT question_id) FROM qb_review_logs
                 WHERE answered_at LIKE ?1 AND is_in_session_retry = 0",
                [format!("{}%", today_prefix)],
                |row| row.get(0),
            )
            .unwrap_or(0);

        let primary_bank: Option<(String, String)> = conn
            .query_row(
                "SELECT b.id, b.name
                 FROM qb_banks b
                 LEFT JOIN (
                     SELECT bank_id, COUNT(*) AS due_cnt
                     FROM qb_question_states
                     WHERE srs_due_at IS NOT NULL AND srs_due_at < ?1
                     GROUP BY bank_id
                 ) d ON d.bank_id = b.id
                 ORDER BY COALESCE(d.due_cnt, 0) DESC, b.updated_at DESC
                 LIMIT 1",
                [&due_cutoff],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .unwrap_or(None);
        let (primary_bank_id, primary_bank_name) = match primary_bank {
            Some((id, name)) => (Some(id), Some(name)),
            None => (None, None),
        };

        let mut stmt = conn
            .prepare("SELECT target_exam_date FROM qb_banks WHERE target_exam_date IS NOT NULL AND target_exam_date != ''")
            .map_err(|e| format!("查询题库目标考试日失败：{}", e))?;
        let mut nearest_exam_days: Option<i64> = None;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| format!("读取题库目标考试日失败：{}", e))?;
        for r in rows.flatten() {
            if let Some(days) = days_until_exam_date(Some(&r), now) {
                if days >= 0 {
                    nearest_exam_days = Some(match nearest_exam_days {
                        Some(prev) => prev.min(days),
                        None => days,
                    });
                }
            }
        }

        Ok(QuestionBankOverviewSummary {
            bank_count: bank_count.max(0) as u32,
            total_questions: total_questions.max(0) as u32,
            due_count: due_count.max(0) as u32,
            wrong_count: wrong_count.max(0) as u32,
            favorite_count: favorite_count.max(0) as u32,
            answered_today: answered_today.max(0) as u32,
            primary_bank_id,
            primary_bank_name,
            nearest_exam_days,
        })
    })
    .await
}

/// 列出全部题库及其学习/待复习/错题统计。
pub async fn list_banks(db: &Database) -> Result<Vec<QuestionBankSummary>, String> {
    let now = now_shanghai();

    db.read(move |conn| load_banks_on_conn(conn, now)).await
}

fn load_banks_on_conn(
    conn: &Connection,
    now: DateTime<FixedOffset>,
) -> Result<Vec<QuestionBankSummary>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT
                b.id,
                b.name,
                b.description,
                b.course_name,
                b.target_exam_date,
                b.shuffle_options_default,
                b.wrong_auto_resolve_streak,
                b.created_at,
                b.updated_at,
                (SELECT COUNT(*) FROM qb_questions q WHERE q.bank_id = b.id) AS total_q,
                (SELECT COUNT(*) FROM qb_question_states s WHERE s.bank_id = b.id AND s.attempts_count > 0) AS answered_q,
                (SELECT COUNT(*) FROM qb_question_states s WHERE s.bank_id = b.id AND s.srs_stage >= 2 AND s.is_wrong = 0) AS mastered_q,
                (SELECT COUNT(*) FROM qb_question_states s WHERE s.bank_id = b.id AND s.srs_due_at IS NOT NULL AND s.srs_due_at < ?1) AS due_q,
                (SELECT COUNT(*) FROM qb_question_states s WHERE s.bank_id = b.id AND s.is_wrong = 1) AS wrong_q,
                (SELECT COUNT(*) FROM qb_question_states s WHERE s.bank_id = b.id AND s.is_favorite = 1) AS fav_q
             FROM qb_banks b
             ORDER BY b.updated_at DESC, b.created_at DESC",
        )
        .map_err(|e| format!("查询题库列表失败：{}", e))?;

    let rows = stmt
        .query_map([review_day_cutoff(now)], |row| {
            let target_exam_date: Option<String> = row.get(4)?;
            let days_until_exam = days_until_exam_date(target_exam_date.as_deref(), now);
            Ok(QuestionBankSummary {
                id: row.get(0)?,
                name: row.get(1)?,
                description: row.get(2)?,
                course_name: row.get(3)?,
                target_exam_date,
                days_until_exam,
                shuffle_options_default: row.get::<_, i64>(5)? != 0,
                wrong_auto_resolve_streak: row.get::<_, i64>(6)?.max(1) as u32,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
                total_questions: row.get::<_, i64>(9)?.max(0) as u32,
                answered_count: row.get::<_, i64>(10)?.max(0) as u32,
                mastered_count: row.get::<_, i64>(11)?.max(0) as u32,
                due_count: row.get::<_, i64>(12)?.max(0) as u32,
                wrong_count: row.get::<_, i64>(13)?.max(0) as u32,
                favorite_count: row.get::<_, i64>(14)?.max(0) as u32,
            })
        })
        .map_err(|e| format!("遍历题库列表失败：{}", e))?;

    let mut out = Vec::new();
    for item in rows {
        out.push(item.map_err(|e| format!("读取题库记录失败：{}", e))?);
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

        // 1. 业务题型分布（按题库实际展示题型名 type_label 聚合，按交互内核顺序 + 首次出现排序）
        let mut type_entries: Vec<(u8, i64, TypeCountItem)> = Vec::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT type_label, question_type, COUNT(*), MIN(order_in_bank) AS first_ord
                     FROM qb_questions
                     WHERE bank_id = ?1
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
                     WHERE q.bank_id = ?1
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
                     WHERE bank_id = ?1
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

        // 3. 每个练习模式显示最新的断点；今日学习只显示当天的计划。
        let mut active_sessions: Vec<ActiveSessionBrief> = Vec::new();
        let mut seen_modes = HashSet::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT id, mode, filter_json, question_ids_json, current_index, answered_count,
                            updated_at, started_at
                     FROM qb_practice_sessions
                     WHERE bank_id = ?1 AND status = 'active'
                     ORDER BY updated_at DESC, id DESC",
                )
                .map_err(|e| format!("查询活跃练习会话失败：{}", e))?;
            let rows = stmt
                .query_map([&bank_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, i64>(4)?.max(0) as usize,
                        row.get::<_, i64>(5)?.max(0) as usize,
                        row.get::<_, String>(6)?,
                        row.get::<_, String>(7)?,
                    ))
                })
                .map_err(|e| format!("读取活跃练习会话失败：{}", e))?;
            for r in rows.flatten() {
                if let Some(mode) = PracticeMode::from_db_str(&r.1) {
                    if matches!(mode, PracticeMode::Wrong | PracticeMode::Favorite) {
                        continue;
                    }
                    let filter: Option<PracticeFilter> =
                        r.2.as_deref().and_then(|raw| serde_json::from_str(raw).ok());
                    if mode == PracticeMode::Ebbinghaus
                        && (filter.as_ref().and_then(|f| f.daily_plan) != Some(true)
                            || r.7.get(..10) != now_iso.get(..10))
                    {
                        continue;
                    }
                    if seen_modes.insert(mode) {
                        let q_ids: Vec<String> = serde_json::from_str(&r.3).unwrap_or_default();
                        if !q_ids.is_empty() {
                            active_sessions.push(ActiveSessionBrief {
                                id: r.0,
                                mode,
                                current_index: r.4.min(q_ids.len().saturating_sub(1)),
                                total_count: q_ids.len(),
                                answered_count: r.5,
                                updated_at: r.6,
                                filter_summary: format_practice_filter_summary(r.2.as_deref()),
                                filter,
                            });
                        }
                    }
                }
            }
        }

        // 4. 最近模拟考试记录
        let recent_exams = load_exam_history_on_conn(conn, &bank_id, 10)?;

        let account_key = exams::current_exam_account_key(conn)?;
        let linked_exam_candidates = load_linked_exam_candidates(conn, account_key.as_deref(), &now_iso)?;
        let exam_link = load_bank_exam_link(conn, &bank_id, account_key.as_deref())?;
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
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" · "))
    }
}

fn load_linked_exam_candidates(
    conn: &Connection,
    account_key: Option<&str>,
    now_iso: &str,
) -> Result<Vec<LinkedExamCandidate>, String> {
    let Some(account_key) = account_key else {
        return Ok(Vec::new());
    };
    let mut stmt = conn
        .prepare(
            "SELECT e.academic_year, e.term_code, e.exam_type_id, e.exam_id,
                    e.course_name, e.exam_name, substr(e.starts_at, 1, 10), e.starts_at, e.ends_at
             FROM exam_items e
             JOIN exam_sync_scopes s USING (academic_year, term_code, exam_type_id)
             WHERE s.account_key = ?1 AND e.starts_at > ?2
             ORDER BY e.starts_at, length(e.exam_type_id), e.exam_id",
        )
        .map_err(|e| format!("查询可关联考试失败：{}", e))?;
    let rows = stmt
        .query_map(params![account_key, now_iso], |row| {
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
    account_key: Option<&str>,
) -> Result<Option<BankExamLink>, String> {
    conn.query_row(
        "SELECT l.academic_year, l.term_code, l.exam_type_id, l.exam_id, l.course_name,
                l.exam_name, l.starts_at, l.ends_at, l.confirmed_at, l.needs_review, l.account_key,
                EXISTS(SELECT 1 FROM exam_items e
                       JOIN exam_sync_scopes s USING (academic_year, term_code, exam_type_id)
                       WHERE e.academic_year = l.academic_year AND e.term_code = l.term_code
                         AND e.exam_type_id = l.exam_type_id AND e.exam_id = l.exam_id
                         AND s.account_key = l.account_key)
         FROM qb_bank_exam_links l WHERE l.bank_id = ?1",
        [bank_id],
        |row| {
            let stored_account_key: String = row.get(10)?;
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
                needs_review: row.get::<_, i64>(9)? != 0
                    || account_key != Some(stored_account_key.as_str())
                    || !row.get::<_, bool>(11)?,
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
             WHERE q.bank_id = ?1",
            params![bank_id, cutoff, today, tomorrow_cutoff],
            |row| Ok((row.get::<_, u32>(0)?, row.get(1)?, row.get::<_, u32>(2)?, row.get(3)?)),
        )
        .map_err(|e| format!("计算今日学习任务失败：{}", e))?;
    let new_completed = conn
        .query_row(
            "SELECT COUNT(DISTINCT today_log.question_id)
             FROM qb_review_logs today_log
             WHERE today_log.bank_id = ?1 AND today_log.answered_at >= ?2 AND today_log.answered_at < ?3
               AND today_log.is_in_session_retry = 0
               AND NOT EXISTS (
                   SELECT 1 FROM qb_review_logs earlier_log
                   WHERE earlier_log.bank_id = today_log.bank_id
                     AND earlier_log.question_id = today_log.question_id
                     AND earlier_log.answered_at < ?2
                     AND earlier_log.is_in_session_retry = 0
               )",
            params![bank_id, today, cutoff],
            |row| row.get::<_, u32>(0),
        )
        .map_err(|e| format!("统计今日新学题数失败：{}", e))?;
    let at_start_of_day = unseen.saturating_add(new_completed);
    let new_target = match days_until_exam {
        Some(0) => 0,
        Some(days) if days > 0 => at_start_of_day.div_ceil(days as u32),
        _ => at_start_of_day.min(20),
    };
    Ok(BankDailyStudyPlan {
        review_due,
        overdue,
        new_remaining: new_target.saturating_sub(new_completed).min(unseen),
        new_target,
        new_completed,
        unseen,
        tomorrow_review_due,
    })
}

/// 检查一批指纹在指定目标题库中的重复数量（供导入 Dry-Run 预检使用）。
pub async fn count_existing_fingerprints(
    db: &Database,
    bank_id: String,
    fingerprints: Vec<String>,
) -> Result<usize, String> {
    if fingerprints.is_empty() {
        return Ok(0);
    }
    db.read(move |conn| {
        let mut stmt = conn
            .prepare("SELECT fingerprint FROM qb_questions WHERE bank_id = ?1")
            .map_err(|e| format!("查询题库现有指纹失败：{}", e))?;
        let existing: HashSet<String> = stmt
            .query_map([&bank_id], |row| row.get::<_, String>(0))
            .map_err(|e| format!("读取题库现有指纹失败：{}", e))?
            .flatten()
            .collect();
        let dup = fingerprints
            .iter()
            .filter(|fp| existing.contains(*fp))
            .count();
        Ok(dup)
    })
    .await
}

/// 单事务批量导入题目（新建题库或增量追加至已有题库，支持指纹去重或覆盖更新解析/章节）。
pub async fn commit_import_questions(
    db: &Database,
    bank_id: Option<String>,
    new_bank_name: Option<String>,
    description: Option<String>,
    course_name: Option<String>,
    target_exam_date: Option<String>,
    questions: Vec<DraftQuestion>,
    duplicate_strategy: DuplicateStrategy,
    truncated_tail_ignored: bool,
    warning_count: usize,
) -> Result<ImportCommitResult, String> {
    let now_iso = now_iso_shanghai();
    db.write_tx(move |tx| {
        let (target_bank_id, target_bank_name) = if let Some(bid) = bank_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let name: String = tx
                .query_row(
                    "SELECT name FROM qb_banks WHERE id = ?1",
                    [bid],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| format!("查询目标题库失败：{}", e))?
                .ok_or_else(|| "目标题库不存在，可能已被删除".to_string())?;
            (bid.to_string(), name)
        } else {
            let clean_name = new_bank_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("未命名题库")
                .to_string();
            let bid = generate_id("bank");
            let clean_desc = description
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let clean_course = course_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let clean_date = target_exam_date
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            tx.execute(
                "INSERT INTO qb_banks (
                    id, name, description, course_name, target_exam_date,
                    shuffle_options_default, wrong_auto_resolve_streak, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, 0, 2, ?6, ?6)",
                params![bid, clean_name, clean_desc, clean_course, clean_date, now_iso],
            )
            .map_err(|e| format!("创建题库失败：{}", e))?;
            (bid, clean_name)
        };

        let mut next_order: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(order_in_bank), 0) FROM qb_questions WHERE bank_id = ?1",
                [&target_bank_id],
                |row| row.get(0),
            )
            .unwrap_or(0);

        let mut inserted_count = 0usize;
        let mut updated_count = 0usize;
        let mut skipped_count = 0usize;

        for q in questions {
            let existing_id: Option<String> = tx
                .query_row(
                    "SELECT id FROM qb_questions WHERE bank_id = ?1 AND fingerprint = ?2",
                    params![&target_bank_id, &q.fingerprint],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| format!("检查重复题失败：{}", e))?;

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

            if let Some(qid) = existing_id {
                match duplicate_strategy {
                    DuplicateStrategy::Skip => {
                        skipped_count += 1;
                    }
                    DuplicateStrategy::OverwriteMeta => {
                        let resolved_label = resolve_type_label(q.question_type, Some(&q.type_label));
                        tx.execute(
                            "UPDATE qb_questions
                             SET type_label = CASE WHEN ?1 != '' THEN ?1 ELSE type_label END,
                                 chapter = CASE WHEN ?2 != '' THEN ?2 ELSE chapter END,
                                 section = CASE WHEN ?3 != '' THEN ?3 ELSE section END,
                                 options_json = COALESCE(?4, options_json),
                                 answer_json = ?5,
                                 explanation = COALESCE(?6, explanation),
                                 updated_at = ?7
                             WHERE id = ?8",
                            params![
                                resolved_label,
                                q.chapter,
                                q.section,
                                options_json,
                                answer_json,
                                q.explanation,
                                now_iso,
                                qid
                            ],
                        )
                        .map_err(|e| format!("覆盖更新重复题元数据失败：{}", e))?;
                        updated_count += 1;
                    }
                }
            } else {
                next_order += 1;
                let qid = generate_id("q");
                let resolved_label = resolve_type_label(q.question_type, Some(&q.type_label));
                tx.execute(
                    "INSERT INTO qb_questions (
                        id, bank_id, question_type, type_label, chapter, section, order_in_bank,
                        stem, options_json, answer_json, explanation, user_note, media_json,
                        fingerprint, created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, NULL, NULL, ?12, ?13, ?13)",
                    params![
                        qid,
                        target_bank_id,
                        q.question_type.as_db_str(),
                        resolved_label,
                        q.chapter,
                        q.section,
                        next_order,
                        q.stem,
                        options_json,
                        answer_json,
                        q.explanation,
                        q.fingerprint,
                        now_iso,
                    ],
                )
                .map_err(|e| format!("写入题目失败：{}", e))?;
                inserted_count += 1;
            }
        }

        tx.execute(
            "UPDATE qb_banks SET updated_at = ?1 WHERE id = ?2",
            params![now_iso, target_bank_id],
        )
        .map_err(|e| format!("更新题库时间戳失败：{}", e))?;

        Ok(ImportCommitResult {
            bank_id: target_bank_id,
            bank_name: target_bank_name,
            inserted_count,
            updated_count,
            skipped_count,
            truncated_tail_ignored,
            warning_count,
        })
    })
    .await
}

/// 更新题库配置（名称、课程名、目标考试日、默认选项乱序、连续答对消错阈值）。
pub async fn update_bank(
    db: &Database,
    input: UpdateBankInput,
) -> Result<Option<QuestionBankSummary>, String> {
    let now = now_shanghai();
    let now_iso = now.format("%Y-%m-%dT%H:%M:%S+08:00").to_string();
    let bank_id = input.bank_id.clone();

    db.write_tx(move |tx| {
        let exists: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM qb_banks WHERE id = ?1)",
                [&bank_id],
                |row| row.get::<_, i64>(0),
            )
            .map(|v| v != 0)
            .map_err(|e| format!("查询题库存在性失败：{}", e))?;
        if !exists {
            return Ok(None);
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
        if let Some(course) = input.course_name {
            let val = course.trim();
            let opt = if val.is_empty() { None } else { Some(val) };
            tx.execute(
                "UPDATE qb_banks SET course_name = ?1 WHERE id = ?2",
                params![opt, &bank_id],
            )
            .map_err(|e| format!("更新题库课程失败：{}", e))?;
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

        tx.execute(
            "UPDATE qb_banks SET updated_at = ?1 WHERE id = ?2",
            params![&now_iso, &bank_id],
        )
        .map_err(|e| format!("更新题库修改时间失败：{}", e))?;

        load_single_bank_on_conn(tx, &bank_id, now)
    })
    .await
}

/// 删除整个题库（级联清理题目、FTS5 索引、进度、会话与模拟考记录）。
pub async fn delete_bank(db: &Database, bank_id: String) -> Result<bool, String> {
    db.write_tx(move |tx| {
        // 先删题目确保触发器精确清理 FTS5，再删题库主记录
        tx.execute("DELETE FROM qb_questions WHERE bank_id = ?1", [&bank_id])
            .map_err(|e| format!("删除题库题目失败：{}", e))?;
        let deleted = tx
            .execute("DELETE FROM qb_banks WHERE id = ?1", [&bank_id])
            .map_err(|e| format!("删除题库失败：{}", e))?;
        Ok(deleted > 0)
    })
    .await
}

/// 重置单个题库的学习进度（或仅清空错题标记）。
pub async fn reset_bank_progress(
    db: &Database,
    bank_id: String,
    wrong_only: bool,
) -> Result<usize, String> {
    let now_iso = now_iso_shanghai();
    db.write_tx(move |tx| {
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
        tx.execute(
            "UPDATE qb_banks SET updated_at = ?1 WHERE id = ?2",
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
            let bid: String = tx
                .query_row(
                    "SELECT bank_id FROM qb_questions WHERE id = ?1",
                    [existing_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| format!("查询待编辑题目失败：{}", e))?
                .ok_or_else(|| "待编辑的题目不存在".to_string())?;
            tx.execute(
                "UPDATE qb_questions
                 SET question_type = ?1, type_label = ?2, chapter = ?3, section = ?4, stem = ?5,
                     options_json = ?6, answer_json = ?7, explanation = ?8,
                     user_note = COALESCE(?9, user_note), fingerprint = ?10, updated_at = ?11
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
                "UPDATE qb_banks SET updated_at = ?1 WHERE id = ?2",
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
                let exists: bool = tx
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM qb_banks WHERE id = ?1)",
                        [bid],
                        |row| row.get::<_, i64>(0),
                    )
                    .map(|v| v != 0)
                    .unwrap_or(false);
                if !exists {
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
                        id, name, description, course_name, target_exam_date,
                        shuffle_options_default, wrong_auto_resolve_streak, created_at, updated_at
                     ) VALUES (?1, ?2, NULL, NULL, NULL, 0, 2, ?3, ?3)",
                    params![bid, bname, now_iso],
                )
                .map_err(|e| format!("新建题库失败：{}", e))?;
                bid
            };

            let next_order: i64 = tx
                .query_row(
                    "SELECT COALESCE(MAX(order_in_bank), 0) + 1 FROM qb_questions WHERE bank_id = ?1",
                    [&target_bank_id],
                    |row| row.get(0),
                )
                .unwrap_or(1);
            let new_id = generate_id("q");
            tx.execute(
                "INSERT INTO qb_questions (
                    id, bank_id, question_type, type_label, chapter, section, order_in_bank,
                    stem, options_json, answer_json, explanation, user_note, media_json,
                    fingerprint, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, NULL, ?13, ?14, ?14)",
                params![
                    new_id,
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
                "UPDATE qb_banks SET updated_at = ?1 WHERE id = ?2",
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

/// 删除单道题目。
pub async fn delete_question(db: &Database, question_id: String) -> Result<bool, String> {
    db.write_tx(move |tx| {
        let deleted = tx
            .execute("DELETE FROM qb_questions WHERE id = ?1", [&question_id])
            .map_err(|e| format!("删除题目失败：{}", e))?;
        Ok(deleted > 0)
    })
    .await
}

/// 切换或设置题目收藏状态。
pub async fn toggle_favorite(
    db: &Database,
    question_id: String,
    desired: Option<bool>,
) -> Result<QuestionStateView, String> {
    let now_iso = now_iso_shanghai();
    db.write_tx(move |tx| {
        let bank_id: String = tx
            .query_row(
                "SELECT bank_id FROM qb_questions WHERE id = ?1",
                [&question_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("查询题目失败：{}", e))?
            .ok_or_else(|| "题目不存在".to_string())?;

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
                "UPDATE qb_questions SET user_note = ?1, updated_at = ?2 WHERE id = ?3",
                params![val, now_iso, question_id],
            )
            .map_err(|e| format!("保存个人笔记失败：{}", e))?;
        if updated == 0 {
            return Err("题目不存在".to_string());
        }
        Ok(val)
    })
    .await
}

/// 手动将题目移出错题本。
pub async fn remove_from_wrong(
    db: &Database,
    question_id: String,
) -> Result<QuestionStateView, String> {
    let now_iso = now_iso_shanghai();
    db.write_tx(move |tx| {
        let bank_id: String = tx
            .query_row(
                "SELECT bank_id FROM qb_questions WHERE id = ?1",
                [&question_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("查询题目失败：{}", e))?
            .ok_or_else(|| "题目不存在".to_string())?;
        ensure_question_state_row(tx, &question_id, &bank_id)?;
        tx.execute(
            "UPDATE qb_question_states SET is_wrong = 0, wrong_reason = NULL WHERE question_id = ?1",
            [&question_id],
        )
        .map_err(|e| format!("移出错题本失败：{}", e))?;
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
    let mut from_where = String::from(
        " FROM qb_questions_fts f
          JOIN qb_questions q ON q.rowid = f.rowid
          JOIN qb_banks b ON b.id = q.bank_id
          LEFT JOIN qb_question_states s ON s.question_id = q.id
          WHERE qb_questions_fts MATCH ?1",
    );
    let mut bind_values: Vec<rusqlite::types::Value> = vec![fts_expr.to_string().into()];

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
    let mut from_where = String::from(
        " FROM qb_questions q
          JOIN qb_banks b ON b.id = q.bank_id
          LEFT JOIN qb_question_states s ON s.question_id = q.id
          WHERE 1 = 1",
    );
    let mut bind_values: Vec<rusqlite::types::Value> = Vec::new();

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
                 WHERE q.bank_id = ?1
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

/// 启动或恢复练习/背题/错题本/收藏夹/艾宾浩斯复习会话（全模式支持断点续做）。
pub async fn start_or_resume_practice_session(
    db: &Database,
    input: StartPracticeInput,
) -> Result<PracticeSessionDetail, String> {
    let now = now_shanghai();
    let now_iso = now.format("%Y-%m-%dT%H:%M:%S+08:00").to_string();

    db.write_tx(move |tx| {
        let (bank_name, target_exam_date, default_shuffle, streak_threshold): (
            String,
            Option<String>,
            bool,
            u32,
        ) = tx
            .query_row(
                "SELECT name, target_exam_date, shuffle_options_default, wrong_auto_resolve_streak FROM qb_banks WHERE id = ?1",
                [&input.bank_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get::<_, i64>(2)? != 0,
                        row.get::<_, i64>(3)?.max(1) as u32,
                    ))
                },
            )
            .optional()
            .map_err(|e| format!("查询题库信息失败：{}", e))?
            .ok_or_else(|| "题库不存在".to_string())?;

        let mut filter = input.filter.unwrap_or_default();
        let is_daily_plan = input.mode == PracticeMode::Ebbinghaus;
        filter.daily_plan = is_daily_plan.then_some(true);
        let shuffle_options = filter.shuffle_options.unwrap_or(default_shuffle);
        let filter_json = serde_json::to_string(&filter).ok();
        let force_new = input.force_new.unwrap_or(false);
        let study_day = now.date_naive().to_string();

        // 0. 若指定了 resume_session_id 且未强制新建，按精确会话 ID 恢复原断点（避免误覆写专项筛选）
        if !force_new {
            if let Some(resume_sid) = input
                .resume_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let by_id: Option<(String, String, Option<String>, String, i64, i64, i64)> = tx
                    .query_row(
                        "SELECT id, mode, filter_json, question_ids_json, current_index, answered_count, correct_count
                         FROM qb_practice_sessions
                         WHERE id = ?1 AND bank_id = ?2 AND status = 'active'
                           AND (mode != 'ebbinghaus' OR
                                (substr(started_at, 1, 10) = ?3 AND
                                 CASE WHEN json_valid(filter_json) THEN json_extract(filter_json, '$.dailyPlan') END = 1))
                         LIMIT 1",
                        params![resume_sid, &input.bank_id, study_day],
                        |row| {
                            Ok((
                                row.get(0)?,
                                row.get(1)?,
                                row.get(2)?,
                                row.get(3)?,
                                row.get(4)?,
                                row.get(5)?,
                                row.get(6)?,
                            ))
                        },
                    )
                    .optional()
                    .map_err(|e| format!("按会话 ID 查询断点失败：{}", e))?;

                if let Some((sid, mode_raw, stored_filter, q_ids_json, cur_idx, ans_cnt, cor_cnt)) =
                    by_id
                {
                    let stored_ids: Vec<String> =
                        serde_json::from_str(&q_ids_json).unwrap_or_default();
                    let mut questions = load_questions_by_ids_ordered(tx, &stored_ids, &now_iso)?;
                    attach_rating_previews(
                        &mut questions,
                        streak_threshold,
                        target_exam_date.as_deref(),
                        now,
                    );
                    if !questions.is_empty() {
                        let stored_mode = PracticeMode::from_db_str(&mode_raw).unwrap_or(input.mode);
                        let stored_shuffle = stored_filter
                            .as_deref()
                            .and_then(|s| serde_json::from_str::<PracticeFilter>(s).ok())
                            .and_then(|f| f.shuffle_options)
                            .unwrap_or(shuffle_options);
                        return hydrate_practice_session(tx, &stored_ids, PracticeSessionDetail {
                            id: sid,
                            bank_id: input.bank_id,
                            bank_name,
                            target_exam_date,
                            mode: stored_mode,
                            shuffle_options: stored_shuffle,
                            current_index: cur_idx.max(0) as usize,
                            answered_count: ans_cnt.max(0) as usize,
                            correct_count: cor_cnt.max(0) as usize,
                            status: "active".to_string(),
                            resumed: true,
                            questions,
                            slots: Vec::new(),
                            current_slot_id: None,
                            legacy_answered_count: 0,
                            legacy_correct_count: 0,
                            unknown_count: 0,
                        });
                    }
                }
                return Err("该练习进度已结束或题目已不存在".to_string());
            }
        }

        // 1. 今日学习沿用当天队列，其他非动态模式按筛选条件续接。
        let allow_resume = !force_new
            && !matches!(input.mode, PracticeMode::Wrong | PracticeMode::Favorite);
        if allow_resume {
            let existing: Option<(String, Option<String>, String, i64, i64, i64)> = tx
                .query_row(
                    "SELECT id, filter_json, question_ids_json, current_index, answered_count, correct_count
                     FROM qb_practice_sessions
                     WHERE bank_id = ?1 AND mode = ?2 AND status = 'active'
                       AND (NOT ?3 OR
                            (substr(started_at, 1, 10) = ?4 AND
                             CASE WHEN json_valid(filter_json) THEN json_extract(filter_json, '$.dailyPlan') END = 1))
                     ORDER BY updated_at DESC, id DESC
                     LIMIT 1",
                    params![&input.bank_id, input.mode.as_db_str(), is_daily_plan, study_day],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get(5)?,
                        ))
                    },
                )
                .optional()
                .map_err(|e| format!("查询活跃断点失败：{}", e))?;

            if let Some((sid, stored_filter, q_ids_json, cur_idx, ans_cnt, cor_cnt)) = existing {
                let filter_matches = is_daily_plan || stored_filter.as_deref() == filter_json.as_deref();
                if filter_matches {
                    let stored_ids: Vec<String> =
                        serde_json::from_str(&q_ids_json).unwrap_or_default();
                    let mut questions = load_questions_by_ids_ordered(tx, &stored_ids, &now_iso)?;
                    attach_rating_previews(
                        &mut questions,
                        streak_threshold,
                        target_exam_date.as_deref(),
                        now,
                    );
                    if !questions.is_empty() {
                        let stored_shuffle = stored_filter
                            .as_deref()
                            .and_then(|s| serde_json::from_str::<PracticeFilter>(s).ok())
                            .and_then(|f| f.shuffle_options)
                            .unwrap_or(shuffle_options);
                        return hydrate_practice_session(tx, &stored_ids, PracticeSessionDetail {
                            id: sid,
                            bank_id: input.bank_id,
                            bank_name,
                            target_exam_date,
                            mode: input.mode,
                            shuffle_options: stored_shuffle,
                            current_index: cur_idx.max(0) as usize,
                            answered_count: ans_cnt.max(0) as usize,
                            correct_count: cor_cnt.max(0) as usize,
                            status: "active".to_string(),
                            resumed: true,
                            questions,
                            slots: Vec::new(),
                            current_slot_id: None,
                            legacy_answered_count: 0,
                            legacy_correct_count: 0,
                            unknown_count: 0,
                        });
                    }
                }
            }
        }

        // 2. 构建新队列
        let question_ids = select_question_ids_for_mode(
            tx,
            &input.bank_id,
            input.mode,
            &filter,
            days_until_exam_date(target_exam_date.as_deref(), now),
            now,
        )?;
        if question_ids.is_empty() {
            let empty_msg = match input.mode {
                PracticeMode::Wrong => "当前题库暂无错题，继续保持！",
                PracticeMode::Favorite => "当前题库暂无收藏题目，刷题时点击星标即可加入收藏夹",
                PracticeMode::Ebbinghaus => "今天的学习任务已完成",
                PracticeMode::Topic => "当前筛选条件下没有匹配的题目，请放宽章节或题型条件",
                _ => "当前题库还没有题目，请先导入或新增题目",
            };
            return Err(empty_msg.to_string());
        }

        tx.execute(
            "UPDATE qb_practice_sessions SET status = 'completed', updated_at = ?1
             WHERE bank_id = ?2 AND mode = ?3 AND status = 'active'",
            params![&now_iso, &input.bank_id, input.mode.as_db_str()],
        )
        .map_err(|e| format!("归档旧练习会话失败：{}", e))?;

        let sid = generate_id("prac");
        let q_ids_json = serde_json::to_string(&question_ids)
            .map_err(|e| format!("序列化练习队列失败：{}", e))?;
        tx.execute(
            "INSERT INTO qb_practice_sessions (
                id, bank_id, mode, filter_json, question_ids_json,
                current_index, answered_count, correct_count, status, started_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, 0, 0, 0, 'active', ?6, ?6)",
            params![
                &sid,
                &input.bank_id,
                input.mode.as_db_str(),
                filter_json,
                q_ids_json,
                &now_iso
            ],
        )
        .map_err(|e| format!("创建练习会话失败：{}", e))?;

        let mut questions = load_questions_by_ids_ordered(tx, &question_ids, &now_iso)?;
        attach_rating_previews(
            &mut questions,
            streak_threshold,
            target_exam_date.as_deref(),
            now,
        );
        hydrate_practice_session(tx, &question_ids, PracticeSessionDetail {
            id: sid,
            bank_id: input.bank_id,
            bank_name,
            target_exam_date,
            mode: input.mode,
            shuffle_options,
            current_index: 0,
            answered_count: 0,
            correct_count: 0,
            status: "active".to_string(),
            resumed: false,
            questions,
            slots: Vec::new(),
            current_slot_id: None,
            legacy_answered_count: 0,
            legacy_correct_count: 0,
            unknown_count: 0,
        })
    })
    .await
}

fn hydrate_practice_session(
    tx: &Transaction<'_>,
    ordered_ids: &[String],
    mut detail: PracticeSessionDetail,
) -> Result<PracticeSessionDetail, String> {
    let (initialized, current_slot_id, legacy_answered, legacy_correct, shuffle): (
        bool, Option<String>, i64, i64, Option<bool>,
    ) = tx.query_row(
        "SELECT slots_initialized, current_slot_id, legacy_answered_count,
                legacy_correct_count, effective_shuffle_options FROM qb_practice_sessions WHERE id = ?1",
        [&detail.id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
    ).map_err(|err| format!("读取练习断点失败：{err}"))?;

    let current_slot_id = if initialized {
        detail.legacy_answered_count = legacy_answered.max(0) as usize;
        detail.legacy_correct_count = legacy_correct.max(0) as usize;
        current_slot_id
    } else {
        // 旧会话仅记录断点和总数，首次恢复时保留这些汇总并建立空题位。
        let mut insert = tx.prepare(
            "INSERT INTO qb_practice_slots (session_id, slot_id, question_id, position)
             SELECT ?1, id, id, ?2 FROM qb_questions WHERE id = ?3",
        ).map_err(|err| format!("准备练习题位失败：{err}"))?;
        for (position, question_id) in ordered_ids.iter().enumerate() {
            insert.execute(params![detail.id, position as i64, question_id])
                .map_err(|err| format!("保存练习题位失败：{err}"))?;
        }
        detail.legacy_answered_count = detail.answered_count;
        detail.legacy_correct_count = detail.correct_count;
        ordered_ids.get(detail.current_index).cloned()
    };

    detail.slots = load_practice_slots(tx, &detail.id)?;
    if detail.slots.is_empty() {
        return Err("这个练习中的题目已不存在".to_string());
    }
    let (answered, correct, unknown) = detail.slots.iter()
        .filter_map(|slot| slot.result).fold(
        (detail.legacy_answered_count, detail.legacy_correct_count, 0),
        |(answered, correct, unknown), result| {
            (answered + 1, correct + usize::from(result == PracticeResult::Correct),
                unknown + usize::from(result == PracticeResult::Unknown))
        },
    );
    detail.shuffle_options = shuffle.unwrap_or(detail.shuffle_options);
    detail.current_index = current_slot_id
        .as_ref()
        .and_then(|id| detail.slots.iter().position(|slot| slot.id == *id))
        .unwrap_or_else(|| detail.current_index.min(detail.slots.len() - 1));
    detail.current_slot_id = Some(detail.slots[detail.current_index].id.clone());
    if !initialized || shuffle.is_none() || detail.current_slot_id != current_slot_id
        || answered != detail.answered_count || correct != detail.correct_count
    {
        tx.execute(
            "UPDATE qb_practice_sessions SET slots_initialized = 1, current_slot_id = ?1,
             current_index = ?2, legacy_answered_count = ?3, legacy_correct_count = ?4,
             effective_shuffle_options = ?5, answered_count = ?6, correct_count = ?7,
             unknown_count = ?8 WHERE id = ?9",
            params![detail.current_slot_id, detail.current_index as i64,
                detail.legacy_answered_count as i64, detail.legacy_correct_count as i64,
                detail.shuffle_options, answered as i64, correct as i64, unknown as i64, detail.id],
        ).map_err(|err| format!("初始化练习断点失败：{err}"))?;
    }
    detail.answered_count = answered;
    detail.correct_count = correct;
    detail.unknown_count = unknown;
    Ok(detail)
}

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
         WHERE s.session_id = ?1 ORDER BY s.position, s.slot_id",
    )).map_err(|err| format!("查询练习作答失败：{err}"))?;
    let rows = stmt.query_map([session_id], map_practice_slot)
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
        let mut seen = HashSet::new();
        let mut valid_ids = Vec::new();
        let mut stmt = conn
            .prepare("SELECT id FROM qb_questions WHERE id = ?1")
            .map_err(|e| format!("校验自定义题单失败：{}", e))?;
        for raw_id in custom_ids {
            let trimmed = raw_id.trim();
            if trimmed.is_empty() || !seen.insert(trimmed.to_string()) {
                continue;
            }
            if let Ok(found) = stmt.query_row([trimmed], |row| row.get::<_, String>(0)) {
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
            let mut reviews = conn
                .prepare(
                    "SELECT q.id
                     FROM qb_questions q
                     JOIN qb_question_states s ON s.question_id = q.id
                     WHERE q.bank_id = ?1 AND s.srs_due_at < ?2
                     ORDER BY s.srs_due_at ASC, q.order_in_bank ASC, q.id ASC",
                )
                .map_err(|e| format!("查询今日待复习队列失败：{e}"))?;
            let mut ids = reviews
                .query_map(params![bank_id, review_day_cutoff(now)], |row| row.get(0))
                .and_then(|rows| rows.collect::<rusqlite::Result<Vec<String>>>())
                .map_err(|e| format!("读取待复习队列失败：{e}"))?;
            let plan = load_bank_daily_study_plan(conn, bank_id, days_until_exam, now)?;
            let mut new_questions = conn
                .prepare(
                    "SELECT q.id
                     FROM qb_questions q
                     LEFT JOIN qb_question_states s ON s.question_id = q.id
                     WHERE q.bank_id = ?1 AND COALESCE(s.attempts_count, 0) = 0
                     ORDER BY q.order_in_bank ASC, q.id ASC
                     LIMIT ?2",
                )
                .map_err(|e| format!("查询待学新题失败：{e}"))?;
            let new_ids = new_questions
                .query_map(params![bank_id, plan.new_remaining], |row| row.get(0))
                .and_then(|rows| rows.collect::<rusqlite::Result<Vec<String>>>())
                .map_err(|e| format!("读取待学新题失败：{e}"))?;
            ids.extend(new_ids);
            // 今日学习固定先复习后新学，选项乱序仍由练习会话单独处理。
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
                     WHERE q.bank_id = ?1 AND s.is_wrong = 1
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
                     WHERE q.bank_id = ?1 AND s.is_favorite = 1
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
                 WHERE q.bank_id = ?1",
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

/// 只根据最近的跨日正式复习微调间隔，避免把初学或同日强化当作记忆保持样本。
fn bank_recall_scale(conn: &Connection, bank_id: &str, today: NaiveDate) -> f64 {
    let start = (today - Duration::days(60)).format("%Y-%m-%d").to_string();
    let (samples, recalled): (u32, u32) = conn
        .query_row(
            "WITH first_attempts AS (
                SELECT question_id, source_mode, result, substr(answered_at, 1, 10) AS day,
                    ROW_NUMBER() OVER (PARTITION BY question_id, substr(answered_at, 1, 10)
                                       ORDER BY answered_at, id) AS position
                FROM qb_review_logs
                WHERE bank_id = ?1 AND answered_at >= ?2 AND is_in_session_retry = 0
             ), review_days AS (
                SELECT source_mode, result,
                    LAG(day) OVER (PARTITION BY question_id ORDER BY day) AS previous_day
                FROM first_attempts WHERE position = 1
             )
             SELECT COUNT(*), COALESCE(SUM(CASE WHEN result = 'correct' THEN 1 ELSE 0 END), 0)
             FROM review_days WHERE previous_day IS NOT NULL AND source_mode = 'ebbinghaus'
                   AND result IS NOT NULL",
            params![bank_id, start],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap_or_default();
    if samples < 30 {
        return 1.0;
    }
    // 用 20 个默认保持率样本平滑新样本，单次调整幅度最多为 15%。
    let recall = (f64::from(recalled) + 16.0) / (f64::from(samples) + 20.0);
    (1.0 + (recall - 0.8) * 0.75).clamp(0.85, 1.15)
}

/// 聚合单题库艾宾浩斯记忆分析（未来 14 天复习规划、近 30 天学习趋势、8 节点遗忘曲线与 4 阶段分布）。
pub async fn get_bank_memory_analytics(
    db: &Database,
    bank_id: String,
) -> Result<Option<BankMemoryAnalytics>, String> {
    let now = now_shanghai();
    let today = now.date_naive();

    db.read(move |conn| {
        let bank_row: Option<Option<String>> = conn
            .query_row(
                "SELECT target_exam_date FROM qb_banks WHERE id = ?1",
                [&bank_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(|e| format!("查询题库信息失败：{}", e))?;

        let Some(target_exam_date) = bank_row else {
            return Ok(None);
        };

        let total_questions: u32 = conn
            .query_row(
                "SELECT COUNT(*) FROM qb_questions WHERE bank_id = ?1",
                [&bank_id],
                |row| row.get::<_, i64>(0),
            )
            .map_err(|e| format!("统计题库总题数失败：{}", e))?
            .max(0) as u32;

        let days_until_exam = days_until_exam_date(target_exam_date.as_deref(), now);
        let recall_scale = bank_recall_scale(conn, &bank_id, today);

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
            let mut stmt = conn
                .prepare(
                    "SELECT attempts_count, is_wrong, last_answered_at, srs_stage, srs_ease, srs_interval_minutes, srs_due_at
                     FROM qb_question_states
                     WHERE bank_id = ?1",
                )
                .map_err(|e| format!("查询题库记忆状态失败：{}", e))?;
            let rows = stmt
                .query_map([&bank_id], |row| {
                    Ok((
                        row.get::<_, i64>(0)?.max(0) as u32,
                        row.get::<_, i64>(1)? != 0,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, i64>(3)?.max(0) as u32,
                        row.get::<_, f64>(4)?,
                        row.get::<_, i64>(5)?.max(0),
                        row.get::<_, Option<String>>(6)?,
                    ))
                })
                .map_err(|e| format!("读取题库记忆状态失败：{}", e))?;

            for r in rows.flatten() {
                let (attempts, is_wrong, last_answered_at, stage, ease, interval_minutes, due_at) =
                    r;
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
                        forecast_14d[0].overdue_count = forecast_14d[0].overdue_count.saturating_add(1);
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

        let current_retention_pct = if learned_count > 0 {
            Some((current_retention_sum / learned_count as f64).round().clamp(0.0, 100.0) as u32)
        } else {
            None
        };

        // 3. 扫描复习日志：一次有序遍历同时产出「近 30 天新学/复习趋势」与「同题相邻复习间隔实测对」
        let start_date = today - Duration::days(29);
        let mut trend_map: HashMap<NaiveDate, (u32, u32, u32, u32)> = HashMap::new();
        let mut review_pairs: Vec<(f64, bool)> = Vec::new();

        {
            let mut stmt = conn
                .prepare(
                    "SELECT question_id, rating, is_correct, answered_at, result
                     FROM qb_review_logs
                     WHERE bank_id = ?1 AND is_in_session_retry = 0
                     ORDER BY question_id ASC, answered_at ASC, id ASC",
                )
                .map_err(|e| format!("查询题库复习日志失败：{}", e))?;
            let rows = stmt
                .query_map([&bank_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, i64>(2)? != 0,
                        row.get::<_, String>(3)?,
                        row.get::<_, Option<String>>(4)?,
                    ))
                })
                .map_err(|e| format!("读取题库复习日志失败：{}", e))?;

            let mut prev_qid: Option<String> = None;
            let mut prev_date = None;

            for r in rows.flatten() {
                let (qid, rating, is_correct, answered_at, result) = r;
                let Some(day) = review_date(&answered_at) else {
                    continue;
                };
                let passed = match result.as_deref() {
                    Some("correct") => true,
                    Some("wrong" | "unknown" | "partial") => false,
                    _ => rating >= 3 || is_correct,
                };
                let is_first_for_question = prev_qid.as_deref() != Some(qid.as_str());
                if !is_first_for_question {
                    if prev_date == Some(day) {
                        continue;
                    }
                    if let Some(previous_day) = prev_date {
                        review_pairs.push(((day - previous_day).num_days() as f64 * 1440.0, passed));
                    }
                }

                if day >= start_date && day <= today {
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
            bank_id,
            total_questions,
            learned_count,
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
        let (current_slot_id, current_index) = if let Some(slot_id) = input.slot_id {
            let position: i64 = tx.query_row(
                "SELECT (SELECT COUNT(*) FROM qb_practice_slots AS earlier
                         WHERE earlier.session_id = s.session_id AND earlier.position < s.position)
                 FROM qb_practice_slots AS s WHERE s.session_id = ?1 AND s.slot_id = ?2",
                params![input.session_id, slot_id], |row| row.get(0),
            ).optional().map_err(|err| format!("查找练习位置失败：{err}"))?
                .ok_or_else(|| "这道题的练习记录已不存在".to_string())?;
            (Some(slot_id), position)
        } else {
            let slots = load_practice_slots(tx, &input.session_id)?;
            let index = input.current_index.min(slots.len().saturating_sub(1));
            (slots.get(index).map(|slot| slot.id.clone()), index as i64)
        };
        let mark_completed = input.mark_completed.unwrap_or(false);
        let updated = tx.execute(
            "UPDATE qb_practice_sessions
             SET current_index = ?1, current_slot_id = ?2,
                 status = CASE WHEN ?3 THEN 'completed' ELSE status END, updated_at = ?4
             WHERE id = ?5 AND status = 'active'",
            params![current_index, current_slot_id, mark_completed, now_iso, input.session_id],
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
            "UPDATE qb_practice_sessions SET status = 'completed', updated_at = ?1 WHERE id = ?2",
            params![now_iso, session_id],
        )
        .map_err(|e| format!("关闭练习会话失败：{}", e))?;
        Ok(())
    })
    .await
}

/// 生成模拟考试试卷（按题型规则与可选章节随机组卷）。
pub async fn start_exam(
    db: &Database,
    input: ExamConfigInput,
) -> Result<ExamSessionDetail, String> {
    let now_iso = now_iso_shanghai();
    db.write_tx(move |tx| {
        let bank_name: String = tx
            .query_row(
                "SELECT name FROM qb_banks WHERE id = ?1",
                [&input.bank_id],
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
                "SELECT id FROM qb_questions WHERE bank_id = ?1 AND type_label = ?2",
            );
            let mut bind_values: Vec<rusqlite::types::Value> = vec![
                input.bank_id.clone().into(),
                rule.type_label.trim().to_string().into(),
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
                id, bank_id, title, duration_minutes, total_score, earned_score,
                config_json, status, started_at, submitted_at, elapsed_seconds
             ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, 'in_progress', ?7, NULL, 0)",
            params![
                &exam_id,
                &input.bank_id,
                &title,
                duration as i64,
                total_score,
                config_json,
                &now_iso
            ],
        )
        .map_err(|e| format!("创建模拟考试会话失败：{}", e))?;

        for (idx, (qid, score)) in picked.iter().enumerate() {
            tx.execute(
                "INSERT INTO qb_exam_items (
                    exam_id, question_id, item_order, max_score,
                    user_answer_json, is_flagged, is_correct, earned_score
                 ) VALUES (?1, ?2, ?3, ?4, NULL, 0, NULL, NULL)",
                params![&exam_id, qid, idx as i64, *score],
            )
            .map_err(|e| format!("写入模拟考试题目明细失败：{}", e))?;
        }

        load_exam_detail_on_conn(tx, &exam_id, &now_iso)?
            .ok_or_else(|| "创建后读取模拟考详情失败".to_string())
    })
    .await
}

/// 实时保存模拟考试单题作答、疑难标记与已用时间。
pub async fn save_exam_answer(
    db: &Database,
    input: SaveExamAnswerInput,
) -> Result<(), String> {
    db.write_tx(move |tx| {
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
    elapsed_seconds: Option<i64>,
) -> Result<ExamSessionDetail, String> {
    let now = now_shanghai();
    let now_iso = now.format("%Y-%m-%dT%H:%M:%S+08:00").to_string();

    db.write_tx(move |tx| {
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
            .unwrap_or(detail.summary.elapsed_seconds)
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
    bank_id: &str,
    question_id: &str,
    is_correct: bool,
    streak_threshold: u32,
    target_exam_date: Option<&str>,
    now: chrono::DateTime<chrono::FixedOffset>,
    now_iso: &str,
) -> Result<(), String> {
    ensure_question_state_row(tx, question_id, bank_id)?;
    let prev = load_question_state_on_conn(tx, question_id, now_iso)?;
    let rating: u8 = if is_correct { 3 } else { 1 };
    let outcome = schedule_review(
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

    tx.execute(
        "INSERT INTO qb_review_logs (bank_id, question_id, source_mode, rating, is_correct, answered_at, result)
         VALUES (?1, ?2, 'exam', ?3, ?4, ?5, ?6)",
        params![
            bank_id,
            question_id,
            rating as i64,
            if is_correct { 1 } else { 0 },
            now_iso,
            if is_correct { "correct" } else { "wrong" }
        ],
    )
    .map_err(|e| format!("记录模拟考日志失败：{}", e))?;
    Ok(())
}

/// 列出指定题库的模拟考历史成绩单。
pub async fn list_exam_history(
    db: &Database,
    bank_id: String,
) -> Result<Vec<ExamSessionSummary>, String> {
    db.read(move |conn| load_exam_history_on_conn(conn, &bank_id, 30))
        .await
}

fn load_exam_history_on_conn(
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
             FROM qb_exam_sessions e
             WHERE e.bank_id = ?1
             ORDER BY e.started_at DESC
             LIMIT ?2",
        )
        .map_err(|e| format!("查询模拟考历史失败：{}", e))?;
    let rows = stmt
        .query_map(params![bank_id, limit], |row| {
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
             WHERE e.id = ?1",
            [exam_id],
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
                q.id, q.bank_id, b.name, q.question_type, q.chapter, q.section, q.order_in_bank,
                q.stem, q.options_json, q.answer_json, q.explanation, q.user_note,
                q.created_at, q.updated_at,
                COALESCE(s.attempts_count, 0), COALESCE(s.correct_count, 0), COALESCE(s.wrong_count, 0),
                COALESCE(s.consecutive_correct, 0), COALESCE(s.is_wrong, 0), COALESCE(s.is_favorite, 0),
                s.last_result, s.last_answered_at,
                COALESCE(s.srs_stage, 0), COALESCE(s.srs_ease, 2.5), COALESCE(s.srs_interval_minutes, 0),
                s.srs_due_at, q.type_label, s.wrong_reason
             FROM qb_exam_items i
             JOIN qb_questions q ON q.id = i.question_id
             JOIN qb_banks b ON b.id = q.bank_id
             LEFT JOIN qb_question_states s ON s.question_id = q.id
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

fn ensure_question_state_row(
    tx: &Transaction<'_>,
    question_id: &str,
    bank_id: &str,
) -> Result<(), String> {
    tx.execute(
        "INSERT OR IGNORE INTO qb_question_states (question_id, bank_id) VALUES (?1, ?2)",
        params![question_id, bank_id],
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
         WHERE q.id = ?1",
        [question_id],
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
             WHERE q.id IN ({})",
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

fn attach_rating_previews(
    questions: &mut [QuestionItem],
    wrong_auto_resolve_streak: u32,
    target_exam_date: Option<&str>,
    now: DateTime<FixedOffset>,
) {
    for q in questions.iter_mut() {
        let snap = SrsSnapshot {
            stage: q.state.srs_stage,
            ease: q.state.srs_ease,
            interval_minutes: q.state.srs_interval_minutes,
            consecutive_correct: q.state.consecutive_correct,
            is_wrong: q.state.is_wrong,
        };
        q.rating_previews =
            preview_rating_intervals(snap, wrong_auto_resolve_streak, target_exam_date, now);
    }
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
        rating_previews: Vec::new(),
    })
}
