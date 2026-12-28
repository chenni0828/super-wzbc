use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// 字节级加密抽象：Windows 端默认走 DPAPI，Android 端注入 AndroidKeyStore，iOS 端注入 Keychain + CryptoKit（AES-256-GCM）。
/// 不引入任何 Tauri 框架类型，保持 shared/vault 纯 Rust 可测与解耦。
pub trait ByteSealer: Send + Sync {
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String>;
    fn unseal(&self, sealed: &[u8]) -> Result<Vec<u8>, String>;
}

struct PlatformDefaultSealer;

impl ByteSealer for PlatformDefaultSealer {
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        protect_bytes(plain)
    }

    fn unseal(&self, sealed: &[u8]) -> Result<Vec<u8>, String> {
        unprotect_bytes(sealed)
    }
}

/// 持久化的单条 Cookie 项（仅存于加密保险库中，严禁写入日志或前端存储）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CookieJarPayload {
    cookies: Vec<StoredCookie>,
    saved_at: String,
}

/// 负责把敏感 Cookie Jar 加密存储在 `<app_data_dir>/vault/<scope>.bin`。
#[derive(Clone)]
pub struct CookieVault {
    vault_dir: PathBuf,
    sealer: Arc<dyn ByteSealer>,
}

impl std::fmt::Debug for CookieVault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CookieVault")
            .field("vault_dir", &self.vault_dir)
            .finish()
    }
}

impl CookieVault {
    pub fn new(base_dir: &Path) -> Self {
        Self::with_sealer(base_dir, Arc::new(PlatformDefaultSealer))
    }

    pub fn with_sealer(base_dir: &Path, sealer: Arc<dyn ByteSealer>) -> Self {
        Self {
            vault_dir: base_dir.join("vault"),
            sealer,
        }
    }

    fn scope_path(&self, scope: &str) -> PathBuf {
        let safe: String = scope
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        self.vault_dir.join(format!("{}.bin", safe))
    }

    pub fn has_cookies(&self, scope: &str) -> bool {
        self.load_cookies(scope)
            .map(|list| !list.is_empty())
            .unwrap_or(false)
    }

    pub fn save_cookies(&self, scope: &str, cookies: &[StoredCookie]) -> Result<(), String> {
        fs::create_dir_all(&self.vault_dir)
            .map_err(|e| format!("创建安全会话目录失败：{}", e))?;
        let payload = CookieJarPayload {
            cookies: cookies.to_vec(),
            saved_at: crate::shared::time::now_iso_shanghai(),
        };
        let plain =
            serde_json::to_vec(&payload).map_err(|e| format!("序列化会话数据失败：{}", e))?;
        let sealed = self.sealer.seal(&plain)?;

        let target = self.scope_path(scope);
        let tmp = target.with_extension("bin.tmp");
        fs::write(&tmp, sealed).map_err(|e| format!("写入加密会话临时文件失败：{}", e))?;
        fs::rename(&tmp, &target).map_err(|e| format!("替换加密会话文件失败：{}", e))?;
        Ok(())
    }

    pub fn load_cookies(&self, scope: &str) -> Result<Vec<StoredCookie>, String> {
        let path = self.scope_path(scope);
        if !path.exists() {
            return Ok(Vec::new());
        }
        let sealed = fs::read(&path).map_err(|e| format!("读取加密会话失败：{}", e))?;
        if sealed.is_empty() {
            return Ok(Vec::new());
        }
        let plain = self.sealer.unseal(&sealed)?;
        let payload: CookieJarPayload = serde_json::from_slice(&plain)
            .map_err(|e| format!("解析加密会话结构失败：{}", e))?;
        Ok(payload.cookies)
    }

    pub fn clear_cookies(&self, scope: &str) -> Result<(), String> {
        let path = self.scope_path(scope);
        if path.exists() {
            fs::remove_file(&path).map_err(|e| format!("清理会话文件失败：{}", e))?;
        }
        Ok(())
    }

    /// 统计当前存在的加密会话文件数（用于诊断摘要，不含凭据）。
    pub fn count_vault_files(&self) -> usize {
        let Ok(entries) = fs::read_dir(&self.vault_dir) else {
            return 0;
        };
        entries
            .flatten()
            .filter(|entry| entry.path().is_file())
            .count()
    }

    /// 清空加密保险库目录下全部会话密文与临时文件，返回已删除文件数。
    pub fn clear_all(&self) -> Result<usize, String> {
        if !self.vault_dir.exists() {
            return Ok(0);
        }
        let entries = fs::read_dir(&self.vault_dir)
            .map_err(|e| format!("读取安全会话目录失败：{}", e))?;
        let mut removed = 0usize;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                fs::remove_file(&path)
                    .map_err(|e| format!("删除加密会话文件 {} 失败：{}", path.display(), e))?;
                removed += 1;
            }
        }
        Ok(removed)
    }
}

pub fn find_cookie_value<'a>(cookies: &'a [StoredCookie], name: &str) -> Option<&'a str> {
    cookies
        .iter()
        .find(|c| c.name.eq_ignore_ascii_case(name))
        .map(|c| c.value.as_str())
}

#[cfg(windows)]
fn protect_bytes(plain: &[u8]) -> Result<Vec<u8>, String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(plain.len()).map_err(|_| "会话数据过大".to_string())?,
        pbData: plain.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };

    let ok = unsafe {
        CryptProtectData(
            &input,
            null(),
            null(),
            null_mut(),
            null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return Err("Windows DPAPI 加密会话数据失败".to_string());
    }

    let result =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        LocalFree(output.pbData as _);
    }
    Ok(result)
}

#[cfg(windows)]
fn unprotect_bytes(sealed: &[u8]) -> Result<Vec<u8>, String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(sealed.len()).map_err(|_| "密文长度非法".to_string())?,
        pbData: sealed.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };

    let ok = unsafe {
        CryptUnprotectData(
            &input,
            null_mut(),
            null(),
            null_mut(),
            null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return Err("Windows DPAPI 解密会话数据失败（可能已损坏或切换了系统用户）".to_string());
    }

    let result =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        LocalFree(output.pbData as _);
    }
    Ok(result)
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn protect_bytes(_plain: &[u8]) -> Result<Vec<u8>, String> {
    Err("移动端加密器未初始化，禁止以明文保存会话 Cookie".to_string())
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn unprotect_bytes(_sealed: &[u8]) -> Result<Vec<u8>, String> {
    Err("移动端解密器未初始化，无法读取加密会话".to_string())
}

#[cfg(not(any(windows, target_os = "android", target_os = "ios")))]
fn protect_bytes(plain: &[u8]) -> Result<Vec<u8>, String> {
    Ok(plain.to_vec())
}

#[cfg(not(any(windows, target_os = "android", target_os = "ios")))]
fn unprotect_bytes(sealed: &[u8]) -> Result<Vec<u8>, String> {
    Ok(sealed.to_vec())
}
