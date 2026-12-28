use crate::model::{
    resolve_type_label, AiPromptTemplate, DraftQuestion, ExportFormat, ImportFormat,
    QuestionAnswer, QuestionBankSummary, QuestionItem, QuestionOption, QuestionType,
    TypeCountItem, UserAnswer,
};
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedImportBundle {
    pub detected_format: ImportFormat,
    pub suggested_bank_name: Option<String>,
    pub total_parsed: usize,
    pub duplicate_in_payload: usize,
    pub truncated_tail_ignored: bool,
    pub warnings: Vec<String>,
    pub questions: Vec<DraftQuestion>,
}

/// 生成题干归一化 SHA-256 指纹，用于同题库增量导入与分批追加去重。
pub fn compute_question_fingerprint(question_type: QuestionType, stem: &str) -> String {
    let normalized = normalize_stem_for_fingerprint(stem);
    let mut hasher = Sha256::new();
    hasher.update(question_type.as_db_str().as_bytes());
    hasher.update(b"::");
    hasher.update(normalized.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        hex.push_str(&format!("{:02x}", b));
    }
    hex
}

fn normalize_stem_for_fingerprint(raw: &str) -> String {
    let converted = to_halfwidth_common(raw);
    let stripped = strip_leading_question_number(&converted);
    let mut out = String::with_capacity(stripped.len());
    for ch in stripped.chars() {
        if ch.is_whitespace() {
            continue;
        }
        let lower = ch.to_ascii_lowercase();
        out.push(lower);
    }
    out
}

fn strip_leading_question_number(raw: &str) -> &str {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"^\s*(?:第\s*\d+\s*题|\d{1,4})\s*[\.．、\)）]\s*").expect("valid stem number regex")
    });
    if let Some(m) = re.find(raw) {
        &raw[m.end()..]
    } else {
        raw.trim()
    }
}

/// 将常见全角 ASCII 字符、全角标点与负号标准化为半角，用于判分与指纹归一化。
pub fn to_halfwidth_common(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        let code = ch as u32;
        if (0xFF01..=0xFF5E).contains(&code) {
            if let Some(hw) = char::from_u32(code - 0xFEE0) {
                out.push(hw);
                continue;
            }
        }
        match ch {
            '\u{3000}' => out.push(' '),
            '−' | '–' | '—' => out.push('-'),
            '。' => out.push('.'),
            '、' => out.push(','),
            '“' | '”' => out.push('"'),
            '‘' | '’' => out.push('\''),
            _ => out.push(ch),
        }
    }
    out
}

/// 标准化单个填空答案，忽略全半角、大小写、多余空白与外层括号差异。
pub fn normalize_blank_token(raw: &str) -> String {
    let hw = to_halfwidth_common(raw);
    let trimmed = strip_sub_item_prefix(hw.trim());
    let mut out = String::with_capacity(trimmed.len());
    for ch in trimmed.chars() {
        if ch.is_whitespace() {
            continue;
        }
        out.push(ch.to_ascii_lowercase());
    }
    out
}

fn strip_sub_item_prefix(raw: &str) -> &str {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"^\s*(?:\(\d+\)|\d+[\.、\)])\s*").expect("valid sub item prefix regex")
    });
    if let Some(m) = re.find(raw) {
        &raw[m.end()..]
    } else {
        raw
    }
}

/// 将填空题答案字符串解析为「每空多同义词列表」，兼容：
/// - 多空分号：`正;负;1`、`（1）109；（2）73`
/// - 括号同义词：`X+A(或 PC 值加形式地址)`
pub fn parse_fill_blank_answer_str(raw: &str) -> Vec<Vec<String>> {
    let cleaned = raw.trim();
    if cleaned.is_empty() {
        return vec![];
    }

    // 按分号拆多空（优先全角或半角分号，其次换行）
    let segments: Vec<&str> = if cleaned.contains('；') || cleaned.contains(';') {
        cleaned.split(|c| c == '；' || c == ';').collect()
    } else if cleaned.contains('\n') {
        cleaned.lines().collect()
    } else {
        vec![cleaned]
    };

    let mut blanks: Vec<Vec<String>> = Vec::new();
    for seg in segments {
        let trimmed = strip_sub_item_prefix(&to_halfwidth_common(seg.trim())).trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        let mut variants: Vec<String> = Vec::new();
        push_unique_nonempty(&mut variants, seg.trim().to_string());
        push_unique_nonempty(&mut variants, trimmed.clone());

        // 提取括号中的「或 XXX」同义表达，如 `X+A(或 PC 值加形式地址)`
        if let (Some(open), Some(close)) = (trimmed.find('('), trimmed.rfind(')')) {
            if close > open {
                let main_part = trimmed[..open].trim().to_string();
                let tail_part = trimmed[close + 1..].trim();
                let combined_without_paren = if tail_part.is_empty() {
                    main_part.clone()
                } else {
                    format!("{}{}", main_part, tail_part)
                };
                let inside = trimmed[open + 1..close].trim();
                if let Some(alt_raw) = inside
                    .strip_prefix("或")
                    .or_else(|| inside.strip_prefix("或者"))
                    .or_else(|| inside.strip_prefix("亦称"))
                    .or_else(|| inside.strip_prefix("即"))
                    .or_else(|| inside.strip_prefix("or "))
                {
                    push_unique_nonempty(&mut variants, combined_without_paren);
                    for piece in alt_raw.split(|c| c == '/' || c == '、' || c == '或') {
                        push_unique_nonempty(&mut variants, piece.trim().to_string());
                    }
                }
            }
        }

        // 若单空内部以 ` / ` 或 `|` 分隔同义词（非分数），拆为多个等价答案
        if trimmed.contains('|') {
            for piece in trimmed.split('|') {
                push_unique_nonempty(&mut variants, piece.trim().to_string());
            }
        }

        blanks.push(variants);
    }

    blanks
}

fn push_unique_nonempty(list: &mut Vec<String>, candidate: String) {
    let trimmed = candidate.trim();
    if trimmed.is_empty() {
        return;
    }
    if !list.iter().any(|item| item == trimmed) {
        list.push(trimmed.to_string());
    }
}

/// 客观题自动判分（单选 / 多选 / 判断 / 填空宽松比对）。
/// 简答与计算综合题不在此判分，由前端展开参考答案后由用户自评记忆档位。
pub fn grade_objective_answer(
    question_type: QuestionType,
    expected: &QuestionAnswer,
    user: &UserAnswer,
) -> Option<bool> {
    match (question_type, expected, user) {
        (
            QuestionType::SingleChoice,
            QuestionAnswer::Single { choice: exp },
            UserAnswer::Single { choice: got },
        ) => Some(exp.trim().eq_ignore_ascii_case(got.trim())),
        (
            QuestionType::MultipleChoice,
            QuestionAnswer::Multiple { choices: exp },
            UserAnswer::Multiple { choices: got },
        ) => {
            let mut e: Vec<String> = exp
                .iter()
                .map(|s| s.trim().to_ascii_uppercase())
                .filter(|s| !s.is_empty())
                .collect();
            let mut g: Vec<String> = got
                .iter()
                .map(|s| s.trim().to_ascii_uppercase())
                .filter(|s| !s.is_empty())
                .collect();
            e.sort();
            e.dedup();
            g.sort();
            g.dedup();
            Some(!e.is_empty() && e == g)
        }
        (
            QuestionType::TrueFalse,
            QuestionAnswer::TrueFalse { value: exp },
            UserAnswer::TrueFalse { value: got },
        ) => Some(exp == got),
        (
            QuestionType::FillBlank,
            QuestionAnswer::FillBlank { blanks },
            UserAnswer::FillBlank { values },
        ) => Some(grade_fill_blank(blanks, values)),
        (
            QuestionType::FillBlank,
            QuestionAnswer::FillBlank { blanks },
            UserAnswer::Text { text },
        ) => {
            let split: Vec<String> = if blanks.len() > 1
                && (text.contains('；') || text.contains(';') || text.contains('\n'))
            {
                text.split(|c| c == '；' || c == ';' || c == '\n')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            } else {
                vec![text.clone()]
            };
            Some(grade_fill_blank(blanks, &split))
        }
        _ => None,
    }
}

fn grade_fill_blank(expected_blanks: &[Vec<String>], user_values: &[String]) -> bool {
    if expected_blanks.is_empty() {
        return false;
    }

    // 如果用户只填了一个输入框但期望多空，尝试按分号/换行拆分
    let normalized_user: Vec<String> = if user_values.len() == 1 && expected_blanks.len() > 1 {
        let single = user_values[0].trim();
        let parts: Vec<String> = single
            .split(|c| c == '；' || c == ';' || c == '\n')
            .map(normalize_blank_token)
            .filter(|s| !s.is_empty())
            .collect();
        if parts.len() == expected_blanks.len() {
            parts
        } else {
            vec![normalize_blank_token(single)]
        }
    } else {
        user_values.iter().map(|v| normalize_blank_token(v)).collect()
    };

    if normalized_user.len() == expected_blanks.len() {
        return expected_blanks.iter().zip(normalized_user.iter()).all(
            |(accepts, got)| {
                !got.is_empty()
                    && accepts
                        .iter()
                        .any(|candidate| normalize_blank_token(candidate) == *got)
            },
        );
    }

    // 兜底：若用户在一格中拼接了所有空的首选答案
    if normalized_user.len() == 1 {
        let joined_expected: String = expected_blanks
            .iter()
            .filter_map(|slot| slot.first())
            .map(|s| normalize_blank_token(s))
            .collect::<Vec<_>>()
            .join("");
        if !joined_expected.is_empty() && normalized_user[0] == joined_expected {
            return true;
        }
    }

    false
}

