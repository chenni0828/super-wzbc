use crate::features::question_bank::models::{
    AiPromptTemplate, BankDetailResponse, BankIdInput, BankMemoryAnalytics,
    DownloadOfficialBankInput, ExamConfigInput, ExamIdInput, ExamSessionDetail, ExamSessionSummary,
    ExportBankInput, ExportBankResult, ExportFormat, GradeExamSubjectiveInput, ImportCommitInput,
    ImportCommitResult, ImportPreviewInput, ImportPreviewResult, MarkPracticeUnknownInput,
    MemoryAnalyticsInput, OfficialBankCatalogInput, OfficialBankCatalogResponse,
    OfficialBankDownloadPayload, PracticeMutationResult, PracticeSessionDetail,
    PracticeSessionSlot, QuestionBankOverviewSummary, QuestionBankSummary, QuestionIdInput,
    QuestionItem, QuestionStateView, RateMemoryInput, RateMemoryResult, ResetBankProgressInput,
    SaveExamAnswerInput, SavePracticeSlotInput, SearchQuestionsInput, SearchQuestionsResult,
    SessionIdInput, StartPracticeInput, SubmitAnswerInput, SubmitAnswerResult, SubmitExamInput,
    ToggleFavoriteInput, UndoPracticeAnswerInput, UpdateBankInput, UpdateNoteInput,
    UpdateSessionCursorInput, UpsertQuestionInput,
};
use crate::features::question_bank::{official_banks, service};
use crate::shared::logger::log_info;
#[cfg(any(target_os = "android", target_os = "ios"))]
use crate::shared::logger::log_warn;
use crate::shared::storage::AppState;
use crate::shared::ApiResponse;
use tauri::{AppHandle, Manager, State};
#[cfg(desktop)]
use tauri_plugin_opener::OpenerExt;

#[cfg(target_os = "android")]
use tauri_plugin_android_auth::AndroidAuthExt;
#[cfg(target_os = "ios")]
use tauri_plugin_ios_auth::IosAuthExt;

#[tauri::command]
pub async fn qb_get_overview_summary(
    state: State<'_, AppState>,
) -> Result<ApiResponse<QuestionBankOverviewSummary>, String> {
    Ok(service::get_overview_summary(&state).await)
}

#[tauri::command]
pub async fn qb_import_exam_candidates(
    state: State<'_, AppState>,
) -> Result<ApiResponse<(Option<String>, Vec<super::models::LinkedExamCandidate>)>, String> {
    Ok(match super::repository::import_exam_candidates(&state.db).await {
        Ok(data) => ApiResponse::ok(data, "已读取可关联考试"),
        Err(err) => ApiResponse::internal_error(err),
    })
}

#[tauri::command]
pub async fn qb_list_banks(
    state: State<'_, AppState>,
) -> Result<ApiResponse<Vec<QuestionBankSummary>>, String> {
    Ok(service::list_banks(&state).await)
}

#[tauri::command]
pub async fn qb_list_official_banks(
    state: State<'_, AppState>,
    input: Option<OfficialBankCatalogInput>,
) -> Result<ApiResponse<OfficialBankCatalogResponse>, String> {
    let force_refresh = input.and_then(|v| v.force_refresh).unwrap_or(false);
    Ok(official_banks::list_official_banks(&state, force_refresh).await)
}

#[tauri::command]
pub async fn qb_download_official_bank(
    state: State<'_, AppState>,
    input: DownloadOfficialBankInput,
) -> Result<ApiResponse<OfficialBankDownloadPayload>, String> {
    Ok(official_banks::download_official_bank(&state, input).await)
}

#[tauri::command]
pub async fn qb_get_bank_detail(
    state: State<'_, AppState>,
    input: BankIdInput,
) -> Result<ApiResponse<BankDetailResponse>, String> {
    Ok(service::get_bank_detail(&state, input.bank_id).await)
}

#[tauri::command]
pub async fn qb_get_bank_memory_analytics(
    state: State<'_, AppState>,
    input: Option<MemoryAnalyticsInput>,
) -> Result<ApiResponse<BankMemoryAnalytics>, String> {
    let bank_id = input.and_then(|v| v.bank_id);
    Ok(service::get_bank_memory_analytics(&state, bank_id).await)
}

