use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=SCHOOL_PROFILE");

    let profile = env::var("SCHOOL_PROFILE")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "wzbc".to_string());

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let school_manifest_path = manifest_dir
        .join("..")
        .join("schools")
        .join(&profile)
        .join("school.manifest.json");

    if !school_manifest_path.exists() {
        panic!(
            "School profile '{}' not found at {}",
            profile,
            school_manifest_path.display()
        );
    }

    println!(
        "cargo:rerun-if-changed={}",
        school_manifest_path.display()
    );

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let target = out_dir.join("active_school_manifest.json");
    fs::copy(&school_manifest_path, &target)
        .expect("failed to copy active school.manifest.json to OUT_DIR");

    tauri_build::build()
}