/// 统计题型分布（按题库实际展示题型名 `type_label` 聚合，并按交互内核顺序 + 首次出现顺序排列）。
pub fn count_by_question_type(questions: &[DraftQuestion]) -> Vec<TypeCountItem> {
    let mut map: HashMap<String, (QuestionType, u32, usize)> = HashMap::new();
    for (idx, q) in questions.iter().enumerate() {
        let label = resolve_type_label(q.question_type, Some(&q.type_label));
        let entry = map.entry(label).or_insert((q.question_type, 0, idx));
        entry.1 += 1;
    }
    let mut items: Vec<(u8, usize, TypeCountItem)> = map
        .into_iter()
        .map(|(label, (qt, count, first_idx))| {
            (
                qt.sort_rank(),
                first_idx,
                TypeCountItem {
                    question_type: qt,
                    label,
                    count,
                },
            )
        })
        .collect();
    items.sort_by_key(|(rank, first_idx, _)| (*rank, *first_idx));
    items.into_iter().map(|(_, _, item)| item).collect()
}

/// 四合一高容错导入解析入口：自动嗅探或按指定格式解析 JSON / JSONL / CSV / 规范中文题库文本。
pub fn parse_import_payload(raw_text: &str, hint: ImportFormat) -> ParsedImportBundle {
    let cleaned = raw_text
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    let stripped = strip_outer_markdown_fence(&cleaned);

    let effective_format = match hint {
        ImportFormat::Auto => detect_import_format(&stripped),
        other => other,
    };

    let mut bundle = match effective_format {
        ImportFormat::Json => parse_json_payload(&stripped),
        ImportFormat::Jsonl => parse_jsonl_payload(&stripped),
        ImportFormat::Csv => parse_csv_payload(&stripped),
        ImportFormat::StructuredText | ImportFormat::Auto => parse_structured_text(&stripped),
    };

    // 载荷内按指纹去重，保持首次出现顺序
    let total_parsed = bundle.questions.len();
    let mut seen: HashSet<String> = HashSet::with_capacity(total_parsed);
    let mut deduped: Vec<DraftQuestion> = Vec::with_capacity(total_parsed);
    let mut dup_count = 0usize;
    for q in bundle.questions {
        if seen.insert(q.fingerprint.clone()) {
            deduped.push(q);
        } else {
            dup_count += 1;
        }
    }
    bundle.total_parsed = total_parsed;
    bundle.duplicate_in_payload = dup_count;
    bundle.questions = deduped;
    bundle
}

fn strip_outer_markdown_fence(raw: &str) -> String {
    let trimmed = raw.trim();
    if !trimmed.starts_with("```") {
        return raw.to_string();
    }
    let mut lines = trimmed.lines();
    let first = lines.next().unwrap_or("");
    if !first.trim_start().starts_with("```") {
        return raw.to_string();
    }
    let mut body: Vec<&str> = lines.collect();
    if let Some(last) = body.last() {
        if last.trim() == "```" {
            body.pop();
        }
    }
    body.join("\n")
}

fn detect_import_format(text: &str) -> ImportFormat {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return ImportFormat::StructuredText;
    }

    // 1. 尝试整体 JSON（对象数组或带 questions 字段的题库包）
    if (trimmed.starts_with('[') || trimmed.starts_with('{'))
        && serde_json::from_str::<Value>(trimmed).is_ok()
    {
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            if val.is_array() || val.get("questions").and_then(|v| v.as_array()).is_some() {
                return ImportFormat::Json;
            }
            if val.is_object() {
                return ImportFormat::Jsonl;
            }
        }
    }

    // 2. 检测 JSONL（哪怕夹杂 Markdown 围栏或前后 AI 寒暄，或末行被截断）
    let json_like_lines = trimmed
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with('{'))
        .count();
    let valid_json_obj_lines = trimmed
        .lines()
        .map(str::trim)
        .filter(|line| {
            line.starts_with('{')
                && serde_json::from_str::<Value>(line)
                    .map(|v| v.is_object())
                    .unwrap_or(false)
        })
        .count();
    if valid_json_obj_lines >= 1 && json_like_lines >= 1 {
        return ImportFormat::Jsonl;
    }

    // 3. 检测 CSV 表头
    if let Some(first_line) = trimmed.lines().find(|l| !l.trim().is_empty()) {
        let lower = first_line.to_ascii_lowercase();
        let has_comma = first_line.contains(',');
        let looks_like_header = (lower.contains("stem")
            || lower.contains("question")
            || first_line.contains("题干")
            || first_line.contains("题目"))
            && (lower.contains("answer")
                || lower.contains("type")
                || first_line.contains("答案")
                || first_line.contains("题型"));
        if has_comma && looks_like_header {
            return ImportFormat::Csv;
        }
    }

    ImportFormat::StructuredText
}

fn parse_json_payload(text: &str) -> ParsedImportBundle {
    let mut warnings = Vec::new();
    let mut questions = Vec::new();
    let mut suggested_bank_name = None;

    let parsed: Result<Value, _> = serde_json::from_str(text.trim());
    match parsed {
        Ok(Value::Array(arr)) => {
            for (idx, item) in arr.iter().enumerate() {
                match parse_json_question_object(item) {
                    Ok(q) => questions.push(q),
                    Err(err) => warnings.push(format!("第 {} 条 JSON 题目已跳过：{}", idx + 1, err)),
                }
            }
        }
        Ok(Value::Object(map)) => {
            if let Some(bank_obj) = map.get("bank").and_then(|v| v.as_object()) {
                if let Some(name) = bank_obj.get("name").and_then(|v| v.as_str()) {
                    let clean = name.trim();
                    if !clean.is_empty() {
                        suggested_bank_name = Some(clean.to_string());
                    }
                }
            } else if let Some(name) = map.get("name").and_then(|v| v.as_str()) {
                let clean = name.trim();
                if !clean.is_empty() {
                    suggested_bank_name = Some(clean.to_string());
                }
            }

            if let Some(arr) = map.get("questions").and_then(|v| v.as_array()) {
                for (idx, item) in arr.iter().enumerate() {
                    match parse_json_question_object(item) {
                        Ok(q) => questions.push(q),
                        Err(err) => {
                            warnings.push(format!("第 {} 条 JSON 题目已跳过：{}", idx + 1, err))
                        }
                    }
                }
            } else {
                match parse_json_question_object(&Value::Object(map)) {
                    Ok(q) => questions.push(q),
                    Err(err) => warnings.push(format!("JSON 对象未包含有效题目：{}", err)),
                }
            }
        }
        Ok(_) => warnings.push("JSON 根节点必须是数组或包含 questions 字段的对象".to_string()),
        Err(err) => warnings.push(format!("JSON 解析失败（若内容被 AI 截断，请改用 JSONL 逐行格式）：{}", err)),
    }

    ParsedImportBundle {
        detected_format: ImportFormat::Json,
        suggested_bank_name,
        total_parsed: questions.len(),
        duplicate_in_payload: 0,
        truncated_tail_ignored: false,
        warnings,
        questions,
    }
}

fn parse_jsonl_payload(text: &str) -> ParsedImportBundle {
    let mut warnings = Vec::new();
    let mut questions = Vec::new();
    let mut truncated_tail_ignored = false;

    let lines: Vec<(usize, &str)> = text
        .lines()
        .enumerate()
        .map(|(i, l)| (i + 1, l.trim()))
        .filter(|(_, l)| !l.is_empty() && !l.starts_with("```"))
        .collect();

    let total_non_empty = lines.len();
    for (pos, (line_no, line)) in lines.iter().enumerate() {
        // 自动跳过 AI 在 JSONL 前后附带的说明文字（仅处理以 `{` 开头或包含 JSON 对象的行）
        let candidate = line.trim_end_matches(',');
        if !candidate.starts_with('{') {
            continue;
        }
        match serde_json::from_str::<Value>(candidate) {
            Ok(val) => match parse_json_question_object(&val) {
                Ok(q) => questions.push(q),
                Err(err) => warnings.push(format!("第 {} 行题目不完整已跳过：{}", line_no, err)),
            },
            Err(_) => {
                // 最后一行（或倒数非空行）遇到不完整 JSON：判定为大模型 Token 截断
                if pos + 1 == total_non_empty {
                    truncated_tail_ignored = true;
                    warnings.push(format!(
                        "检测到末行（第 {} 行）JSON 不完整，疑似 AI 输出被截断，已安全忽略末行并保留前 {} 道完整题目",
                        line_no,
                        questions.len()
                    ));
                } else {
                    warnings.push(format!("第 {} 行 JSON 语法错误，已跳过", line_no));
                }
            }
        }
    }

    ParsedImportBundle {
        detected_format: ImportFormat::Jsonl,
        suggested_bank_name: None,
        total_parsed: questions.len(),
        duplicate_in_payload: 0,
        truncated_tail_ignored,
        warnings,
        questions,
    }
}

