#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

#[cfg(feature = "wasm")]
use crate::{
    model::{
        BankReplayConfig, ImportFormat, LearningEvent, QuestionAnswer, QuestionMetaLite,
        QuestionType, UserAnswer,
    },
    parser::{compute_question_fingerprint, grade_objective_answer, parse_import_payload},
    replay::{build_mcp_study_snapshot, replay_learning_events},
};
#[cfg(feature = "wasm")]
use std::collections::HashMap;

#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn wasm_compute_fingerprint(question_type: &str, stem: &str) -> Result<String, JsValue> {
    let qt = QuestionType::from_db_str(question_type)
        .ok_or_else(|| JsValue::from_str("invalid question_type"))?;
    Ok(compute_question_fingerprint(qt, stem))
}

#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn wasm_grade_objective(
    question_type: &str,
    expected_json: &str,
    user_answer_json: &str,
) -> Result<bool, JsValue> {
    let qt = QuestionType::from_db_str(question_type)
        .ok_or_else(|| JsValue::from_str("invalid question_type"))?;
    let expected: QuestionAnswer =
        serde_json::from_str(expected_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let user: UserAnswer =
        serde_json::from_str(user_answer_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
    grade_objective_answer(qt, &expected, &user)
        .ok_or_else(|| JsValue::from_str("answer does not match question type"))
}

#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn wasm_parse_import(raw_text: &str, format_hint: &str) -> Result<String, JsValue> {
    let hint = match format_hint {
        "json" => ImportFormat::Json,
        "jsonl" => ImportFormat::Jsonl,
        "structured_text" => ImportFormat::StructuredText,
        "csv" => ImportFormat::Csv,
        _ => ImportFormat::Auto,
    };
    let bundle = parse_import_payload(raw_text, hint);
    serde_json::to_string(&bundle).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn wasm_replay_learning_events(
    events_json: &str,
    banks_json: &str,
    now_iso: &str,
) -> Result<String, JsValue> {
    let events: Vec<LearningEvent> =
        serde_json::from_str(events_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let banks_vec: Vec<BankReplayConfig> =
        serde_json::from_str(banks_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let banks: HashMap<String, BankReplayConfig> = banks_vec
        .into_iter()
        .map(|b| (b.bank_id.clone(), b))
        .collect();
    let states = replay_learning_events(&events, &banks, now_iso);
    serde_json::to_string(&states).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn wasm_build_mcp_snapshot(
    events_json: &str,
    banks_json: &str,
    questions_json: &str,
    now_iso: &str,
) -> Result<String, JsValue> {
    let events: Vec<LearningEvent> =
        serde_json::from_str(events_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let banks_vec: Vec<BankReplayConfig> =
        serde_json::from_str(banks_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let questions: Vec<QuestionMetaLite> =
        serde_json::from_str(questions_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let banks: HashMap<String, BankReplayConfig> = banks_vec
        .into_iter()
        .map(|b| (b.bank_id.clone(), b))
        .collect();
    let states = replay_learning_events(&events, &banks, now_iso);
    let snapshot = build_mcp_study_snapshot(&banks, &questions, &states, now_iso);
    serde_json::to_string(&snapshot).map_err(|e| JsValue::from_str(&e.to_string()))
}
