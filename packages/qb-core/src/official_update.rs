//! 官方题库更新只匹配本机已有的官方题。预览和提交都使用同一份匹配规则。
use crate::model::{DraftQuestion, QuestionType};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledQuestion {
    pub id: String,
    pub order_in_bank: i64,
    pub protected: bool,
    pub question: DraftQuestion,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePreview {
    pub added: usize,
    pub modified: usize,
    pub moved: usize,
    pub unchanged: usize,
    pub obsolete: usize,
    pub protected: usize,
    pub missing_source_ids: usize,
    pub adopted_source_ids: usize,
    pub checkpoint: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateRow {
    pub existing_id: Option<String>,
    pub fingerprint: String,
    pub content_changed: bool,
    pub needs_write: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePlan {
    pub rows: Vec<UpdateRow>,
    pub removable_ids: Vec<String>,
    pub preview: UpdatePreview,
}

// 老版本可能使用 single_choice / single 等别名，使用已解析的题型并忽略重复序号。
fn identity(fp: &str) -> Option<&str> {
    let body = fp.strip_prefix("official:")?;
    let body = if let Some(repeated) = body.strip_prefix("repeat:") {
        repeated.split_once(':')?.1
    } else {
        body
    };
    Some(body.split_once(':')?.1)
}

fn source_id(q: &DraftQuestion) -> Option<&str> {
    identity(&q.fingerprint)?
        .strip_prefix("id:")
        .filter(|id| !id.is_empty())
}

fn stem_key(q: &DraftQuestion) -> (QuestionType, String) {
    (
        q.question_type,
        q.stem
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect::<String>()
            .to_lowercase(),
    )
}

fn same_content(a: &DraftQuestion, b: &DraftQuestion) -> bool {
    a.question_type == b.question_type
        && a.stem == b.stem
        && a.options == b.options
        && a.answer == b.answer
        && a.explanation == b.explanation
        && a.chapter == b.chapter
        && a.section == b.section
        && a.type_label == b.type_label
}

fn same_variant(a: &DraftQuestion, b: &DraftQuestion) -> bool {
    a.options == b.options
        && a.answer == b.answer
        && a.chapter == b.chapter
        && a.section == b.section
        && !matches!((source_id(a), source_id(b)), (Some(x), Some(y)) if x != y)
}

pub fn plan_update(
    bank_id: &str,
    mut installed: Vec<InstalledQuestion>,
    incoming: &[DraftQuestion],
) -> Result<UpdatePlan, String> {
    installed.sort_by(|a, b| a.id.cmp(&b.id));
    let bytes = serde_json::to_vec(&(bank_id, &installed, incoming)).map_err(|e| e.to_string())?;
    let mut preview = UpdatePreview {
        checkpoint: Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect(),
        ..Default::default()
    };
    let mut by_source = HashMap::<_, Vec<usize>>::new();
    let mut by_stem = HashMap::<_, Vec<usize>>::new();
    let mut fingerprints = HashSet::new();
    for (i, old) in installed.iter().enumerate() {
        let q = &old.question;
        if !q.fingerprint.starts_with("official:") {
            return Err("目标题目来源不符".into());
        }
        fingerprints.insert(q.fingerprint.clone());
        if let Some(id) = source_id(q) {
            by_source.entry((q.question_type, id)).or_default().push(i);
        }
        by_stem.entry(stem_key(q)).or_default().push(i);
    }
    let mut used = HashSet::new();
    let mut matched = vec![None; incoming.len()];
    let mut incoming_stems = HashMap::<_, Vec<usize>>::new();
    let mut incoming_sources = HashMap::new();
    let mut incoming_keys = HashSet::new();
    for (pos, q) in incoming.iter().enumerate() {
        if identity(&q.fingerprint).is_none() || !incoming_keys.insert(&q.fingerprint) {
            return Err("官方题目标识不完整或重复，已保留本机题库".into());
        }
        incoming_stems.entry(stem_key(q)).or_default().push(pos);
        if let Some(id) = source_id(q) {
            *incoming_sources
                .entry((q.question_type, id))
                .or_insert(0usize) += 1;
        } else {
            preview.missing_source_ids += 1;
        }
    }

    // 先占用唯一稳定编号。新题不能抢走同题干、但已由稳定编号指向的旧题。
    for (pos, q) in incoming.iter().enumerate() {
        let Some(id) = source_id(q) else {
            continue;
        };
        let key = (q.question_type, id);
        if let Some([i]) = by_source.get(&key).map(Vec::as_slice) {
            if incoming_sources[&key] == 1 {
                matched[pos] = Some(*i);
                used.insert(*i);
            }
        }
    }
    for (pos, q) in incoming.iter().enumerate() {
        if matched[pos].is_some() {
            continue;
        }
        let key = stem_key(q);
        let Some(group) = by_stem.get(&key) else {
            continue;
        };
        let new_group = &incoming_stems[&key];
        let candidate = if group.len() == 1 && new_group.len() == 1 {
            let old = &installed[group[0]].question;
            Some(group[0])
                .filter(|_| !matches!((source_id(old), source_id(q)), (Some(a), Some(b)) if a != b))
        } else {
            // 新旧两边都须唯一。旧题拆成两道同内容的新编号时，不把进度分给排第一的题。
            let same: Vec<_> = group
                .iter()
                .copied()
                .filter(|&i| same_variant(&installed[i].question, q))
                .collect();
            if same.len() == 1
                && new_group.iter().all(|&other| {
                    other == pos || !same_variant(&installed[same[0]].question, &incoming[other])
                })
            {
                Some(same[0])
            } else {
                same.into_iter().find(|&i| {
                    let old = &installed[i].question;
                    old.fingerprint == q.fingerprint && same_content(old, q)
                })
            }
        };
        if let Some(i) = candidate.filter(|i| !used.contains(i)) {
            used.insert(i);
            matched[pos] = Some(i);
        }
    }

    let mut rows = Vec::with_capacity(incoming.len());
    for (pos, q) in incoming.iter().enumerate() {
        let mut fingerprint = q.fingerprint.clone();
        if let Some(i) = matched[pos] {
            let old = &installed[i];
            let previous = &old.question;
            // 缺号的后续版本不能抹去已绑定的编号。重复题改序时沿用原指纹，避免唯一索引碰撞。
            if (source_id(previous).is_some() && source_id(q).is_none())
                || (fingerprint != previous.fingerprint && fingerprints.contains(&fingerprint))
            {
                fingerprint = previous.fingerprint.clone();
            }
            if source_id(previous).is_none()
                && source_id(q).is_some()
                && fingerprint == q.fingerprint
            {
                preview.adopted_source_ids += 1;
            }
            let changed = !same_content(previous, q);
            let moved = old.order_in_bank != (pos + 1) as i64;
            if changed {
                preview.modified += 1;
            } else if moved {
                preview.moved += 1;
            } else {
                preview.unchanged += 1;
            }
            let needs_write = changed || moved || fingerprint != previous.fingerprint;
            fingerprints.insert(fingerprint.clone());
            rows.push(UpdateRow {
                existing_id: Some(old.id.clone()),
                fingerprint,
                content_changed: changed,
                needs_write,
            });
        } else {
            if fingerprints.contains(&fingerprint) {
                let tail = fingerprint
                    .strip_prefix("official:")
                    .ok_or("缺少官方题目标识")?;
                let tail = tail
                    .strip_prefix("repeat:")
                    .and_then(|r| r.split_once(':'))
                    .map_or(tail, |(_, t)| t);
                let mut occurrence = 2;
                while fingerprints.contains(&format!("official:repeat:{occurrence}:{tail}")) {
                    occurrence += 1;
                }
                fingerprint = format!("official:repeat:{occurrence}:{tail}");
            }
            fingerprints.insert(fingerprint.clone());
            preview.added += 1;
            rows.push(UpdateRow {
                existing_id: None,
                fingerprint,
                content_changed: false,
                needs_write: true,
            });
        }
    }
    let mut removable_ids = Vec::new();
    for (i, old) in installed.iter().enumerate() {
        if used.contains(&i) {
            continue;
        }
        preview.obsolete += 1;
        if old.protected {
            preview.protected += 1;
        } else {
            removable_ids.push(old.id.clone());
        }
    }
    Ok(UpdatePlan {
        rows,
        removable_ids,
        preview,
    })
}