fn parse_json_question_object(val: &Value) -> Result<DraftQuestion, String> {
    let obj = val
        .as_object()
        .ok_or_else(|| "条目不是 JSON 对象".to_string())?;

    let stem = pick_str(obj, &["q", "stem", "question", "title", "题干", "题目"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "缺少题干（q / stem）".to_string())?;

    let chapter = pick_str(obj, &["c", "chapter", "章", "章节"])
        .unwrap_or_default()
        .trim()
        .to_string();
    let section = pick_str(obj, &["s", "section", "topic", "小节", "知识点"])
        .unwrap_or_default()
        .trim()
        .to_string();
    let explanation = pick_str(obj, &["e", "explanation", "analysis", "parse", "解析"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let options = extract_options_from_json(
        obj.get("o")
            .or_else(|| obj.get("options"))
            .or_else(|| obj.get("choices"))
            .or_else(|| obj.get("选项")),
    );

    let answer_val = obj
        .get("a")
        .or_else(|| obj.get("answer"))
        .or_else(|| obj.get("ans"))
        .or_else(|| obj.get("答案"));

    let raw_type = pick_str(
        obj,
        &[
            "t",
            "type",
            "interactionType",
            "interaction_type",
            "questionType",
            "question_type",
            "题型",
        ],
    );
    let raw_label = pick_str(obj, &["tl", "typeLabel", "type_label", "label", "题型名"]);
    let (question_type, type_label) = resolve_interaction_and_label(
        raw_type.as_deref(),
        raw_label.as_deref(),
        &options,
        answer_val,
    );

    let answer = extract_answer_from_json(question_type, answer_val, &options)?;
    let fingerprint = obj.get("officialKey").and_then(Value::as_str)
        .map(|key| format!("official:{key}"))
        .unwrap_or_else(|| compute_question_fingerprint(question_type, &stem));

    Ok(DraftQuestion {
        question_type,
        type_label,
        chapter,
        section,
        stem,
        options,
        answer,
        explanation,
        fingerprint,
    })
}

fn pick_str(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<String> {
    for &k in keys {
        if let Some(v) = obj.get(k) {
            if let Some(s) = v.as_str() {
                return Some(s.to_string());
            }
        }
    }
    None
}

fn normalize_display_type_label(qt: QuestionType, raw: &str) -> String {
    let clean = raw
        .trim()
        .trim_matches(|c| matches!(c, '【' | '】' | '[' | ']' | ':' | '：' | ' '));
    if clean.is_empty() {
        return qt.default_label_cn().to_string();
    }
    // 将常见标准全称归一化为简洁一致的中文名，保留学科自定义题型名（如「名词解释」「计算综合题」「不定项选择」）
    match clean {
        "单项选择" | "单项选择题" | "单选" | "单选题" => "单选题".to_string(),
        "多项选择" | "多项选择题" | "多选" | "多选题" => "多选题".to_string(),
        "判断" | "判断题" | "是非" | "是非题" => "判断题".to_string(),
        "填空" | "填空题" => "填空题".to_string(),
        "简答" | "简答题" => "简答题".to_string(),
        "计算" | "计算题" => "计算题".to_string(),
        "计算与综合应用" | "计算与综合应用题" | "计算综合" | "计算综合题" => {
            "计算综合题".to_string()
        }
        "论述" | "论述题" => "论述题".to_string(),
        "辨析" | "辨析题" => "辨析题".to_string(),
        "名词解释" | "名词解释题" => "名词解释".to_string(),
        "案例分析" | "案例分析题" => "案例分析".to_string(),
        "材料分析" | "材料分析题" => "材料分析".to_string(),
        "不定项选择" | "不定项选择题" => "不定项选择".to_string(),
        _ => resolve_type_label(qt, Some(clean)),
    }
}

fn parse_interaction_and_label_from_heading(raw: &str) -> Option<(QuestionType, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(qt) = QuestionType::from_db_str(trimmed) {
        return Some((qt, qt.default_label_cn().to_string()));
    }
    let qt = if trimmed.contains("单选") || trimmed.contains("单项选择") {
        QuestionType::SingleChoice
    } else if trimmed.contains("多选")
        || trimmed.contains("多项选择")
        || trimmed.contains("不定项")
    {
        QuestionType::MultipleChoice
    } else if trimmed.contains("判断") || trimmed.contains("是非") || trimmed.contains("对错") {
        QuestionType::TrueFalse
    } else if trimmed.contains("填空") {
        QuestionType::FillBlank
    } else {
        QuestionType::OpenEnded
    };
    Some((qt, normalize_display_type_label(qt, trimmed)))
}

fn resolve_interaction_and_label(
    raw_type: Option<&str>,
    raw_label: Option<&str>,
    options: &[QuestionOption],
    answer_val: Option<&Value>,
) -> (QuestionType, String) {
    let explicit_label = raw_label.map(str::trim).filter(|s| !s.is_empty());

    if let Some(rt) = raw_type.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(qt) = QuestionType::from_db_str(rt) {
            let label = match explicit_label {
                Some(l) => normalize_display_type_label(qt, l),
                None => qt.default_label_cn().to_string(),
            };
            return (qt, label);
        }
        // raw_type 写了中文或自定义题型名（如「名词解释」「计算题」「不定项选择」）
        let inferred_qt = if rt.contains("单选") || rt.contains("单项选择") {
            QuestionType::SingleChoice
        } else if rt.contains("多选") || rt.contains("多项选择") || rt.contains("不定项") {
            QuestionType::MultipleChoice
        } else if rt.contains("判断") || rt.contains("是非") || rt.contains("对错") {
            QuestionType::TrueFalse
        } else if rt.contains("填空") {
            QuestionType::FillBlank
        } else if !options.is_empty() {
            infer_question_type(options, answer_val)
        } else {
            QuestionType::OpenEnded
        };
        let label = normalize_display_type_label(inferred_qt, explicit_label.unwrap_or(rt));
        return (inferred_qt, label);
    }

    let inferred_qt = infer_question_type(options, answer_val);
    let label = match explicit_label {
        Some(l) => normalize_display_type_label(inferred_qt, l),
        None => inferred_qt.default_label_cn().to_string(),
    };
    (inferred_qt, label)
}

fn infer_question_type(options: &[QuestionOption], answer_val: Option<&Value>) -> QuestionType {
    if let Some(val) = answer_val {
        if val.is_boolean() {
            return QuestionType::TrueFalse;
        }
        if let Some(obj) = val.as_object() {
            if let Some(kind) = obj.get("kind").and_then(|v| v.as_str()) {
                match kind {
                    "single" => return QuestionType::SingleChoice,
                    "multiple" => return QuestionType::MultipleChoice,
                    "true_false" => return QuestionType::TrueFalse,
                    "fill_blank" => return QuestionType::FillBlank,
                    "text" => return QuestionType::OpenEnded,
                    _ => {}
                }
            }
        }
        if !options.is_empty() {
            if val.is_array() {
                return QuestionType::MultipleChoice;
            }
            if let Some(s) = val.as_str() {
                if let Some(letters) = parse_strict_option_keys(s, options) {
                    if letters.len() > 1 {
                        return QuestionType::MultipleChoice;
                    }
                    if letters.len() == 1 {
                        return QuestionType::SingleChoice;
                    }
                }
            }
            return QuestionType::SingleChoice;
        }
        if let Some(s) = val.as_str() {
            if parse_bool_answer(s).is_some() {
                return QuestionType::TrueFalse;
            }
        }
        if val.is_array() {
            return QuestionType::FillBlank;
        }
    }
    if !options.is_empty() {
        QuestionType::SingleChoice
    } else {
        QuestionType::OpenEnded
    }
}

fn extract_options_from_json(val: Option<&Value>) -> Vec<QuestionOption> {
    let Some(v) = val else {
        return Vec::new();
    };
    let mut out = Vec::new();
    match v {
        Value::Array(arr) => {
            for (idx, item) in arr.iter().enumerate() {
                let default_key = ((b'A' + (idx as u8).min(25)) as char).to_string();
                match item {
                    Value::String(s) => {
                        let (k, text) = split_option_prefix(s, &default_key);
                        if !text.is_empty() {
                            out.push(QuestionOption { key: k, text });
                        }
                    }
                    Value::Object(map) => {
                        let key = pick_str(map, &["key", "label", "id"])
                            .unwrap_or(default_key)
                            .trim()
                            .to_ascii_uppercase();
                        let text = pick_str(map, &["text", "content", "value", "label"])
                            .unwrap_or_default()
                            .trim()
                            .to_string();
                        if !text.is_empty() {
                            out.push(QuestionOption { key, text });
                        }
                    }
                    _ => {}
                }
            }
        }
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|a, b| a.0.cmp(b.0));
            for (k, text_val) in entries {
                if let Some(text) = text_val.as_str() {
                    let clean = text.trim();
                    if !clean.is_empty() {
                        out.push(QuestionOption {
                            key: k.trim().to_ascii_uppercase(),
                            text: clean.to_string(),
                        });
                    }
                }
            }
        }
        _ => {}
    }
    out
}

fn split_option_prefix(raw: &str, fallback_key: &str) -> (String, String) {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"^\s*([A-Ha-h])\s*[\.．、:：\)）]\s*(.+)$").expect("valid option prefix regex")
    });
    let trimmed = raw.trim();
    if let Some(caps) = re.captures(trimmed) {
        let key = caps
            .get(1)
            .map(|m| m.as_str().to_ascii_uppercase())
            .unwrap_or_else(|| fallback_key.to_string());
        let text = caps
            .get(2)
            .map(|m| m.as_str().trim().to_string())
            .unwrap_or_default();
        (key, text)
    } else {
        (fallback_key.to_string(), trimmed.to_string())
    }
}