#[tauri::command]
pub async fn qb_update_bank(
    state: State<'_, AppState>,
    input: UpdateBankInput,
) -> Result<ApiResponse<QuestionBankSummary>, String> {
    Ok(service::update_bank(&state, input).await)
}

#[tauri::command]
pub async fn qb_delete_bank(
    state: State<'_, AppState>,
    input: BankIdInput,
) -> Result<ApiResponse<bool>, String> {
    Ok(service::delete_bank(&state, input.bank_id).await)
}

#[tauri::command]
pub async fn qb_reset_bank_progress(
    state: State<'_, AppState>,
    input: ResetBankProgressInput,
) -> Result<ApiResponse<usize>, String> {
    Ok(service::reset_bank_progress(&state, input).await)
}

#[tauri::command]
pub async fn qb_list_ai_prompts() -> Result<ApiResponse<Vec<AiPromptTemplate>>, String> {
    Ok(service::list_ai_prompts())
}

#[tauri::command]
pub async fn qb_preview_import(
    state: State<'_, AppState>,
    input: ImportPreviewInput,
) -> Result<ApiResponse<ImportPreviewResult>, String> {
    Ok(service::preview_import(&state, input).await)
}

#[tauri::command]
pub async fn qb_commit_import(
    state: State<'_, AppState>,
    input: ImportCommitInput,
) -> Result<ApiResponse<ImportCommitResult>, String> {
    Ok(service::commit_import(&state, input).await)
}

#[tauri::command]
pub async fn qb_upsert_question(
    state: State<'_, AppState>,
    input: UpsertQuestionInput,
) -> Result<ApiResponse<QuestionItem>, String> {
    Ok(service::upsert_question(&state, input).await)
}

#[tauri::command]
pub async fn qb_delete_question(
    state: State<'_, AppState>,
    input: QuestionIdInput,
) -> Result<ApiResponse<bool>, String> {
    Ok(service::delete_question(&state, input.question_id).await)
}

#[tauri::command]
pub async fn qb_search_questions(
    state: State<'_, AppState>,
    input: SearchQuestionsInput,
) -> Result<ApiResponse<SearchQuestionsResult>, String> {
    Ok(service::search_questions(&state, input).await)
}

#[tauri::command]
pub async fn qb_toggle_favorite(
    state: State<'_, AppState>,
    input: ToggleFavoriteInput,
) -> Result<ApiResponse<QuestionStateView>, String> {
    Ok(service::toggle_favorite(&state, input.question_id, input.is_favorite).await)
}

#[tauri::command]
pub async fn qb_update_note(
    state: State<'_, AppState>,
    input: UpdateNoteInput,
) -> Result<ApiResponse<Option<String>>, String> {
    Ok(service::update_note(&state, input.question_id, input.note).await)
}

#[tauri::command]
pub async fn qb_remove_from_wrong(
    state: State<'_, AppState>,
    input: QuestionIdInput,
) -> Result<ApiResponse<QuestionStateView>, String> {
    Ok(service::remove_from_wrong(&state, input.question_id).await)
}

#[tauri::command]
pub async fn qb_start_or_resume_session(
    state: State<'_, AppState>,
    input: StartPracticeInput,
) -> Result<ApiResponse<PracticeSessionDetail>, String> {
    Ok(service::start_or_resume_session(&state, input).await)
}

#[tauri::command]
pub async fn qb_submit_answer(
    state: State<'_, AppState>,
    input: SubmitAnswerInput,
) -> Result<ApiResponse<SubmitAnswerResult>, String> {
    Ok(service::submit_answer(&state, input).await)
}

#[tauri::command]
pub async fn qb_rate_memory(
    state: State<'_, AppState>,
    input: RateMemoryInput,
) -> Result<ApiResponse<RateMemoryResult>, String> {
    Ok(service::rate_memory(&state, input).await)
}

#[tauri::command]
pub async fn qb_update_session_cursor(
    state: State<'_, AppState>,
    input: UpdateSessionCursorInput,
) -> Result<ApiResponse<()>, String> {
    Ok(service::update_session_cursor(&state, input).await)
}

#[tauri::command]
pub async fn qb_save_practice_slot(
    state: State<'_, AppState>,
    input: SavePracticeSlotInput,
) -> Result<ApiResponse<PracticeSessionSlot>, String> {
    Ok(service::save_practice_slot(&state, input).await)
}

