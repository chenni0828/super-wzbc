use crate::features::updater::models::{AndroidUpdateManifest, IosUpdateManifest};
use semver::Version;
use url::Url;

/// 规范化并解析语义化版本号（自动去除首尾空白与可选 `v`/`V` 前缀）。
pub fn normalize_and_parse_semver(raw: &str) -> Result<Version, String> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);

    if stripped.is_empty() {
        return Err("版本号不能为空".to_string());
    }

    Version::parse(stripped).map_err(|e| format!("版本号 \"{}\" 不符合 SemVer 规范：{}", raw, e))
}

/// 判断候选版本是否严格高于当前版本。
pub fn is_newer_version(current: &str, candidate: &str) -> Result<bool, String> {
    let cur = normalize_and_parse_semver(current)?;
    let next = normalize_and_parse_semver(candidate)?;
    Ok(next > cur)
}

/// 校验字符串是否为合法的 64 位 SHA-256 十六进制摘要。
pub fn is_valid_sha256_hex(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit())
}

/// 校验实际计算出的 SHA-256 摘要是否与更新清单一致（忽略大小写）。
/// 摘要缺失或非法时一律拒绝放行，严禁在未验签/未核对摘要时宣称校验通过。
pub fn verify_sha256_matches(expected: Option<&str>, actual_hex: &str) -> Result<(), String> {
    if !is_valid_sha256_hex(actual_hex) {
        return Err("计算得到的本地 APK SHA-256 格式异常".to_string());
    }
    let Some(exp) = expected.map(str::trim).filter(|s| !s.is_empty()) else {
        return Err("更新清单缺少预期的 SHA-256 摘要，无法验证 APK 完整性，已中止安装".to_string());
    };
    if !is_valid_sha256_hex(exp) {
        return Err("更新清单中的 SHA-256 摘要格式非法".to_string());
    }
    if !exp.eq_ignore_ascii_case(actual_hex.trim()) {
        return Err("APK 完整性校验失败（SHA-256 不匹配），已中止安装".to_string());
    }
    Ok(())
}

/// 生成安全的本地 APK 文件名（固定 `.apk` 后缀，杜绝路径穿越与浏览器改写后缀）。
pub fn sanitize_apk_filename(version: &str) -> String {
    let cleaned: String = version
        .trim()
        .trim_start_matches(['v', 'V'])
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        .collect();
    let trimmed = cleaned.trim_matches('.');
    if trimmed.is_empty() {
        "SuperWZBC-update.apk".to_string()
    } else {
        format!("SuperWZBC-{}.apk", trimmed)
    }
}

/// 校验更新下载链接必须为 HTTPS 且主机名位于受信任域名白名单内。
pub fn validate_download_url(url_str: &str, allowed_hosts: &[&str]) -> Result<Url, String> {
    let trimmed = url_str.trim();
    let parsed = Url::parse(trimmed).map_err(|e| format!("下载链接格式无效：{}", e))?;

    if !parsed.scheme().eq_ignore_ascii_case("https") {
        return Err("更新下载链接必须使用 HTTPS 协议".to_string());
    }

    let host = parsed
        .host_str()
        .map(|h| h.to_ascii_lowercase())
        .ok_or_else(|| "更新下载链接缺少有效主机名".to_string())?;

    let host_allowed = allowed_hosts.iter().any(|allowed| {
        let normalized = allowed.trim().to_ascii_lowercase();
        if let Some(suffix) = normalized.strip_prefix('.') {
            host == suffix || host.ends_with(&format!(".{}", suffix))
        } else {
            host == normalized
        }
    });

    if !host_allowed {
        return Err(format!("更新下载链接主机 \"{}\" 不在受信任白名单内", host));
    }

    Ok(parsed)
}

/// 解析并校验 Android 更新清单 JSON（`android-latest.json`）。
pub fn parse_android_manifest(
    body: &str,
    allowed_hosts: &[&str],
) -> Result<AndroidUpdateManifest, String> {
    let mut manifest: AndroidUpdateManifest =
        serde_json::from_str(body).map_err(|e| format!("解析 Android 更新清单失败：{}", e))?;

    // 校验版本号并保留规范化后的版本号字符串（去除 v 前缀）
    let parsed_ver = normalize_and_parse_semver(&manifest.version)?;
    manifest.version = parsed_ver.to_string();

    // 校验下载链接安全性
    let validated_url = validate_download_url(&manifest.url, allowed_hosts)?;
    manifest.url = validated_url.to_string();

    // 强制校验 SHA-256 摘要存在且合法（64 位十六进制），缺失则禁止进入自动安装流程
    manifest.sha256 = match manifest.sha256.take() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err("Android 更新清单缺少有效的 SHA-256 完整性摘要，已中止更新".to_string());
            } else if is_valid_sha256_hex(trimmed) {
                Some(trimmed.to_ascii_lowercase())
            } else {
                return Err("Android 更新清单中的 sha256 格式非法（需为 64 位十六进制）".to_string());
            }
        }
        None => {
            return Err("Android 更新清单缺少有效的 SHA-256 完整性摘要，已中止更新".to_string());
        }
    };

    manifest.notes = manifest
        .notes
        .take()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    manifest.pub_date = manifest
        .pub_date
        .take()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    manifest.abi = manifest
        .abi
        .take()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    Ok(manifest)
}