fn extract_answer_from_json(
    question_type: QuestionType,
    val: Option<&Value>,
    options: &[QuestionOption],
) -> Result<QuestionAnswer, String> {
    let Some(v) = val else {
        return Err("缺少答案字段（a / answer）".to_string());
    };

    // 直接兼容本应用导出的 tagged QuestionAnswer 结构
    if let Ok(tagged) = serde_json::from_value::<QuestionAnswer>(v.clone()) {
        return Ok(tagged);
    }

    match question_type {
        QuestionType::SingleChoice => {
            let raw = value_to_string(v);
            resolve_single_choice_answer(&raw, options)
                .map(|choice| QuestionAnswer::Single { choice })
        }
        QuestionType::MultipleChoice => {
            let raw_items: Vec<String> = match v {
                Value::Array(arr) => arr.iter().map(value_to_string).collect(),
                _ => vec![value_to_string(v)],
            };
            resolve_multiple_choice_answer(&raw_items, options)
                .map(|choices| QuestionAnswer::Multiple { choices })
        }
        QuestionType::TrueFalse => {
            if let Some(b) = v.as_bool() {
                return Ok(QuestionAnswer::TrueFalse { value: b });
            }
            let raw = value_to_string(v);
            if let Some(b) = parse_bool_answer(&raw) {
                return Ok(QuestionAnswer::TrueFalse { value: b });
            }
            Err(format!("判断题答案无法识别：{}", raw))
        }
        QuestionType::FillBlank => {
            let mut blanks: Vec<Vec<String>> = Vec::new();
            match v {
                Value::Array(arr) => {
                    for item in arr {
                        match item {
                            Value::Array(inner) => {
                                let mut slot = Vec::new();
                                for cand in inner {
                                    let s = value_to_string(cand);
                                    push_unique_nonempty(&mut slot, s);
                                }
                                if !slot.is_empty() {
                                    blanks.push(slot);
                                }
                            }
                            _ => {
                                let s = value_to_string(item);
                                let parsed_slots = parse_fill_blank_answer_str(&s);
                                if parsed_slots.len() == 1 {
                                    blanks.push(parsed_slots.into_iter().next().unwrap_or_default());
                                } else if !s.trim().is_empty() {
                                    blanks.push(vec![s.trim().to_string()]);
                                }
                            }
                        }
                    }
                }
                _ => {
                    blanks = parse_fill_blank_answer_str(&value_to_string(v));
                }
            }
            if blanks.is_empty() {
                return Err("填空题答案为空".to_string());
            }
            Ok(QuestionAnswer::FillBlank { blanks })
        }
        QuestionType::OpenEnded => {
            let text = match v {
                Value::Array(arr) => arr
                    .iter()
                    .map(value_to_string)
                    .filter(|s| !s.trim().is_empty())
                    .collect::<Vec<_>>()
                    .join("\n"),
                _ => value_to_string(v),
            };
            let trimmed = text.trim().to_string();
            if trimmed.is_empty() {
                return Err("主观题参考答案为空".to_string());
            }
            Ok(QuestionAnswer::Text { text: trimmed })
        }
    }
}

fn value_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        _ => String::new(),
    }
}

fn strip_answer_wrappers(raw: &str) -> String {
    let hw = to_halfwidth_common(raw);
    let mut s = hw.trim();
    for prefix in ["正确答案:", "正确答案：", "参考答案:", "参考答案：", "答案:", "答案：", "选"] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim();
        }
    }
    loop {
        let trimmed = s
            .strip_prefix('(')
            .and_then(|v| v.strip_suffix(')'))
            .or_else(|| s.strip_prefix('[').and_then(|v| v.strip_suffix(']')))
            .or_else(|| s.strip_prefix('【').and_then(|v| v.strip_suffix('】')))
            .or_else(|| s.strip_prefix('（').and_then(|v| v.strip_suffix('）')));
        match trimmed {
            Some(inner) => s = inner.trim(),
            None => break,
        }
    }
    s.to_string()
}

fn find_option_keys_by_text(raw: &str, options: &[QuestionOption]) -> Vec<String> {
    if options.is_empty() {
        return Vec::new();
    }
    let norm = normalize_blank_token(raw);
    if norm.is_empty() {
        return Vec::new();
    }
    options
        .iter()
        .filter(|o| normalize_blank_token(&o.text) == norm)
        .map(|o| o.key.trim().to_ascii_uppercase())
        .collect()
}

/// 严格解析独立选项字母标记（如 `"A"`、`"选 B"`、`"A, C, D"`、`"ACD"`）。
/// 绝不从普通英文单词或中文正文（如 `"Apple"`）中误抓字母，且优先避让与某选项文本精确一致的词。
fn parse_strict_option_keys(raw: &str, options: &[QuestionOption]) -> Option<Vec<String>> {
    let cleaned = strip_answer_wrappers(raw);
    if cleaned.is_empty() {
        return None;
    }
    let valid_keys: Vec<char> = if options.is_empty() {
        ('A'..='H').collect()
    } else {
        options
            .iter()
            .filter_map(|o| o.key.trim().chars().next().map(|c| c.to_ascii_uppercase()))
            .filter(|c| ('A'..='H').contains(c))
            .collect()
    };
    if valid_keys.is_empty() {
        return None;
    }

    let mut out = Vec::new();
    let mut has_delim = false;
    for ch in cleaned.chars() {
        if ch.is_ascii_alphabetic() {
            let up = ch.to_ascii_uppercase();
            if !valid_keys.contains(&up) {
                return None;
            }
            let key = up.to_string();
            if !out.contains(&key) {
                out.push(key);
            }
        } else if ch.is_whitespace()
            || matches!(
                ch,
                ',' | '，' | '、' | ';' | '；' | '/' | '|' | '+' | '&' | '-' | '.' | '。' | '(' | ')' | '（' | '）' | '[' | ']' | '【' | '】'
            )
        {
            has_delim = true;
        } else {
            return None;
        }
    }
    if out.is_empty() {
        return None;
    }
    // 无分隔符的多字母串（如 "BED"）若与某个选项的完整文本精确匹配，则交由文本匹配分支处理
    if !has_delim && out.len() > 1 && !find_option_keys_by_text(&cleaned, options).is_empty() {
        return None;
    }
    Some(out)
}

fn resolve_single_choice_answer(raw: &str, options: &[QuestionOption]) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("单选题答案为空".to_string());
    }
    // 1. 严格独立选项字母语法（如 "A" / "（B）" / "选 C"）
    if let Some(keys) = parse_strict_option_keys(trimmed, options) {
        if keys.len() == 1 {
            return Ok(keys.into_iter().next().unwrap());
        }
        // 多字母串先看是否恰好精确命中某选项文本，否则视为歧义而非盲选首字母
        let text_hits = find_option_keys_by_text(trimmed, options);
        if text_hits.len() == 1 {
            return Ok(text_hits.into_iter().next().unwrap());
        }
        return Err(format!("单选题答案包含多个选项或存在歧义：{}", trimmed));
    }
    // 2. 精确匹配选项文本（如选项 B 文本为 "Apple"，答案写 "Apple"）
    let text_hits = find_option_keys_by_text(trimmed, options);
    if text_hits.len() == 1 {
        return Ok(text_hits.into_iter().next().unwrap());
    }
    if text_hits.len() > 1 {
        return Err(format!("单选题答案文本匹配到多个选项，请改用选项字母：{}", trimmed));
    }
    // 3. 兼容 "B. Apple" / "B、Apple" 同时写明字母与对应文本
    let hw = to_halfwidth_common(trimmed);
    let (lead_key, rest_text) = split_option_prefix(&hw, "");
    if !lead_key.is_empty() && !rest_text.is_empty() {
        let rest_norm = normalize_blank_token(&rest_text);
        if let Some(opt) = options.iter().find(|o| {
            o.key.eq_ignore_ascii_case(&lead_key) && normalize_blank_token(&o.text) == rest_norm
        }) {
            return Ok(opt.key.trim().to_ascii_uppercase());
        }
    }
    Err(format!("单选题答案无法识别：{}", trimmed))
}

