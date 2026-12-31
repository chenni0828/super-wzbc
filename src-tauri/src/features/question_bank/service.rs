use crate::features::question_bank::models::{
    AiPromptTemplate, BankDetailResponse, BankMemoryAnalytics, DuplicateStrategy, ExamConfigInput,
    ExamSessionDetail, ExamSessionSummary, ExportBankResult, ExportFormat,
    GradeExamSubjectiveInput, ImportCommitInput, ImportCommitResult, ImportFormat,
    ImportPreviewInput, ImportPreviewResult, ImportSampleItem, MarkPracticeUnknownInput,
    PracticeMutationResult, PracticeSessionDetail, PracticeSessionSlot,
    QuestionBankOverviewSummary, QuestionBankSummary, QuestionItem, QuestionStateView,
    QuestionType, RateMemoryInput, RateMemoryResult, ResetBankProgressInput, SaveExamAnswerInput,
    SavePracticeSlotInput, UndoPracticeAnswerInput,
    SearchQuestionsInput, SearchQuestionsResult, StartPracticeInput, SubmitAnswerInput,
    SubmitAnswerResult, UpdateBankInput, UpdateSessionCursorInput, UpsertQuestionInput,
};
use crate::features::question_bank::parser::{
    builtin_ai_prompt_templates, count_by_question_type, parse_import_payload,
    serialize_bank_export,
};
use crate::features::question_bank::repository;
use crate::shared::logger::log_info;
use crate::shared::storage::AppState;
use crate::shared::time::{now_iso_shanghai, shanghai_offset};
use crate::shared::ApiResponse;
use chrono::{NaiveDate, Utc};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

fn validate_optional_exam_date(raw: Option<&str>) -> Result<(), String> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    NaiveDate::parse_from_str(s, "%Y-%m-%d")
        .map(|_| ())
        .map_err(|_| "目标考试日期格式应为 YYYY-MM-DD（例如 2026-06-20）".to_string())
}

