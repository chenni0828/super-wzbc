use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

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
#[derive(Debug, Clone)]
pub struct CookieVault {
    vault_dir: PathBuf,
}

impl CookieVault {
    pub fn new(base_dir: &Path) -> Self {
        Self {
            vault_dir: base_dir.join("vault"),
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
        #[cfg(target_os = "android")]
        {
            let _ = (scope, cookies);
            return Err(
                "Android 端禁止在本地持久化第三方会话 Cookie，请通过自建 HTTPS 后端代理访问"
                    .to_string(),
            );
        }

        #[cfg(not(target_os = "android"))]
        {
            fs::create_dir_all(&self.vault_dir)
                .map_err(|e| format!("创建安全会话目录失败：{}", e))?;
            let payload = CookieJarPayload {
                cookies: cookies.to_vec(),
                saved_at: crate::shared::time::now_iso_shanghai(),
            };
            let plain = serde_json::to_vec(&payload)
                .map_err(|e| format!("序列化会话数据失败：{}", e))?;
            let sealed = protect_bytes(&plain)?;

            let target = self.scope_path(scope);
            let tmp = target.with_extension("bin.tmp");
            fs::write(&tmp, sealed).map_err(|e| format!("写入加密会话临时文件失败：{}", e))?;
            fs::rename(&tmp, &target).map_err(|e| format!("替换加密会话文件失败：{}", e))?;
            Ok(())
        }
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
        let plain = unprotect_bytes(&sealed)?;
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

#[cfg(not(windows))]
fn protect_bytes(plain: &[u8]) -> Result<Vec<u8>, String> {
    Ok(plain.to_vec())
}

#[cfg(not(windows))]
fn unprotect_bytes(sealed: &[u8]) -> Result<Vec<u8>, String> {
    Ok(sealed.to_vec())
}