fn resolve_multiple_choice_answer(
    raw_items: &[String],
    options: &[QuestionOption],
) -> Result<Vec<String>, String> {
    let mut choices: Vec<String> = Vec::new();
    let push_key = |choices: &mut Vec<String>, key: String| {
        if !choices.contains(&key) {
            choices.push(key);
        }
    };
    for raw in raw_items {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(keys) = parse_strict_option_keys(trimmed, options) {
            for k in keys {
                push_key(&mut choices, k);
            }
            continue;
        }
        let text_hits = find_option_keys_by_text(trimmed, options);
        if text_hits.len() == 1 {
            push_key(&mut choices, text_hits.into_iter().next().unwrap());
            continue;
        }
        // 尝试按常见分隔符拆分为多个选项文本或字母项
        let parts: Vec<&str> = trimmed
            .split(['\n', ',', '，', '、', ';', '；', '|'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if parts.len() > 1 {
            for part in parts {
                let resolved = resolve_single_choice_answer(part, options)?;
                push_key(&mut choices, resolved);
            }
            continue;
        }
        // 单项兼容 "B. Apple"
        let resolved = resolve_single_choice_answer(trimmed, options)?;
        push_key(&mut choices, resolved);
    }
    choices.sort();
    choices.dedup();
    if choices.is_empty() {
        return Err("多选题答案为空或无法识别".to_string());
    }
    Ok(choices)
}

pub fn parse_bool_answer(raw: &str) -> Option<bool> {
    let hw = to_halfwidth_common(raw);
    let trimmed = hw
        .trim()
        .trim_matches(|c| matches!(c, '(' | ')' | '[' | ']' | '【' | '】' | '.' | '。'));
    let lower = trimmed.to_ascii_lowercase();
    match lower.as_str() {
        "true" | "t" | "1" | "yes" | "y" | "right" | "correct" | "对" | "正确" | "是" | "√"
        | "✓" | "✔" => Some(true),
        "false" | "f" | "0" | "no" | "n" | "wrong" | "incorrect" | "错" | "错误" | "否" | "×"
        | "✕" | "✖" | "x" => Some(false),
        _ => None,
    }
}

/// 解析 CSV 题库（支持引号包裹逗号/换行、支持中英文表头）。
fn parse_csv_payload(text: &str) -> ParsedImportBundle {
    let rows = parse_csv_rows(text);
    let mut warnings = Vec::new();
    let mut questions = Vec::new();

    if rows.len() < 2 {
        warnings.push("CSV 至少需要包含表头行与 1 行题目数据".to_string());
        return ParsedImportBundle {
            detected_format: ImportFormat::Csv,
            suggested_bank_name: None,
            total_parsed: 0,
            duplicate_in_payload: 0,
            truncated_tail_ignored: false,
            warnings,
            questions,
        };
    }

    let headers: Vec<String> = rows[0]
        .iter()
        .map(|h| h.trim().to_ascii_lowercase())
        .collect();

    let find_col = |names: &[&str]| -> Option<usize> {
        headers
            .iter()
            .position(|h| names.iter().any(|&n| h == n || h.contains(n)))
    };

    let col_type = find_col(&["type", "interaction_type", "question_type", "questiontype", "题型"]);
    let col_type_label = find_col(&["type_label", "typelabel", "label", "题型名"]);
    let col_chapter = find_col(&["chapter", "章", "章节"]);
    let col_section = find_col(&["section", "topic", "小节", "知识点"]);
    let col_stem = find_col(&["stem", "question", "title", "题干", "题目"]);
    let col_options = find_col(&["options", "choices", "选项"]);
    let col_a = find_col(&["option_a", "a", "选项a"]);
    let col_b = find_col(&["option_b", "b", "选项b"]);
    let col_c = find_col(&["option_c", "c", "选项c"]);
    let col_d = find_col(&["option_d", "d", "选项d"]);
    let col_answer = find_col(&["answer", "ans", "答案"]);
    let col_expl = find_col(&["explanation", "analysis", "解析"]);

    for (idx, row) in rows.iter().skip(1).enumerate() {
        let get = |col: Option<usize>| -> String {
            col.and_then(|c| row.get(c))
                .map(|s| s.trim().to_string())
                .unwrap_or_default()
        };
        let stem = get(col_stem);
        if stem.is_empty() {
            continue;
        }
        let mut options_vec: Vec<Value> = Vec::new();
        let raw_opts = get(col_options);
        if !raw_opts.is_empty() {
            for part in raw_opts.split('|') {
                if !part.trim().is_empty() {
                    options_vec.push(Value::String(part.trim().to_string()));
                }
            }
        } else {
            for (letter, col) in [("A", col_a), ("B", col_b), ("C", col_c), ("D", col_d)] {
                let text_opt = get(col);
                if !text_opt.is_empty() {
                    options_vec.push(json!({ "key": letter, "text": text_opt }));
                }
            }
        }

        let obj = json!({
            "t": get(col_type),
            "tl": get(col_type_label),
            "c": get(col_chapter),
            "s": get(col_section),
            "q": stem,
            "o": options_vec,
            "a": get(col_answer),
            "e": get(col_expl),
        });
        match parse_json_question_object(&obj) {
            Ok(q) => questions.push(q),
            Err(err) => warnings.push(format!("CSV 第 {} 行已跳过：{}", idx + 2, err)),
        }
    }

    ParsedImportBundle {
        detected_format: ImportFormat::Csv,
        suggested_bank_name: None,
        total_parsed: questions.len(),
        duplicate_in_payload: 0,
        truncated_tail_ignored: false,
        warnings,
        questions,
    }
}

fn parse_csv_rows(text: &str) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut current_row = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();

    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(ch);
            }
        } else {
            match ch {
                '"' => in_quotes = true,
                ',' => {
                    current_row.push(std::mem::take(&mut field));
                }
                '\n' => {
                    current_row.push(std::mem::take(&mut field));
                    if current_row.iter().any(|c| !c.trim().is_empty()) {
                        rows.push(std::mem::take(&mut current_row));
                    } else {
                        current_row.clear();
                    }
                }
                _ => field.push(ch),
            }
        }
    }
    if !field.is_empty() || !current_row.is_empty() {
        current_row.push(field);
        if current_row.iter().any(|c| !c.trim().is_empty()) {
            rows.push(current_row);
        }
    }
    rows
}