pub async fn get_overview_summary(state: &AppState) -> ApiResponse<QuestionBankOverviewSummary> {
    match repository::get_overview_summary(&state.db).await {
        Ok(summary) => {
            if summary.bank_count == 0 {
                ApiResponse::empty(summary, "尚未导入本地题库")
            } else {
                ApiResponse::ok(summary, "已加载题库概览")
            }
        }
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn list_banks(state: &AppState) -> ApiResponse<Vec<QuestionBankSummary>> {
    match repository::list_banks(&state.db).await {
        Ok(banks) => {
            if banks.is_empty() {
                ApiResponse::empty(banks, "还没有本地题库，可通过文本或 AI 提示词快速导入")
            } else {
                ApiResponse::ok(banks, "已加载本地题库列表")
            }
        }
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn get_bank_detail(
    state: &AppState,
    bank_id: String,
) -> ApiResponse<BankDetailResponse> {
    if bank_id.trim().is_empty() {
        return ApiResponse::validation_error("题库标识不能为空");
    }
    match repository::get_bank_detail(&state.db, bank_id).await {
        Ok(Some(detail)) => ApiResponse::ok(detail, "已加载题库工作台详情"),
        Ok(None) => ApiResponse::validation_error("未找到该题库，可能已被删除"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn get_bank_memory_analytics(
    state: &AppState,
    bank_id: Option<String>,
) -> ApiResponse<BankMemoryAnalytics> {
    let normalized = bank_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    match repository::get_bank_memory_analytics(&state.db, normalized).await {
        Ok(Some(analytics)) => ApiResponse::ok(analytics, "已加载个性化记忆曲线分析"),
        Ok(None) => ApiResponse::validation_error("未找到该题库，可能已被删除"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn update_bank(
    state: &AppState,
    input: UpdateBankInput,
) -> ApiResponse<QuestionBankSummary> {
    if input.bank_id.trim().is_empty() {
        return ApiResponse::validation_error("题库标识不能为空");
    }
    if let Err(err) = validate_optional_exam_date(input.target_exam_date.as_deref()) {
        return ApiResponse::validation_error(err);
    }
    if let Some(name) = input.name.as_deref() {
        if name.trim().is_empty() {
            return ApiResponse::validation_error("题库名称不能为空");
        }
    }
    match repository::update_bank(&state.db, input).await {
        Ok(Some(bank)) => ApiResponse::ok(bank, "已保存题库设置"),
        Ok(None) => ApiResponse::validation_error("未找到该题库"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn delete_bank(state: &AppState, bank_id: String) -> ApiResponse<bool> {
    if bank_id.trim().is_empty() {
        return ApiResponse::validation_error("题库标识不能为空");
    }
    match repository::delete_bank(&state.db, bank_id.clone()).await {
        Ok(true) => {
            log_info("question_bank", format!("已删除本地题库 id={}", bank_id));
            ApiResponse::ok(true, "已删除题库及相关刷题记录")
        }
        Ok(false) => ApiResponse::validation_error("未找到待删除的题库"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn reset_bank_progress(
    state: &AppState,
    input: ResetBankProgressInput,
) -> ApiResponse<usize> {
    if input.bank_id.trim().is_empty() {
        return ApiResponse::validation_error("题库标识不能为空");
    }
    let wrong_only = input
        .scope
        .as_deref()
        .map(|s| s.eq_ignore_ascii_case("wrong_only"))
        .unwrap_or(false);
    match repository::reset_bank_progress(&state.db, input.bank_id, wrong_only).await {
        Ok(count) => {
            let msg = if wrong_only {
                format!("已清空 {} 道错题记录", count)
            } else {
                "已重置该题库的全部作答进度与记忆曲线（题目与收藏均已保留）".to_string()
            };
            ApiResponse::ok(count, msg)
        }
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub fn list_ai_prompts() -> ApiResponse<Vec<AiPromptTemplate>> {
    ApiResponse::ok(builtin_ai_prompt_templates(), "已加载 AI 提示词工坊模板")
}

/// 导入 Dry-Run 预检：嗅探格式、统计题型/章节/重复/末行截断，不写库。
pub async fn preview_import(
    state: &AppState,
    input: ImportPreviewInput,
) -> ApiResponse<ImportPreviewResult> {
    if input.raw_text.trim().is_empty() {
        return ApiResponse::validation_error("请先粘贴题库内容或选择导入文件");
    }
    let hint = input.format_hint.unwrap_or(ImportFormat::Auto);
    let mut parsed = parse_import_payload(&input.raw_text, hint);

    let mut official_update = None;
    let duplicate_in_target_bank = if let Some(bid) = input
        .target_bank_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !parsed.questions.is_empty() && parsed.questions.iter().all(|q| q.fingerprint.starts_with("official:")) {
            let target = bid.to_string();
            let questions = parsed.questions.clone();
            let plan = match state.db.read(move |conn| {
                repository::official_update::plan_on_conn(conn, &target, &questions)
            }).await {
                Ok(plan) => plan,
                Err(err) => return ApiResponse::validation_error(err),
            };
            let count = parsed.questions.len() - plan.preview.added;
            official_update = Some(plan.preview);
            count
        } else {
            match repository::preview_duplicates(&state.db, bid.to_string(), parsed.questions.clone())
                .await
            {
                Ok((count, mut conflicts)) => {
                    conflicts.append(&mut parsed.warnings);
                    parsed.warnings = conflicts;
                    count
                }
                Err(err) => return ApiResponse::internal_error(err),
            }
        }
    } else {
        0
    };

    let type_counts = count_by_question_type(&parsed.questions);
    let mut chapter_seen = HashSet::new();
    let mut chapters = Vec::new();
    for q in &parsed.questions {
        let ch = if q.chapter.trim().is_empty() {
            "未分章".to_string()
        } else {
            q.chapter.clone()
        };
        if chapter_seen.insert(ch.clone()) {
            chapters.push(ch);
        }
    }

    let sample_questions: Vec<ImportSampleItem> = parsed
        .questions
        .iter()
        .take(5)
        .map(|q| ImportSampleItem {
            question_type: q.question_type,
            type_label: q.type_label.clone(),
            chapter: q.chapter.clone(),
            section: q.section.clone(),
            stem: q.stem.clone(),
            option_count: q.options.len(),
            has_explanation: q
                .explanation
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false),
        })
        .collect();

    let valid_count = parsed.questions.len();
    let result = ImportPreviewResult {
        official_update,
        detected_format: parsed.detected_format,
        suggested_bank_name: parsed.suggested_bank_name,
        total_parsed: parsed.total_parsed,
        valid_count,
        duplicate_in_payload: parsed.duplicate_in_payload,
        duplicate_in_target_bank,
        truncated_tail_ignored: parsed.truncated_tail_ignored,
        warnings: parsed.warnings.into_iter().take(20).collect(),
        type_counts,
        chapters,
        sample_questions,
    };

    if valid_count == 0 {
        ApiResponse::validation_error(
            "未能从当前文本中解析出有效题目；建议使用「AI 提示词」整理为 JSONL 后再导入",
        )
    } else {
        ApiResponse::ok(
            result,
            format!("预检完成，识别出 {} 道有效题目", valid_count),
        )
    }
}

/// 正式执行导入（支持新建题库或增量追加到既有题库）。
pub async fn commit_import(
    state: &AppState,
    input: ImportCommitInput,
) -> ApiResponse<ImportCommitResult> {
    if input.raw_text.trim().is_empty() {
        return ApiResponse::validation_error("导入内容不能为空");
    }
    if input
        .bank_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_none()
        && input
            .new_bank_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_none()
    {
        return ApiResponse::validation_error("请选择已有题库或填写新题库名称");
    }
    if let Err(err) = validate_optional_exam_date(input.target_exam_date.as_deref()) {
        return ApiResponse::validation_error(err);
    }

    let hint = input.format_hint.unwrap_or(ImportFormat::Auto);
    let parsed = parse_import_payload(&input.raw_text, hint);
    if parsed.questions.is_empty() {
        return ApiResponse::validation_error(
            "未解析到可导入的有效题目，请先预检内容格式或借助 AI 提示词转换",
        );
    }

    let strategy = input.duplicate_strategy.unwrap_or(DuplicateStrategy::Skip);
    let warning_count = parsed.warnings.len();
    let remove_obsolete_official = input.remove_obsolete_official.unwrap_or(false);
    if strategy == DuplicateStrategy::OfficialUpdate
        && (warning_count > 0
            || parsed.truncated_tail_ignored
            || parsed.duplicate_in_payload > 0
            || input.expected_question_count.is_some_and(|count| count != parsed.questions.len())
            || parsed.questions.iter().any(|q| !q.fingerprint.starts_with("official:")))
    {
        return ApiResponse::validation_error("官方题库解析不完整，已取消导入，本地数据未更改");
    }
    match repository::commit_import_questions(
        &state.db,
        input.bank_id,
        input.official_bank_id,
        input.official_item_id,
        input.official_version,
        input.official_content_sha256,
        remove_obsolete_official,
        input.new_bank_name,
        input.description,
        input.target_exam_date,
        input.linked_exam,
        input.exam_account_key,
        repository::ImportBatch {
            questions: parsed.questions,
            expected_checkpoint: input.expected_official_checkpoint,
        },
        strategy,
        parsed.truncated_tail_ignored,
        warning_count,
    )
    .await
    {
        Ok(res) => {
            log_info(
                "question_bank",
                format!(
                    "导入题库完成（bankId={}, inserted={}, updated={}, skipped={}, removed={}, truncatedTail={}）",
                    res.bank_id,
                    res.inserted_count,
                    res.updated_count,
                    res.skipped_count,
                    res.removed_count,
                    res.truncated_tail_ignored
                ),
            );
            let mut msg = format!("已导入 {} 道新题", res.inserted_count);
            if res.updated_count > 0 {
                msg.push_str(&format!("，更新 {} 道题目", res.updated_count));
            }
            if res.removed_count > 0 {
                msg.push_str(&format!("，移除 {} 道已下线旧题", res.removed_count));
            }
            if res.skipped_count > 0 {
                msg.push_str(&format!("，跳过 {} 道重复题", res.skipped_count));
            }
            if res.truncated_tail_ignored {
                msg.push_str("（已自动忽略被截断的末行）");
            }
            ApiResponse::ok(res, msg)
        }
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn upsert_question(
    state: &AppState,
    input: UpsertQuestionInput,
) -> ApiResponse<QuestionItem> {
    if input.stem.trim().is_empty() {
        return ApiResponse::validation_error("题干内容不能为空");
    }
    if matches!(
        input.question_type,
        QuestionType::SingleChoice | QuestionType::MultipleChoice
    ) {
        let opts = input.options.as_deref().unwrap_or(&[]);
        if opts.len() < 2 {
            return ApiResponse::validation_error("选择题至少需要填写 2 个选项");
        }
        let valid_keys: HashSet<String> = opts
            .iter()
            .map(|o| o.key.trim().to_ascii_uppercase())
            .filter(|k| !k.is_empty())
            .collect();
        match &input.answer {
            crate::features::question_bank::models::QuestionAnswer::Single { choice } => {
                if !valid_keys.contains(&choice.trim().to_ascii_uppercase()) {
                    return ApiResponse::validation_error("单选题正确答案必须对应已填写的非空选项");
                }
            }
            crate::features::question_bank::models::QuestionAnswer::Multiple { choices } => {
                if choices.is_empty()
                    || choices
                        .iter()
                        .any(|c| !valid_keys.contains(&c.trim().to_ascii_uppercase()))
                {
                    return ApiResponse::validation_error("多选题正确答案必须全部对应已填写的非空选项");
                }
            }
            _ => {}
        }
    }
    match repository::upsert_question(&state.db, input).await {
        Ok(item) => ApiResponse::ok(item, "已保存题目"),
        Err(err) => ApiResponse::validation_error(err),
    }
}

pub async fn delete_question(state: &AppState, question_id: String) -> ApiResponse<bool> {
    if question_id.trim().is_empty() {
        return ApiResponse::validation_error("题目标识不能为空");
    }
    match repository::delete_question(&state.db, question_id).await {
        Ok(true) => ApiResponse::ok(true, "已删除题目"),
        Ok(false) => ApiResponse::validation_error("未找到该题目"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn search_questions(
    state: &AppState,
    input: SearchQuestionsInput,
) -> ApiResponse<SearchQuestionsResult> {
    let has_filter = input.question_type.is_some()
        || input.only_wrong.unwrap_or(false)
        || input.only_favorite.unwrap_or(false)
        || input
            .type_label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some()
        || input
            .chapter
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some()
        || input
            .bank_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some();
    if input.query.trim().is_empty() && !has_filter {
        return ApiResponse::empty(
            SearchQuestionsResult {
                items: Vec::new(),
                total_matched: 0,
                used_fts: false,
            },
            "输入关键词即可全库搜索题干、选项、解析或笔记",
        );
    }

    match repository::search_questions(&state.db, input).await {
        Ok(res) => {
            if res.items.is_empty() {
                ApiResponse::empty(res, "没有找到匹配的题目")
            } else {
                let msg = format!("找到 {} 道匹配题目", res.total_matched);
                ApiResponse::ok(res, msg)
            }
        }
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn toggle_favorite(
    state: &AppState,
    question_id: String,
    is_favorite: Option<bool>,
) -> ApiResponse<QuestionStateView> {
    if question_id.trim().is_empty() {
        return ApiResponse::validation_error("题目标识不能为空");
    }
    match repository::toggle_favorite(&state.db, question_id, is_favorite).await {
        Ok(state_view) => {
            let msg = if state_view.is_favorite {
                "已加入收藏夹"
            } else {
                "已取消收藏"
            };
            ApiResponse::ok(state_view, msg)
        }
        Err(err) => ApiResponse::validation_error(err),
    }
}

pub async fn update_note(
    state: &AppState,
    question_id: String,
    note: String,
) -> ApiResponse<Option<String>> {
    if question_id.trim().is_empty() {
        return ApiResponse::validation_error("题目标识不能为空");
    }
    match repository::update_note(&state.db, question_id, note).await {
        Ok(saved) => {
            let msg = if saved.is_some() {
                "已保存个人笔记"
            } else {
                "已清空个人笔记"
            };
            ApiResponse::ok(saved, msg)
        }
        Err(err) => ApiResponse::validation_error(err),
    }
}

pub async fn remove_from_wrong(
    state: &AppState,
    question_id: String,
) -> ApiResponse<QuestionStateView> {
    if question_id.trim().is_empty() {
        return ApiResponse::validation_error("题目标识不能为空");
    }
    match repository::remove_from_wrong(&state.db, question_id).await {
        Ok(state_view) => ApiResponse::ok(state_view, "已从错题本移出"),
        Err(err) => ApiResponse::validation_error(err),
    }
}

pub async fn start_or_resume_session(
    state: &AppState,
    input: StartPracticeInput,
) -> ApiResponse<PracticeSessionDetail> {
    if input.bank_id.trim().is_empty() {
        return ApiResponse::validation_error("题库标识不能为空");
    }
    match repository::start_or_resume_practice_session(&state.db, input).await {
        Ok(session) => {
            let msg = if session.resumed {
                format!(
                    "已恢复上次进度（第 {}/{} 题）",
                    session.current_index + 1,
                    session.slots.len()
                )
            } else {
                format!("已准备好 {} 道题目", session.slots.len())
            };
            ApiResponse::ok(session, msg)
        }
        Err(err) => ApiResponse::validation_error(err),
    }
}

pub async fn submit_answer(
    state: &AppState,
    input: SubmitAnswerInput,
) -> ApiResponse<SubmitAnswerResult> {
    if input.question_id.trim().is_empty() {
        return ApiResponse::validation_error("题目标识不能为空");
    }
    match repository::submit_answer(&state.db, input).await {
        Ok(res) => {
            let msg = if res.is_correct { "回答正确" } else { "回答有误" };
            ApiResponse::ok(res, msg)
        }
        Err(err) => ApiResponse::validation_error(err),
    }
}

pub async fn rate_memory(
    state: &AppState,
    input: RateMemoryInput,
) -> ApiResponse<RateMemoryResult> {
    if input.question_id.trim().is_empty() {
        return ApiResponse::validation_error("题目标识不能为空");
    }
    if !matches!(input.rating, 1 | 3) {
        return ApiResponse::validation_error("请选择答对或答错");
    }
    match repository::rate_memory(&state.db, input).await {
        Ok(res) => ApiResponse::ok(res, "已记录判分"),
        Err(err) => ApiResponse::validation_error(err),
    }
}

pub async fn update_session_cursor(
    state: &AppState,
    input: UpdateSessionCursorInput,
) -> ApiResponse<()> {
    if input.session_id.trim().is_empty() {
        return ApiResponse::validation_error("练习会话标识不能为空");
    }
    match repository::update_session_cursor(&state.db, input).await {
        Ok(()) => ApiResponse::ok((), "已保存练习进度"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn save_practice_slot(state: &AppState, input: SavePracticeSlotInput) -> ApiResponse<PracticeSessionSlot> {
    match repository::save_practice_slot(&state.db, input).await {
        Ok(slot) => ApiResponse::ok(slot, "已保存练习草稿"),
        Err(err) => ApiResponse::validation_error(err),
    }
}

pub async fn mark_practice_unknown(state: &AppState, input: MarkPracticeUnknownInput) -> ApiResponse<PracticeMutationResult> {
    match repository::mark_practice_unknown(&state.db, input).await {
        Ok(result) => ApiResponse::ok(result, "已标记为不会"),
        Err(err) => ApiResponse::validation_error(err),
    }
}

pub async fn undo_practice_answer(state: &AppState, input: UndoPracticeAnswerInput) -> ApiResponse<PracticeMutationResult> {
    match repository::undo_practice_answer(&state.db, input).await {
        Ok(result) => ApiResponse::ok(result, "已撤销本题作答"),
        Err(err) => ApiResponse::validation_error(err),
    }
}

pub async fn abandon_session(state: &AppState, session_id: String) -> ApiResponse<()> {
    if session_id.trim().is_empty() {
        return ApiResponse::validation_error("练习会话标识不能为空");
    }
    match repository::abandon_session(&state.db, session_id).await {
        Ok(()) => ApiResponse::ok((), "已结束当前练习会话"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn start_exam(
    state: &AppState,
    input: ExamConfigInput,
) -> ApiResponse<ExamSessionDetail> {
    if input.bank_id.trim().is_empty() {
        return ApiResponse::validation_error("题库标识不能为空");
    }
    if input.type_rules.iter().all(|r| r.count == 0) {
        return ApiResponse::validation_error("请至少为一种题型设置大于 0 的出题数");
    }
    match repository::start_exam(&state.db, input).await {
        Ok(detail) => ApiResponse::ok(
            detail.clone(),
            format!("模拟试卷已生成（共 {} 题，满分 {} 分）", detail.items.len(), detail.summary.total_score),
        ),
        Err(err) => ApiResponse::validation_error(err),
    }
}

pub async fn save_exam_answer(
    state: &AppState,
    input: SaveExamAnswerInput,
) -> ApiResponse<()> {
    if input.exam_id.trim().is_empty() || input.question_id.trim().is_empty() {
        return ApiResponse::validation_error("考试与题目标识不能为空");
    }
    match repository::save_exam_answer(&state.db, input).await {
        Ok(()) => ApiResponse::ok((), "已暂存作答"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn submit_exam(
    state: &AppState,
    exam_id: String,
    elapsed_seconds: i64,
    answers: Vec<super::models::FinalExamAnswer>,
) -> ApiResponse<ExamSessionDetail> {
    if exam_id.trim().is_empty() {
        return ApiResponse::validation_error("考试标识不能为空");
    }
    match repository::submit_exam(&state.db, exam_id, elapsed_seconds, answers).await {
        Ok(detail) => {
            let msg = if detail.summary.status == "pending_self_grade" {
                format!(
                    "客观题已自动判分（{} / {} 分），请完成 {} 道主观题自评",
                    detail.objective_earned, detail.objective_total, detail.pending_subjective_count
                )
            } else {
                format!(
                    "交卷完成，本次得分 {} / {} 分",
                    detail.summary.earned_score.unwrap_or(0.0),
                    detail.summary.total_score
                )
            };
            ApiResponse::ok(detail, msg)
        }
        Err(err) => ApiResponse::validation_error(err),
    }
}

pub async fn grade_exam_subjective(
    state: &AppState,
    input: GradeExamSubjectiveInput,
) -> ApiResponse<ExamSessionDetail> {
    if input.exam_id.trim().is_empty() {
        return ApiResponse::validation_error("考试标识不能为空");
    }
    match repository::grade_exam_subjective(&state.db, input).await {
        Ok(detail) => ApiResponse::ok(
            detail.clone(),
            format!(
                "自评完成，最终得分 {} / {} 分",
                detail.summary.earned_score.unwrap_or(0.0),
                detail.summary.total_score
            ),
        ),
        Err(err) => ApiResponse::validation_error(err),
    }
}

pub async fn list_exam_history(
    state: &AppState,
    bank_id: String,
) -> ApiResponse<Vec<ExamSessionSummary>> {
    if bank_id.trim().is_empty() {
        return ApiResponse::validation_error("题库标识不能为空");
    }
    match repository::list_exam_history(&state.db, bank_id).await {
        Ok(list) => {
            if list.is_empty() {
                ApiResponse::empty(list, "还没有模拟考试记录")
            } else {
                ApiResponse::ok(list, "已加载模拟考试历史")
            }
        }
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn get_exam_detail(
    state: &AppState,
    exam_id: String,
) -> ApiResponse<ExamSessionDetail> {
    if exam_id.trim().is_empty() {
        return ApiResponse::validation_error("考试标识不能为空");
    }
    match repository::get_exam_detail(&state.db, exam_id).await {
        Ok(Some(detail)) => ApiResponse::ok(detail, "已加载模拟考详情"),
        Ok(None) => ApiResponse::validation_error("未找到该次模拟考记录"),
        Err(err) => ApiResponse::internal_error(err),
    }
}

pub async fn abandon_exam(state: &AppState, exam_id: String) -> ApiResponse<bool> {
    if exam_id.trim().is_empty() {
        return ApiResponse::validation_error("考试标识不能为空");
    }
    match repository::abandon_exam(&state.db, exam_id).await {
        Ok(deleted) => ApiResponse::ok(deleted, "已放弃未完成的模拟考试（未影响错题本与记忆曲线）"),
        Err(err) => ApiResponse::validation_error(err),
    }
}

/// 准备题库导出内容与安全文件名（不涉及平台 UI 弹窗，纯 Rust 可测）。
pub async fn prepare_bank_export(
    state: &AppState,
    bank_id: String,
    format: ExportFormat,
) -> Result<(String, String, String, usize), String> {
    let Some((bank, all_questions)) =
        repository::load_bank_with_all_questions(&state.db, bank_id).await?
    else {
        return Err("未找到待导出的题库".to_string());
    };
    let questions: Vec<QuestionItem> = if format == ExportFormat::MarkdownWrong {
        all_questions
            .into_iter()
            .filter(|q| q.state.is_wrong)
            .collect()
    } else {
        all_questions
    };
    if questions.is_empty() {
        return Err(if format == ExportFormat::MarkdownWrong {
            "当前题库暂无错题可导出".to_string()
        } else {
            "当前题库没有可导出的题目".to_string()
        });
    }
    let exported_at = now_iso_shanghai();
    let content = serialize_bank_export(&bank, &questions, format, &exported_at)?;
    let (suffix, ext) = match format {
        ExportFormat::Json => ("", "json"),
        ExportFormat::Jsonl => ("", "jsonl"),
        ExportFormat::MarkdownWrong => ("-错题本", "md"),
    };
    let stamp = Utc::now()
        .with_timezone(&shanghai_offset())
        .format("%Y%m%d-%H%M%S");
    let safe_name = sanitize_filename_part(&bank.name);
    let app_name = &crate::shared::school::active_school_manifest().app_name;
    let file_name = format!("{}-{}{}-{}.{}", app_name, safe_name, suffix, stamp, ext);
    Ok((bank.name, file_name, content, questions.len()))
}

fn sanitize_filename_part(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.trim().chars() {
        if out.chars().count() >= 32 {
            break;
        }
        if matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || ch.is_control() {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let clean = out.trim_matches(|c| c == '.' || c == '_' || c == ' ');
    if clean.is_empty() {
        "question-bank".to_string()
    } else {
        clean.to_string()
    }
}

pub fn write_exported_bank_file(
    export_dir: &Path,
    file_name: &str,
    content: &str,
) -> Result<PathBuf, String> {
    fs::create_dir_all(export_dir).map_err(|e| format!("创建题库导出目录失败：{}", e))?;
    let target = export_dir.join(file_name);
    let tmp = export_dir.join(format!("{}.tmp", file_name));
    fs::write(&tmp, content.as_bytes()).map_err(|e| format!("写入题库导出临时文件失败：{}", e))?;
    if target.exists() {
        let _ = fs::remove_file(&target);
    }
    fs::rename(&tmp, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("落盘题库导出文件失败：{}", e)
    })?;
    Ok(target)
}

pub fn build_export_bank_result(
    bank_name: String,
    file_name: String,
    file_path: PathBuf,
    content: String,
    question_count: usize,
    opened_location: bool,
    shared_via_system: bool,
) -> ExportBankResult {
    ExportBankResult {
        bank_name,
        file_name,
        file_path: file_path.to_string_lossy().to_string(),
        bytes: content.len(),
        question_count,
        opened_location,
        shared_via_system,
        exported_at: now_iso_shanghai(),
        content,
    }
}
