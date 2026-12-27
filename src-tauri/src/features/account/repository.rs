use crate::features::account::models::{
    AccountConnectionStatus, AccountState, SubServiceSession,
};
use crate::shared::db::Database;
use crate::shared::time::now_iso_shanghai;
use rusqlite::{params, Connection, Transaction};
use serde::{Deserialize, Serialize};

/// 账号元数据聚合视图。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAccountMeta {
    pub portal: AccountState,
    pub chaoxing: AccountState,
    #[serde(default)]
    pub clear_portal_webview_next: bool,
    #[serde(default)]
    pub clear_chaoxing_webview_next: bool,
}

pub fn status_to_str(status: &AccountConnectionStatus) -> &'static str {
    match status {
        AccountConnectionStatus::Unauthenticated => "unauthenticated",
        AccountConnectionStatus::Authenticated => "authenticated",
        AccountConnectionStatus::Expired => "expired",
        AccountConnectionStatus::Checking => "checking",
        AccountConnectionStatus::Error => "error",
    }
}

pub fn status_from_str(raw: &str) -> AccountConnectionStatus {
    match raw {
        "authenticated" => AccountConnectionStatus::Authenticated,
        "expired" => AccountConnectionStatus::Expired,
        "checking" => AccountConnectionStatus::Checking,
        "error" => AccountConnectionStatus::Error,
        _ => AccountConnectionStatus::Unauthenticated,
    }
}

fn load_provider_row(
    conn: &Connection,
    provider_id: &str,
) -> Result<Option<(AccountState, bool)>, String> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT provider_id, status, account_identifier, display_name, class_name,
                    major_name, last_verified_at, status_detail, clear_webview_next
             FROM accounts
             WHERE provider_id = ?1",
        )
        .map_err(|e| format!("准备查询账号元数据语句失败：{}", e))?;

    let mut rows = stmt
        .query([provider_id])
        .map_err(|e| format!("查询账号元数据失败：{}", e))?;

    let Some(row) = rows
        .next()
        .map_err(|e| format!("读取账号元数据行失败：{}", e))?
    else {
        return Ok(None);
    };

    let status_raw: String = row
        .get(1)
        .map_err(|e| format!("读取账号状态字段失败：{}", e))?;
    let clear_next: i64 = row
        .get(8)
        .map_err(|e| format!("读取 WebView 清理标记失败：{}", e))?;

    let sub_sessions = load_sub_sessions(conn, provider_id)?;
    let state = AccountState {
        provider_id: row
            .get(0)
            .map_err(|e| format!("读取 provider_id 失败：{}", e))?,
        status: status_from_str(&status_raw),
        account_identifier: row
            .get(2)
            .map_err(|e| format!("读取 account_identifier 失败：{}", e))?,
        display_name: row
            .get(3)
            .map_err(|e| format!("读取 display_name 失败：{}", e))?,
        class_name: row
            .get(4)
            .map_err(|e| format!("读取 class_name 失败：{}", e))?,
        major_name: row
            .get(5)
            .map_err(|e| format!("读取 major_name 失败：{}", e))?,
        last_verified_at: row
            .get(6)
            .map_err(|e| format!("读取 last_verified_at 失败：{}", e))?,
        status_detail: row
            .get(7)
            .map_err(|e| format!("读取 status_detail 失败：{}", e))?,
        sub_sessions,
        recommended_sync_steps: None,
    };

    Ok(Some((state, clear_next != 0)))
}

fn load_sub_sessions(
    conn: &Connection,
    provider_id: &str,
) -> Result<Vec<SubServiceSession>, String> {
    let mut stmt = conn
        .prepare_cached(
            "SELECT service_id, label, host, status, detail
             FROM account_sub_sessions
             WHERE provider_id = ?1
             ORDER BY sort_order ASC, service_id ASC",
        )
        .map_err(|e| format!("准备查询子服务会话语句失败：{}", e))?;

    let iter = stmt
        .query_map([provider_id], |row| {
            let status_raw: String = row.get(3)?;
            Ok(SubServiceSession {
                service_id: row.get(0)?,
                label: row.get(1)?,
                host: row.get(2)?,
                status: status_from_str(&status_raw),
                detail: row.get(4)?,
            })
        })
        .map_err(|e| format!("查询子服务会话失败：{}", e))?;

    let mut result = Vec::new();
    for item in iter {
        result.push(item.map_err(|e| format!("解析子服务会话行失败：{}", e))?);
    }
    Ok(result)
}