/// 规范中文题库文本直导解析器：
/// 通用适配各类高校 TXT/MD 题库（任意学科大题型标题、章/小节层级、双列同行选项、分页页脚噪声）。
fn parse_structured_text(text: &str) -> ParsedImportBundle {
    static PAGE_NOISE_RE: OnceLock<Regex> = OnceLock::new();
    static SECTION_TYPE_RE: OnceLock<Regex> = OnceLock::new();
    static CHAPTER_RE: OnceLock<Regex> = OnceLock::new();
    static QUESTION_START_RE: OnceLock<Regex> = OnceLock::new();
    static ANSWER_LINE_RE: OnceLock<Regex> = OnceLock::new();
    static EXPLANATION_LINE_RE: OnceLock<Regex> = OnceLock::new();
    static INLINE_OPT_RE: OnceLock<Regex> = OnceLock::new();
    static TRAILING_PAREN_ANS_RE: OnceLock<Regex> = OnceLock::new();

    let page_noise_re = PAGE_NOISE_RE.get_or_init(|| {
        Regex::new(r"^(?:第\s*\d+\s*页(?:\s*[/／]?\s*共\s*\d+\s*页)?|Page\s+\d+(?:\s+of\s+\d+)?|-\s*\d+\s*-|\d{1,4})$")
            .expect("valid page noise regex")
    });
    let section_type_re = SECTION_TYPE_RE.get_or_init(|| {
        Regex::new(r"^(?:[一二三四五六七八九十]+[\s、\.．]+|#{1,3}\s*|【)((?:单项选择|单选|多项选择|多选|不定项选择|判断|是非|填空|名词解释|术语解释|概念解释|分析简答|简答|问答|辨析|论述|材料分析|案例分析|综合分析|计算与综合应用|计算综合|计算|综合应用|应用|证明|翻译|英译汉|汉译英|中译英|英译中|作文|写作|编程|代码阅读|程序阅读|程序设计|改错)(?:题)?)】?.*$")
            .expect("valid section type regex")
    });
    let chapter_re = CHAPTER_RE.get_or_init(|| {
        Regex::new(r"^(?:#{1,4}\s*)?(第\s*[0-9一二三四五六七八九十百]+\s*章.*)$")
            .expect("valid chapter regex")
    });
    let question_start_re = QUESTION_START_RE.get_or_init(|| {
        Regex::new(r"^(?:第\s*\d+\s*题\s*[:：\.．、]?|(\d{1,4})\s*[\.．、\)）]\s*)(.+)$")
            .expect("valid question start regex")
    });
    let answer_line_re = ANSWER_LINE_RE.get_or_init(|| {
        Regex::new(r"^(?:【?(?:参考答案|标准答案|正确答案|答案|Answer|Ans)】?\s*[:：]?\s*)(.*)$")
            .expect("valid answer line regex")
    });
    let explanation_line_re = EXPLANATION_LINE_RE.get_or_init(|| {
        Regex::new(r"^(?:【?(?:答案解析|试题解析|题目解析|解析|分析|Explanation)】?\s*[:：]?\s*)(.*)$")
            .expect("valid explanation line regex")
    });
    let inline_opt_re = INLINE_OPT_RE.get_or_init(|| {
        Regex::new(r"(?:^|\s{1,})([A-H])\s*[\.．、\)）]\s*").expect("valid inline opt regex")
    });
    let trailing_paren_ans_re = TRAILING_PAREN_ANS_RE.get_or_init(|| {
        Regex::new(r"[（\(]\s*([A-Ha-h]{1,6}|正确|错误|对|错|√|×|T|F)\s*[）\)]\s*[。．\.]?$")
            .expect("valid trailing paren ans regex")
    });

    #[derive(Default)]
    struct AccQuestion {
        qtype: Option<QuestionType>,
        type_label: Option<String>,
        chapter: String,
        section: String,
        stem: String,
        options: Vec<QuestionOption>,
        answer_raw: String,
        explanation_raw: String,
        phase: AccPhase,
    }

    #[derive(Default, PartialEq, Eq)]
    enum AccPhase {
        #[default]
        Stem,
        Options,
        Answer,
        Explanation,
    }

    let mut current_type: Option<QuestionType> = None;
    let mut current_type_label: Option<String> = None;
    let mut current_chapter = String::new();
    let mut current_section = String::new();
    let mut suggested_bank_name: Option<String> = None;
    let mut acc: Option<AccQuestion> = None;
    let mut questions: Vec<DraftQuestion> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();

    let finalize_acc = |item: AccQuestion,
                        out: &mut Vec<DraftQuestion>,
                        warns: &mut Vec<String>| {
        let mut stem = item.stem.trim().to_string();
        if stem.is_empty() {
            return;
        }
        let mut ans_raw = item.answer_raw.trim().to_string();

        // 若没有单独答案行，检查题干尾部括号内是否自带答案（如 `（A）` / `（√）`）
        if ans_raw.is_empty() {
            if let Some(caps) = trailing_paren_ans_re.captures(&stem) {
                if let Some(m_ans) = caps.get(1) {
                    ans_raw = m_ans.as_str().trim().to_string();
                    let full_match = caps.get(0).unwrap();
                    let prefix = stem[..full_match.start()].trim_end();
                    stem = format!("{}（ ）", prefix);
                }
            }
        }

        let qtype = item.qtype.unwrap_or_else(|| {
            if !item.options.is_empty() {
                if parse_strict_option_keys(&ans_raw, &item.options).is_some_and(|keys| keys.len() > 1) {
                    QuestionType::MultipleChoice
                } else {
                    QuestionType::SingleChoice
                }
            } else if parse_bool_answer(&ans_raw).is_some() {
                QuestionType::TrueFalse
            } else {
                QuestionType::OpenEnded
            }
        });
        let type_label = resolve_type_label(qtype, item.type_label.as_deref());

        let answer = match build_answer_from_text(qtype, &ans_raw, &item.options) {
            Ok(a) => a,
            Err(err) => {
                warns.push(format!(
                    "已跳过无法提取答案的题目「{}」：{}",
                    truncate_preview(&stem, 24),
                    err
                ));
                return;
            }
        };

        let explanation = {
            let trimmed = item.explanation_raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        };

        let fingerprint = compute_question_fingerprint(qtype, &stem);
        out.push(DraftQuestion {
            question_type: qtype,
            type_label,
            chapter: item.chapter,
            section: item.section,
            stem,
            options: item.options,
            answer,
            explanation,
            fingerprint,
        });
    };

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || page_noise_re.is_match(line) {
            continue;
        }

        // 0. 首行大标题（尚未进入任何章节或题目）可作为推荐题库名
        if suggested_bank_name.is_none()
            && acc.is_none()
            && current_type.is_none()
            && current_chapter.is_empty()
            && !question_start_re.is_match(line)
            && !section_type_re.is_match(line)
            && !chapter_re.is_match(line)
            && line.chars().count() <= 36
            && (line.contains("题库") || line.contains("复习") || line.contains("试题") || line.contains("原理"))
        {
            suggested_bank_name = Some(line.trim_start_matches('#').trim().to_string());
            continue;
        }

        // 1. 大题型切换行（如 `一 单项选择题` / `二、名词解释` / `五 计算与综合应用题`）
        if let Some(caps) = section_type_re.captures(line) {
            if let Some(prev) = acc.take() {
                finalize_acc(prev, &mut questions, &mut warnings);
            }
            if let Some(kind_str) = caps.get(1) {
                if let Some((qt, label)) = parse_interaction_and_label_from_heading(kind_str.as_str()) {
                    current_type = Some(qt);
                    current_type_label = Some(label);
                }
            }
            continue;
        }

        // 2. 章标题行（如 `第 1 章 计算机系统概论`）
        if let Some(caps) = chapter_re.captures(line) {
            if let Some(prev) = acc.take() {
                finalize_acc(prev, &mut questions, &mut warnings);
            }
            current_chapter = caps
                .get(1)
                .map(|m| m.as_str().trim().to_string())
                .unwrap_or_else(|| line.to_string());
            current_section.clear();
            continue;
        }

        // 3. 答案行（允许同行为 `答案：D 解析：xxx`）
        if let Some(caps) = answer_line_re.captures(line) {
            if let Some(cur) = acc.as_mut() {
                let rest = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("");
                if let Some((ans_part, expl_part)) = split_inline_answer_and_explanation(rest) {
                    if !ans_part.is_empty() {
                        append_multiline(&mut cur.answer_raw, ans_part);
                    }
                    if !expl_part.is_empty() {
                        append_multiline(&mut cur.explanation_raw, expl_part);
                    }
                    cur.phase = AccPhase::Explanation;
                } else {
                    if !rest.is_empty() {
                        append_multiline(&mut cur.answer_raw, rest);
                    }
                    cur.phase = AccPhase::Answer;
                }
                continue;
            }
        }

        // 4. 解析行
        if let Some(caps) = explanation_line_re.captures(line) {
            if let Some(cur) = acc.as_mut() {
                let rest = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("");
                if !rest.is_empty() {
                    append_multiline(&mut cur.explanation_raw, rest);
                }
                cur.phase = AccPhase::Explanation;
                continue;
            }
        }

        // 5. 选项行（支持同行单列或多列 `A．... B．...`）
        if let Some(cur) = acc.as_mut() {
            if cur.phase == AccPhase::Stem || cur.phase == AccPhase::Options {
                let parsed_opts = extract_inline_options(line, inline_opt_re);
                if !parsed_opts.is_empty() {
                    cur.options.extend(parsed_opts);
                    cur.phase = AccPhase::Options;
                    continue;
                }
            }
        }

        // 6. 新题起始行（例如 `1. ...` / `12、...`）
        if let Some(caps) = question_start_re.captures(line) {
            let is_new_question = match &acc {
                None => true,
                Some(cur) => {
                    // 若当前题已进入答案/解析阶段，或者已有选项，数字开头一定是新题；
                    // 若在纯简答/计算题干内部且行首是 `1)` 等小问（且已有题干内容但还没到答案），避免误拆。
                    cur.phase == AccPhase::Answer
                        || cur.phase == AccPhase::Explanation
                        || cur.phase == AccPhase::Options
                        || !cur.answer_raw.is_empty()
                        || current_type
                            .map(|t| t.is_objective())
                            .unwrap_or(true)
                }
            };
            if is_new_question {
                if let Some(prev) = acc.take() {
                    finalize_acc(prev, &mut questions, &mut warnings);
                }
                let body = caps.get(2).map(|m| m.as_str().trim()).unwrap_or(line);
                // 兼容极简题干行末尾自带 `A. xxx B. xxx`
                let (stem_only, inline_opts) = split_stem_and_trailing_options(body, inline_opt_re);
                let phase = if inline_opts.is_empty() {
                    AccPhase::Stem
                } else {
                    AccPhase::Options
                };
                acc = Some(AccQuestion {
                    qtype: current_type,
                    type_label: current_type_label.clone(),
                    chapter: current_chapter.clone(),
                    section: current_section.clone(),
                    stem: stem_only,
                    options: inline_opts,
                    answer_raw: String::new(),
                    explanation_raw: String::new(),
                    phase,
                });
                continue;
            }
        }

        // 7. 知识点小节短标题检测（出现在上一题已经记录答案/解析之后，或当前尚未开始题目时）
        let can_be_section_heading = match &acc {
            None => true,
            Some(cur) => {
                (cur.phase == AccPhase::Answer || cur.phase == AccPhase::Explanation)
                    && looks_like_section_heading(line)
            }
        };
        if can_be_section_heading && looks_like_section_heading(line) {
            if let Some(prev) = acc.take() {
                finalize_acc(prev, &mut questions, &mut warnings);
            }
            current_section = line.trim_start_matches('#').trim().to_string();
            continue;
        }

        // 8. 续接当前题目的题干 / 选项 / 答案 / 解析
        if let Some(cur) = acc.as_mut() {
            match cur.phase {
                AccPhase::Stem => append_multiline(&mut cur.stem, line),
                AccPhase::Options => {
                    if let Some(last_opt) = cur.options.last_mut() {
                        last_opt.text.push(' ');
                        last_opt.text.push_str(line);
                    } else {
                        append_multiline(&mut cur.stem, line);
                    }
                }
                AccPhase::Answer => append_multiline(&mut cur.answer_raw, line),
                AccPhase::Explanation => append_multiline(&mut cur.explanation_raw, line),
            }
        }
    }

    if let Some(last) = acc.take() {
        finalize_acc(last, &mut questions, &mut warnings);
    }

    ParsedImportBundle {
        detected_format: ImportFormat::StructuredText,
        suggested_bank_name,
        total_parsed: questions.len(),
        duplicate_in_payload: 0,
        truncated_tail_ignored: false,
        warnings,
        questions,
    }
}

fn split_inline_answer_and_explanation(rest: &str) -> Option<(&str, &str)> {
    for marker in ["解析：", "解析:", "【解析】", "答案解析：", "答案解析:"] {
        if let Some(pos) = rest.find(marker) {
            let ans = rest[..pos].trim();
            let expl = rest[pos + marker.len()..].trim();
            return Some((ans, expl));
        }
    }
    None
}

fn extract_inline_options(line: &str, inline_opt_re: &Regex) -> Vec<QuestionOption> {
    let matches: Vec<_> = inline_opt_re.captures_iter(line).collect();
    if matches.is_empty() {
        return Vec::new();
    }
    // 首匹配必须在行首附近（避免把题干正文中间的 `A.` 误判为选项行）
    let first_start = matches[0].get(0).map(|m| m.start()).unwrap_or(99);
    if first_start > 1 {
        return Vec::new();
    }

    let mut out = Vec::new();
    for i in 0..matches.len() {
        let key = matches[i]
            .get(1)
            .map(|m| m.as_str().to_ascii_uppercase())
            .unwrap_or_default();
        let text_start = matches[i].get(0).map(|m| m.end()).unwrap_or(0);
        let text_end = if i + 1 < matches.len() {
            matches[i + 1].get(0).map(|m| m.start()).unwrap_or(line.len())
        } else {
            line.len()
        };
        let opt_text = line[text_start..text_end].trim().to_string();
        if !key.is_empty() && !opt_text.is_empty() {
            out.push(QuestionOption { key, text: opt_text });
        }
    }
    out
}

fn split_stem_and_trailing_options(
    body: &str,
    inline_opt_re: &Regex,
) -> (String, Vec<QuestionOption>) {
    let matches: Vec<_> = inline_opt_re.captures_iter(body).collect();
    if matches.len() >= 2 {
        let first_letter = matches[0].get(1).map(|m| m.as_str()).unwrap_or("");
        if first_letter == "A" {
            let cut = matches[0].get(0).map(|m| m.start()).unwrap_or(0);
            let stem = body[..cut].trim().to_string();
            let opts = extract_inline_options(body[cut..].trim(), inline_opt_re);
            if !stem.is_empty() && opts.len() >= 2 {
                return (stem, opts);
            }
        }
    }
    (body.to_string(), Vec::new())
}

