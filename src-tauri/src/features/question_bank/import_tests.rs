use super::models::DuplicateStrategy;
use super::{models::ImportFormat, parser, repository::*};
use crate::features::exams::{models::ExamsListResponse, repository as exams};
use crate::shared::db::Database;

async fn sync(db: &Database, day: &str) {
    let data: ExamsListResponse = serde_json::from_value(serde_json::json!({
        "lastSyncedAt":"2026-01-01T00:00:00+08:00",
        "items":[{"id":"exam","courseName":"Math","examName":"Final",
            "startsAt":format!("{day}T08:00:00+08:00"),
            "endsAt":format!("{day}T09:00:00+08:00")}]
    }))
    .unwrap();
    exams::save_scope(db, "2098".into(), "3".into(), "1".into(), data)
        .await
        .unwrap();
}

#[tokio::test]
async fn import_link_follows_sync() {
    let db = Database::open_in_memory().unwrap();
    db.write_tx_sync(|tx| {
        tx.execute("INSERT OR REPLACE INTO accounts(provider_id,status,account_identifier,updated_at) VALUES ('portal','ok','fake','now')", []).unwrap();
        Ok(())
    }).unwrap();
    sync(&db, "2099-01-02").await;
    let (key, candidates) = import_exam_candidates(&db).await.unwrap();
    let reference = candidates[0].reference.clone();
    let questions = || {
        let sample = &parser::builtin_ai_prompt_templates()[0].sample_output;
        let parsed = parser::parse_import_payload(sample, ImportFormat::Auto);
        assert!(!parsed.questions.is_empty());
        parsed.questions
    };
    let import = |id, exam, account| {
        commit_import_questions(
            &db,
            id,
            Some("demo".into()),
            None,
            None,
            None,
            Some(exam),
            account,
            questions(),
            DuplicateStrategy::Skip,
            false,
            0,
        )
    };
    assert!(import(None, reference.clone(), Some("wrong".into()))
        .await
        .is_err());
    let mut other = reference.clone();
    other.term_code = "12".into();
    assert!(import(None, other, key.clone()).await.is_err());
    assert!(list_banks(&db).await.unwrap().is_empty());
    let bank = import(None, reference.clone(), key.clone()).await.unwrap();
    let date = || async {
        list_banks(&db).await.unwrap()[0]
            .target_exam_date
            .clone()
            .unwrap()
    };
    assert_eq!(date().await, "2099-01-02");
    import(Some(bank.bank_id), reference.clone(), None)
        .await
        .unwrap();
    sync(&db, "2099-01-05").await;
    assert_eq!(date().await, "2099-01-05");
    sync(&db, "2001-01-01").await;
    assert!(import_exam_candidates(&db).await.unwrap().1.is_empty());
    assert!(import(None, reference, key).await.is_err());
    assert_eq!(list_banks(&db).await.unwrap().len(), 1);
}