/// 解析并校验 iOS 更新清单 JSON（`ios-latest.json`）。
pub fn parse_ios_manifest(
    body: &str,
    allowed_hosts: &[&str],
) -> Result<IosUpdateManifest, String> {
    let mut manifest: IosUpdateManifest =
        serde_json::from_str(body).map_err(|e| format!("解析 iOS 更新清单失败：{}", e))?;

    let parsed_ver = normalize_and_parse_semver(&manifest.version)?;
    manifest.version = parsed_ver.to_string();

    let validated_url = validate_download_url(&manifest.url, allowed_hosts)?;
    manifest.url = validated_url.to_string();

    manifest.sha256 = match manifest.sha256.take() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err("iOS 更新清单缺少有效的 SHA-256 完整性摘要，已中止更新".to_string());
            } else if is_valid_sha256_hex(trimmed) {
                Some(trimmed.to_ascii_lowercase())
            } else {
                return Err("iOS 更新清单中的 sha256 格式非法（需为 64 位十六进制）".to_string());
            }
        }
        None => {
            return Err("iOS 更新清单缺少有效的 SHA-256 完整性摘要，已中止更新".to_string());
        }
    };

    manifest.notes = manifest
        .notes
        .take()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    manifest.pub_date = manifest
        .pub_date
        .take()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    manifest.abi = manifest
        .abi
        .take()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    Ok(manifest)
}

/// 判断单个配置值是否仍为占位符或空值。
pub fn is_placeholder_value(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    let upper = trimmed.to_ascii_uppercase();
    upper.contains("YOUR_ORG_SLUG")
        || upper.contains("YOUR_APP_SLUG")
        || upper.contains("REPLACE_WITH_")
        || upper.contains("PLACEHOLDER")
        || (trimmed.starts_with('<') && trimmed.ends_with('>'))
}

/// 判断托管配置（组织 Slug、应用 Slug 及可选桌面签名公钥）是否尚未完成真实配置。
pub fn is_placeholder_config(org_slug: &str, app_slug: &str, pubkey: Option<&str>) -> bool {
    if is_placeholder_value(org_slug) || is_placeholder_value(app_slug) {
        return true;
    }
    if let Some(pk) = pubkey {
        if is_placeholder_value(pk) {
            return true;
        }
    }
    false
}

/// 拼装 CrabNebula Cloud 最新版本通用资产的 CDN 直链（支持可选发布通道）。
pub fn build_android_manifest_url(
    base_url: &str,
    org_slug: &str,
    app_slug: &str,
    filename: &str,
    channel: Option<&str>,
) -> String {
    let base = base_url.trim().trim_end_matches('/');
    let raw = format!(
        "{}/download/{}/{}/latest/{}",
        base,
        org_slug.trim(),
        app_slug.trim(),
        filename.trim().trim_start_matches('/')
    );

    if let Some(ch) = channel.map(str::trim).filter(|c| !c.is_empty()) {
        if let Ok(mut parsed) = Url::parse(&raw) {
            parsed.query_pairs_mut().append_pair("channel", ch);
            return parsed.to_string();
        }
        return format!("{}?channel={}", raw, ch);
    }

    raw
}

/// 拼装 CrabNebula Cloud 桌面端动态更新端点模板（用于校验或动态通道扩展）。
pub fn build_desktop_update_endpoint(
    base_url: &str,
    org_slug: &str,
    app_slug: &str,
    channel: Option<&str>,
) -> String {
    let base = base_url.trim().trim_end_matches('/');
    let endpoint = format!(
        "{}/update/{}/{}/{{{{target}}}}-{{{{arch}}}}/{{{{current_version}}}}",
        base,
        org_slug.trim(),
        app_slug.trim()
    );

    match channel.map(str::trim).filter(|c| !c.is_empty()) {
        Some(ch) => format!("{}?channel={}", endpoint, ch),
        None => endpoint,
    }
}