fn looks_like_section_heading(line: &str) -> bool {
    let clean = line.trim().trim_start_matches('#').trim();
    let count = clean.chars().count();
    if !(2..=28).contains(&count) {
        return false;
    }
    if clean.ends_with('。')
        || clean.ends_with('？')
        || clean.ends_with('?')
        || clean.ends_with('：')
        || clean.ends_with(':')
        || clean.ends_with(';')
        || clean.ends_with('；')
        || clean.contains("答案")
        || clean.contains("解析")
        || clean.contains('=')
    {
        return false;
    }
    // 排除纯数字、选项样式、括号编号
    if clean.starts_with(|c: char| c.is_ascii_digit() || c == '(' || c == '（') {
        return false;
    }
    true
}

fn build_answer_from_text(
    qtype: QuestionType,
    ans_raw: &str,
    options: &[QuestionOption],
) -> Result<QuestionAnswer, String> {
    let trimmed = ans_raw.trim();
    if trimmed.is_empty() {
        return Err("未找到答案行".to_string());
    }
    match qtype {
        QuestionType::SingleChoice => resolve_single_choice_answer(trimmed, options)
            .map(|choice| QuestionAnswer::Single { choice }),
        QuestionType::MultipleChoice => {
            resolve_multiple_choice_answer(&[trimmed.to_string()], options)
                .map(|choices| QuestionAnswer::Multiple { choices })
        }
        QuestionType::TrueFalse => parse_bool_answer(trimmed)
            .map(|value| QuestionAnswer::TrueFalse { value })
            .ok_or_else(|| format!("判断题答案无效：{}", trimmed)),
        QuestionType::FillBlank => {
            let blanks = parse_fill_blank_answer_str(trimmed);
            if blanks.is_empty() {
                Err("填空题答案为空".to_string())
            } else {
                Ok(QuestionAnswer::FillBlank { blanks })
            }
        }
        QuestionType::OpenEnded => Ok(QuestionAnswer::Text {
            text: trimmed.to_string(),
        }),
    }
}

fn append_multiline(target: &mut String, line: &str) {
    if !target.is_empty() {
        target.push('\n');
    }
    target.push_str(line);
}

fn truncate_preview(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in s.chars().enumerate() {
        if idx >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

/// 导出题库为 `.jsonl`（每行一题，方便二次编辑与 AI 协作）或 `.json`（标准完整题库包）。
pub fn serialize_bank_export(
    bank: &QuestionBankSummary,
    questions: &[QuestionItem],
    format: ExportFormat,
    exported_at: &str,
) -> Result<String, String> {
    match format {
        ExportFormat::Jsonl => {
            let mut lines = Vec::with_capacity(questions.len());
            for q in questions {
                let mut obj = serde_json::Map::new();
                obj.insert("t".into(), Value::String(short_type_tag(q.question_type).into()));
                if !q.type_label.is_empty()
                    && q.type_label != q.question_type.default_label_cn()
                {
                    obj.insert("tl".into(), Value::String(q.type_label.clone()));
                }
                if !q.chapter.is_empty() {
                    obj.insert("c".into(), Value::String(q.chapter.clone()));
                }
                if !q.section.is_empty() {
                    obj.insert("s".into(), Value::String(q.section.clone()));
                }
                obj.insert("q".into(), Value::String(q.stem.clone()));
                if !q.options.is_empty() {
                    let opts: Vec<Value> = q
                        .options
                        .iter()
                        .map(|o| Value::String(o.text.clone()))
                        .collect();
                    obj.insert("o".into(), Value::Array(opts));
                }
                obj.insert("a".into(), compact_answer_value(&q.answer));
                if let Some(expl) = q.explanation.as_deref().filter(|s| !s.trim().is_empty()) {
                    obj.insert("e".into(), Value::String(expl.to_string()));
                }
                let line = serde_json::to_string(&Value::Object(obj))
                    .map_err(|e| format!("序列化题库 JSONL 失败：{}", e))?;
                lines.push(line);
            }
            Ok(format!("{}\n", lines.join("\n")))
        }
        ExportFormat::Json => {
            let payload = json!({
                "format": "superwzbc-question-bank-v3",
                "exportedAt": exported_at,
                "bank": {
                    "name": bank.name,
                    "description": bank.description,
                    "targetExamDate": bank.target_exam_date,
                },
                "questions": questions.iter().map(|q| json!({
                    "type": q.question_type.as_db_str(),
                    "typeLabel": q.type_label,
                    "chapter": q.chapter,
                    "section": q.section,
                    "stem": q.stem,
                    "options": q.options,
                    "answer": q.answer,
                    "explanation": q.explanation,
                })).collect::<Vec<_>>(),
            });
            serde_json::to_string_pretty(&payload)
                .map_err(|e| format!("序列化题库 JSON 失败：{}", e))
        }
        ExportFormat::MarkdownWrong => {
            let mut out = String::new();
            out.push_str(&format!("# {} · 错题本复盘卷\n\n", bank.name));
            out.push_str(&format!(
                "- 导出时间：{}\n- 错题总数：{} 题\n",
                exported_at,
                questions.len()
            ));
            if let Some(date) = bank.target_exam_date.as_deref().filter(|s| !s.is_empty()) {
                out.push_str(&format!("- 目标考试日：{}\n", date));
            }
            out.push_str("\n---\n\n");

            let mut last_chapter: Option<&str> = None;
            for (idx, q) in questions.iter().enumerate() {
                let chapter_title = if q.chapter.trim().is_empty() {
                    "未分章"
                } else {
                    q.chapter.as_str()
                };
                if last_chapter != Some(chapter_title) {
                    out.push_str(&format!("## {}\n\n", chapter_title));
                    last_chapter = Some(chapter_title);
                }
                let section_suffix = if q.section.trim().is_empty() {
                    String::new()
                } else {
                    format!(" · {}", q.section.trim())
                };
                out.push_str(&format!(
                    "### {}. [{}]{}（错 {} 次）\n\n",
                    idx + 1,
                    resolve_type_label(q.question_type, Some(&q.type_label)),
                    section_suffix,
                    q.state.wrong_count.max(1)
                ));
                out.push_str(&format!("{}\n\n", q.stem.trim()));
                if !q.options.is_empty() {
                    for opt in &q.options {
                        out.push_str(&format!("- **{}**. {}\n", opt.key, opt.text));
                    }
                    out.push('\n');
                }
                out.push_str(&format!(
                    "**参考答案**：{}\n\n",
                    format_answer_markdown(&q.answer)
                ));
                if let Some(expl) = q.explanation.as_deref().filter(|s| !s.trim().is_empty()) {
                    out.push_str(&format!("> **解析**：{}\n\n", expl.trim()));
                }
                if let Some(note) = q.user_note.as_deref().filter(|s| !s.trim().is_empty()) {
                    out.push_str(&format!("> **个人笔记**：{}\n\n", note.trim()));
                }
            }
            Ok(out)
        }
    }
}

fn format_answer_markdown(answer: &QuestionAnswer) -> String {
    match answer {
        QuestionAnswer::Single { choice } => choice.clone(),
        QuestionAnswer::Multiple { choices } => choices.join("、"),
        QuestionAnswer::TrueFalse { value } => {
            if *value { "正确" } else { "错误" }.to_string()
        }
        QuestionAnswer::FillBlank { blanks } => blanks
            .iter()
            .enumerate()
            .map(|(i, slot)| {
                let first = slot.first().cloned().unwrap_or_default();
                let alts: Vec<&str> = slot
                    .iter()
                    .skip(1)
                    .map(String::as_str)
                    .filter(|s| *s != first.as_str())
                    .collect();
                let text = if alts.is_empty() {
                    first
                } else {
                    format!("{}（或 {}）", first, alts.join(" / "))
                };
                if blanks.len() > 1 {
                    format!("({}) {}", i + 1, text)
                } else {
                    text
                }
            })
            .collect::<Vec<_>>()
            .join("；"),
        QuestionAnswer::Text { text } => text.clone(),
    }
}

fn short_type_tag(qt: QuestionType) -> &'static str {
    match qt {
        QuestionType::SingleChoice => "single",
        QuestionType::MultipleChoice => "multi",
        QuestionType::TrueFalse => "judge",
        QuestionType::FillBlank => "blank",
        QuestionType::OpenEnded => "open",
    }
}

fn compact_answer_value(answer: &QuestionAnswer) -> Value {
    match answer {
        QuestionAnswer::Single { choice } => Value::String(choice.clone()),
        QuestionAnswer::Multiple { choices } => Value::Array(
            choices
                .iter()
                .map(|c| Value::String(c.clone()))
                .collect(),
        ),
        QuestionAnswer::TrueFalse { value } => Value::Bool(*value),
        QuestionAnswer::FillBlank { blanks } => Value::Array(
            blanks
                .iter()
                .map(|slot| {
                    Value::Array(slot.iter().map(|s| Value::String(s.clone())).collect())
                })
                .collect(),
        ),
        QuestionAnswer::Text { text } => Value::String(text.clone()),
    }
}

/// 标准示例 JSONL（仅供导入界面查看格式或复制参考，绝不自动写入用户数据库）。
pub fn sample_import_jsonl() -> &'static str {
    r#"{"t":"single","c":"第1章 概论","s":"基础概念","q":"以下哪项可以直接由通用 CPU 硬件执行？","o":["高级语言源程序","汇编语言程序","机器语言指令","流程图"],"a":"C","e":"通用 CPU 只能直接识别并执行二进制机器语言指令。"}
{"t":"multi","tl":"不定项选择","c":"第2章 编码","s":"补码","q":"关于 8 位补码表示，下列说法正确的有？","o":["正数原反补三码相同","0 的补码表示唯一","补码可将减法转为加法","表示范围是 -127 到 +127"],"a":["A","B","C"],"e":"8 位补码表示范围为 -128 到 +127。"}
{"t":"judge","c":"第1章 概论","s":"性能指标","q":"CPU 主频越高，程序运行时间一定越短。","a":false,"e":"程序执行时间还取决于指令数与平均每条指令周期数 CPI。"}
{"t":"blank","c":"第3章 运算","s":"溢出判断","q":"采用双符号位补码运算时，符号位 01 表示___溢出，10 表示___溢出。","a":[["正"],["负"]],"e":"01 正溢出，10 负溢出。"}
{"t":"open","tl":"名词解释","c":"第4章 存储","s":"缓存机制","q":"简述什么是局部性原理（时间局部性与空间局部性）。","a":"时间局部性指刚被访问的数据近期很可能再次被访问；空间局部性指其邻近地址的数据近期很可能被访问。","e":"局部性原理是高速缓存 Cache 生效的理论基础。"}
{"t":"open","tl":"计算题","c":"第3章 运算","s":"补码运算","q":"已知 8 位补码 [A]补=01010101，[B]补=11001110，求 [A+B]补 并判断是否溢出。","a":"[A+B]补 = 00100011（真值 +35），无溢出。","e":"A = +85，B = -50，A+B = +35 未超出 [-128, +127]。"}"#
}