#[tauri::command]
pub async fn qb_mark_practice_unknown(
    state: State<'_, AppState>,
    input: MarkPracticeUnknownInput,
) -> Result<ApiResponse<PracticeMutationResult>, String> {
    Ok(service::mark_practice_unknown(&state, input).await)
}

#[tauri::command]
pub async fn qb_undo_practice_answer(
    state: State<'_, AppState>,
    input: UndoPracticeAnswerInput,
) -> Result<ApiResponse<PracticeMutationResult>, String> {
    Ok(service::undo_practice_answer(&state, input).await)
}

#[tauri::command]
pub async fn qb_abandon_session(
    state: State<'_, AppState>,
    input: SessionIdInput,
) -> Result<ApiResponse<()>, String> {
    Ok(service::abandon_session(&state, input.session_id).await)
}

#[tauri::command]
pub async fn qb_start_exam(
    state: State<'_, AppState>,
    input: ExamConfigInput,
) -> Result<ApiResponse<ExamSessionDetail>, String> {
    Ok(service::start_exam(&state, input).await)
}

#[tauri::command]
pub async fn qb_save_exam_answer(
    state: State<'_, AppState>,
    input: SaveExamAnswerInput,
) -> Result<ApiResponse<()>, String> {
    Ok(service::save_exam_answer(&state, input).await)
}

#[tauri::command]
pub async fn qb_submit_exam(
    state: State<'_, AppState>,
    input: SubmitExamInput,
) -> Result<ApiResponse<ExamSessionDetail>, String> {
    Ok(service::submit_exam(&state, input.exam_id, input.elapsed_seconds, input.answers).await)
}

#[tauri::command]
pub async fn qb_grade_exam_subjective(
    state: State<'_, AppState>,
    input: GradeExamSubjectiveInput,
) -> Result<ApiResponse<ExamSessionDetail>, String> {
    Ok(service::grade_exam_subjective(&state, input).await)
}

#[tauri::command]
pub async fn qb_list_exam_history(
    state: State<'_, AppState>,
    input: BankIdInput,
) -> Result<ApiResponse<Vec<ExamSessionSummary>>, String> {
    Ok(service::list_exam_history(&state, input.bank_id).await)
}

#[tauri::command]
pub async fn qb_get_exam_detail(
    state: State<'_, AppState>,
    input: ExamIdInput,
) -> Result<ApiResponse<ExamSessionDetail>, String> {
    Ok(service::get_exam_detail(&state, input.exam_id).await)
}

#[tauri::command]
pub async fn qb_abandon_exam(
    state: State<'_, AppState>,
    input: ExamIdInput,
) -> Result<ApiResponse<bool>, String> {
    Ok(service::abandon_exam(&state, input.exam_id).await)
}