fn save_provider_on_tx(
    tx: &Transaction<'_>,
    account: &AccountState,
    clear_webview_next: bool,
    updated_at: &str,
) -> Result<(), String> {
    tx.execute(
        "INSERT INTO accounts (
             provider_id, status, account_identifier, display_name, class_name,
             major_name, last_verified_at, status_detail, clear_webview_next, updated_at
         )
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(provider_id) DO UPDATE SET
             status = excluded.status,
             account_identifier = excluded.account_identifier,
             display_name = excluded.display_name,
             class_name = excluded.class_name,
             major_name = excluded.major_name,
             last_verified_at = excluded.last_verified_at,
             status_detail = excluded.status_detail,
             clear_webview_next = excluded.clear_webview_next,
             updated_at = excluded.updated_at",
        params![
            account.provider_id,
            status_to_str(&account.status),
            account.account_identifier,
            account.display_name,
            account.class_name,
            account.major_name,
            account.last_verified_at,
            account.status_detail,
            if clear_webview_next { 1i64 } else { 0i64 },
            updated_at,
        ],
    )
    .map_err(|e| format!("保存账号状态（{}）失败：{}", account.provider_id, e))?;

    tx.execute(
        "DELETE FROM account_sub_sessions WHERE provider_id = ?1",
        [account.provider_id.as_str()],
    )
    .map_err(|e| format!("清理旧子服务会话失败：{}", e))?;

    if !account.sub_sessions.is_empty() {
        let mut stmt = tx
            .prepare_cached(
                "INSERT OR REPLACE INTO account_sub_sessions (
                     provider_id, service_id, label, host, status, detail, sort_order
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )
            .map_err(|e| format!("准备写入子服务会话语句失败：{}", e))?;

        for (idx, sub) in account.sub_sessions.iter().enumerate() {
            stmt.execute(params![
                account.provider_id,
                sub.service_id,
                sub.label,
                sub.host,
                status_to_str(&sub.status),
                sub.detail,
                idx as i64,
            ])
            .map_err(|e| format!("写入子服务会话（{}）失败：{}", sub.service_id, e))?;
        }
    }

    Ok(())
}

/// 从 SQLite 加载完整账号元数据（若尚未落库返回 `Ok(None)`）。
pub fn load_meta_on_conn(
    conn: &Connection,
    default_portal: impl FnOnce() -> AccountState,
    default_chaoxing: impl FnOnce() -> AccountState,
) -> Result<Option<StoredAccountMeta>, String> {
    let portal = load_provider_row(conn, "portal")?;
    let chaoxing = load_provider_row(conn, "chaoxing")?;
    if portal.is_none() && chaoxing.is_none() {
        return Ok(None);
    }

    let (portal_state, clear_portal) = portal.unwrap_or_else(|| (default_portal(), false));
    let (chaoxing_state, clear_chaoxing) = chaoxing.unwrap_or_else(|| (default_chaoxing(), false));

    Ok(Some(StoredAccountMeta {
        portal: portal_state,
        chaoxing: chaoxing_state,
        clear_portal_webview_next: clear_portal,
        clear_chaoxing_webview_next: clear_chaoxing,
    }))
}

/// 在给定写事务内原子落盘账号与子服务元数据。
pub fn save_meta_on_tx(tx: &Transaction<'_>, meta: &StoredAccountMeta) -> Result<(), String> {
    let now = now_iso_shanghai();
    save_provider_on_tx(tx, &meta.portal, meta.clear_portal_webview_next, &now)?;
    save_provider_on_tx(tx, &meta.chaoxing, meta.clear_chaoxing_webview_next, &now)?;
    Ok(())
}

pub async fn load_meta(
    db: &Database,
    default_portal: fn() -> AccountState,
    default_chaoxing: fn() -> AccountState,
) -> Result<Option<StoredAccountMeta>, String> {
    db.read(move |conn| load_meta_on_conn(conn, default_portal, default_chaoxing))
        .await
}

pub async fn save_meta(db: &Database, meta: StoredAccountMeta) -> Result<(), String> {
    db.write_tx(move |tx| save_meta_on_tx(tx, &meta)).await
}