/// 内置 4 套 AI 提示词工坊模板：零 API Key 门槛，复制发给任意大模型/Agent 即可生成可直接导入的跨学科 JSONL 题库。
pub fn builtin_ai_prompt_templates() -> Vec<AiPromptTemplate> {
    let sample = sample_import_jsonl().to_string();
    vec![
        AiPromptTemplate {
            id: "raw-to-jsonl".into(),
            title: "杂乱资料 / PDF 转标准题库".into(),
            subtitle: "抗截断 JSONL，适配文理医工外语等任意学科资料一键入库".into(),
            scenario: "已有 PDF / TXT / PPT / 复习提纲，想整理成可直接导入的刷题库".into(),
            prompt: r#"请把我接下来发给你的学习资料 / 题库文档，严格整理为 **JSONL（每行一道题的 JSON 对象）** 格式，以便直接导入 SuperWZBC 刷题软件。

【必须严格遵守的输出规则】
1. 仅输出纯 JSONL 代码块，每行有且只有 1 个合法 JSON 对象，行尾不要加逗号，不要包成大数组 `[...]`，不要输出额外解释文字。
2. 键名统一使用极简约定：
   - `t`：底层答题交互类型，只能 5 选 1：
     - `"single"`（单选）
     - `"multi"`（多选 / 不定项）
     - `"judge"`（判断 / 是非）
     - `"blank"`（填空 / 数值短答）
     - `"open"`（主观开放作答：涵盖简答、名词解释、论述、辨析、计算、案例分析、翻译、证明、代码题等）
   - `tl`：原卷题型名（选填；仅当需要区分具体学科题型时填写，如 `"名词解释"`、`"计算题"`、`"论述题"`、`"案例分析"`、`"翻译题"`、`"不定项选择"`；常规单选/多选/判断/填空可省略）
   - `c`：章名称（无章节可留空字符串 `""`）
   - `s`：知识点小节（无小节可留空 `""`）
   - `q`：题干（去除原题号，保留必要符号）
   - `o`：选项文本数组（仅 `single`/`multi` 填写，不要带 `A.` 前缀；其他类型省略）
   - `a`：答案（`single` 用 `"A"`；`multi` 用 `["A","C"]`；`judge` 用 `true`/`false`；`blank` 用二维同义数组如 `[["正"],["负"]]`；`open` 用字符串）
   - `e`：解析（原资料有解析则保留，无解析请补充 1~2 句精炼要点）
3. 严禁篡改原题答案与数值；如果资料很长，单次最多输出 40 道题并在最后一行外提示「已输出至第 X 题，回复『继续』输出下一批」。

【跨学科单行示例】
{"t":"single","c":"第1章","s":"核心概念","q":"CPU 直接执行的语言是（ ）。","o":["高级语言","汇编语言","机器语言","自然语言"],"a":"C","e":"硬件仅直接译码机器指令。"}
{"t":"multi","tl":"不定项选择","c":"第2章","s":"特性","q":"以下哪些属于操作系统的基本特征？","o":["并发","共享","虚拟","异步"],"a":["A","B","C","D"],"e":"四大基本特征为并发、共享、虚拟、异步。"}
{"t":"judge","c":"第1章","s":"辨析","q":"主频越高程序运行一定越快。","a":false,"e":"还取决于指令数与 CPI。"}
{"t":"blank","c":"第3章","s":"记忆点","q":"双符号位 01 表示___溢出，10 表示___溢出。","a":[["正"],["负"]],"e":"01 正溢，10 负溢。"}
{"t":"open","tl":"名词解释","c":"第4章","s":"概念","q":"简述边际效用递减规律。","a":"在一定时间内，随着某商品消费量增加，每新增一单位商品带来的额外满足感呈递减趋势。","e":"微观经济学消费者行为核心规律。"}

下面是我提供的原始资料，请开始转换："#.into(),
            sample_output: sample.clone(),
        },
        AiPromptTemplate {
            id: "enrich-explanations".into(),
            title: "为无解析裸题补全解析与章节".into(),
            subtitle: "给只有题干和答案的题补齐精炼解析、章与知识点标签".into(),
            scenario: "已有纯题+答案，缺少解析或章节归类，想批量升级质量".into(),
            prompt: r#"下面是一批缺少解析或章节分类的题目，请帮我核对并补充：
1. 保留原题干、题型与正确答案（若发现原答案明显有误，在解析开头用【纠错提醒】注明）；
2. 为每题归类 `c`（章名称）和 `s`（核心知识点小节），如有细分学科题型保留到 `tl`（如 `"名词解释"`、`"计算题"`、`"论述题"`）；
3. 为每题补充 `e`（1~3 句直击考点的精炼解析，指出为什么选该项或易错点）；
4. 严格以 **JSONL（每行一个 JSON 对象）** 输出，键名使用 `t`（`single`/`multi`/`judge`/`blank`/`open`）、可选 `tl` 及 `c/s/q/o/a/e`，不要输出外层数组或多余寒暄。导入本软件时选择「覆盖更新解析与章节」即可无损更新原题库且不丢刷题进度！

待补全的题目如下："#.into(),
            sample_output: sample.clone(),
        },
        AiPromptTemplate {
            id: "notes-to-questions".into(),
            title: "根据教材 / 课堂笔记智能出题".into(),
            subtitle: "把复习提纲、重点笔记、PPT 讲义变成期末高频刷题库".into(),
            scenario: "老师只发了 PPT 或复习提纲没有现成题库，需要针对考点出题".into(),
            prompt: r#"请作为高校专业课出题老师，根据我提供的教材/笔记/PPT 讲义，提炼高频期末考点并生成高质量练习题，严格以 **JSONL（每行一个 JSON 对象）** 输出：

【出题要求】
1. 结合学科特点合理搭配单选（`single`）、多选（`multi`）、判断（`judge`）、填空（`blank`）与主观开放题（`open`，并按学科填写具体 `tl` 如 `"名词解释"`、`"简答题"`、`"论述题"`、`"计算题"`、`"案例分析"`、`"翻译题"`），总计 20~30 题；
2. 干扰项具备真实迷惑性（基于常见概念混淆），不要出现一眼假的凑数选项；
3. 每题必须标注 `c`（章）、`s`（知识点）和 `e`（详细解析），填空题支持同义词数组 `a: [["答案1","同义答案"]]`；
4. 严格每行 1 个合法 JSON 对象，不要加逗号，不要包成 JSON 数组，只输出代码块。

以下是我的课程重点与笔记："#.into(),
            sample_output: sample.clone(),
        },
        AiPromptTemplate {
            id: "image-ocr-to-jsonl".into(),
            title: "拍照 / 截图识题转 JSONL".into(),
            subtitle: "手机拍试卷或截学习通题页，发给支持识图的 AI 一键转库".into(),
            scenario: "纸质试卷、课后习题照片或网页截图，想快速录成电子题库".into(),
            prompt: r#"请识别我上传图片中的所有题目（含题干、选项、标注答案与解析），转换为可直接导入刷题软件的 **JSONL（每行一道题）** 格式：

1. 精准还原文字、下标/上标尽量用 Unicode 符号（如 `2⁸`、`log₂N`、`≤`、`≠`、`⊕`、`μs`）；
2. 若图片未给答案，请你认真求解并填入 `a` 字段，同时在 `e` 中给出简洁推导过程；
3. 若题中含有无法纯文本表达的配图/图表，在题干末尾注明 `【原题含配图，请对照讲义查看】`；
4. 严格每行输出 1 个 JSON 对象，键名使用 `t`（`single`/`multi`/`judge`/`blank`/`open`）、可选 `tl`（原卷细分题型名如 `"名词解释"`、`"计算题"`、`"论述题"`）及 `c`、`s`、`q`、`o`、`a`、`e`，不输出外层数组或额外说明。"#.into(),
            sample_output: sample,
        },
    ]
}