/// 导出题库为 `.jsonl` 或 `.json`：
/// - Windows 桌面端落盘至系统下载目录并用资源管理器高亮定位；
/// - Android 移动端落盘至应用缓存目录并复用 `tauri-plugin-android-auth` 调起系统分享面板（零额外权限）。
#[tauri::command]
pub async fn qb_export_bank(
    app: AppHandle,
    state: State<'_, AppState>,
    input: ExportBankInput,
) -> Result<ApiResponse<ExportBankResult>, String> {
    let format = input.format.unwrap_or(ExportFormat::Jsonl);
    let (bank_name, file_name, content, question_count) =
        match service::prepare_bank_export(&state, input.bank_id, format).await {
            Ok(v) => v,
            Err(err) => return Ok(ApiResponse::validation_error(err)),
        };

    #[cfg(desktop)]
    {
        let export_dir = match app.path().download_dir() {
            Ok(dir) => dir,
            Err(_) => state.base_dir.join("exports"),
        };
        let export_path = match service::write_exported_bank_file(&export_dir, &file_name, &content)
        {
            Ok(path) => path,
            Err(err) => return Ok(ApiResponse::internal_error(err)),
        };

        let opened_location = app.opener().reveal_item_in_dir(&export_path).is_ok();
        log_info(
            "question_bank",
            format!(
                "已导出桌面端题库文件（questions={}, bytes={}, revealed={}）",
                question_count,
                content.len(),
                opened_location
            ),
        );
        let result = service::build_export_bank_result(
            bank_name,
            file_name,
            export_path.clone(),
            content,
            question_count,
            opened_location,
            false,
        );
        let msg = if opened_location {
            format!("题库已导出并定位：{}", export_path.display())
        } else {
            format!("题库已导出至：{}", export_path.display())
        };
        return Ok(ApiResponse::ok(result, msg));
    }

    #[cfg(target_os = "android")]
    {
        let export_dir = app
            .path()
            .app_cache_dir()
            .unwrap_or_else(|_| state.base_dir.clone())
            .join("exports");
        let export_path = match service::write_exported_bank_file(&export_dir, &file_name, &content)
        {
            Ok(path) => path,
            Err(err) => return Ok(ApiResponse::internal_error(err)),
        };

        let should_share = input.share_on_mobile.unwrap_or(true);
        let mut shared_via_system = false;
        if should_share {
            let path_str = export_path.to_string_lossy().to_string();
            let mime = match format {
                ExportFormat::Json => "application/json",
                ExportFormat::Jsonl => "text/plain",
                ExportFormat::MarkdownWrong => "text/markdown",
            };
            match app
                .android_auth()
                .share_file(
                    path_str,
                    mime.to_string(),
                    format!("分享题库：{}", bank_name),
                )
                .await
            {
                Ok(()) => shared_via_system = true,
                Err(err) => {
                    log_warn("question_bank", format!("Android 调起系统分享题库失败：{}", err));
                }
            }
        }

        log_info(
            "question_bank",
            format!(
                "已生成 Android 题库导出文件（questions={}, bytes={}, shared={}）",
                question_count,
                content.len(),
                shared_via_system
            ),
        );
        let result = service::build_export_bank_result(
            bank_name,
            file_name,
            export_path,
            content,
            question_count,
            false,
            shared_via_system,
        );
        let msg = if shared_via_system {
            "已导出题库并调起系统分享面板"
        } else {
            "已生成题库导出内容，可直接复制分享"
        };
        return Ok(ApiResponse::ok(result, msg));
    }

    #[cfg(target_os = "ios")]
    {
        let export_dir = app
            .path()
            .app_cache_dir()
            .unwrap_or_else(|_| state.base_dir.clone())
            .join("exports");
        let export_path = match service::write_exported_bank_file(&export_dir, &file_name, &content)
        {
            Ok(path) => path,
            Err(err) => return Ok(ApiResponse::internal_error(err)),
        };

        let should_share = input.share_on_mobile.unwrap_or(true);
        let mut shared_via_system = false;
        if should_share {
            let path_str = export_path.to_string_lossy().to_string();
            let mime = match format {
                ExportFormat::Json => "application/json",
                ExportFormat::Jsonl => "text/plain",
                ExportFormat::MarkdownWrong => "text/markdown",
            };
            match app
                .ios_auth()
                .share_file(
                    path_str,
                    mime.to_string(),
                    format!("分享题库：{}", bank_name),
                )
                .await
            {
                Ok(()) => shared_via_system = true,
                Err(err) => {
                    log_warn("question_bank", format!("iOS 调起系统分享题库失败：{}", err));
                }
            }
        }

        log_info(
            "question_bank",
            format!(
                "已生成 iOS 题库导出文件（questions={}, bytes={}, shared={}）",
                question_count,
                content.len(),
                shared_via_system
            ),
        );
        let result = service::build_export_bank_result(
            bank_name,
            file_name,
            export_path,
            content,
            question_count,
            false,
            shared_via_system,
        );
        let msg = if shared_via_system {
            "已导出题库并调起系统分享面板"
        } else {
            "已生成题库导出内容，可直接复制分享"
        };
        return Ok(ApiResponse::ok(result, msg));
    }

    #[cfg(not(any(desktop, target_os = "android", target_os = "ios")))]
    {
        let export_dir = state.base_dir.join("exports");
        let export_path = match service::write_exported_bank_file(&export_dir, &file_name, &content)
        {
            Ok(path) => path,
            Err(err) => return Ok(ApiResponse::internal_error(err)),
        };
        let result = service::build_export_bank_result(
            bank_name,
            file_name,
            export_path,
            content,
            question_count,
            false,
            false,
        );
        Ok(ApiResponse::ok(result, "已导出题库文件"))
    }
}
