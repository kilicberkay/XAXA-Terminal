fn main() {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    build_freerdp_bridge();

    tauri_build::build()
}

/// Builds the FreeRDP 3 bridge into OUT_DIR when FreeRDP 3 development files are installed, so
/// debug builds (`tauri dev`, tests) use it. It is optional: the app loads it at runtime and falls back
/// to IronRDP without it. Release packages build it separately with c/build-bridge.sh.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn build_freerdp_bridge() {
    use std::path::PathBuf;
    use std::process::Command;

    println!("cargo:rerun-if-changed=c/freerdp_bridge.c");
    println!("cargo:rerun-if-changed=c/freerdp_bridge.h");
    println!("cargo:rerun-if-changed=c/build-bridge.sh");
    println!("cargo:rerun-if-env-changed=XAXA_DISABLE_FREERDP3");
    // Cross builds (e.g. x86_64 macOS on an arm64 runner) would get a bridge for the wrong CPU.
    if std::env::var_os("XAXA_DISABLE_FREERDP3").is_some()
        || std::env::var("TARGET").ok() != std::env::var("HOST").ok()
    {
        return;
    }
    let has_freerdp = Command::new("pkg-config")
        .args([
            "--atleast-version=3.0",
            "freerdp3",
            "freerdp-client3",
            "winpr3",
        ])
        .status()
        .is_ok_and(|s| s.success());
    if !has_freerdp {
        return;
    }
    let name = if cfg!(target_os = "macos") {
        "libxaxa_freerdp.dylib"
    } else {
        "libxaxa_freerdp.so"
    };
    let out = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR")).join(name);
    let status = Command::new("sh")
        .arg("c/build-bridge.sh")
        .arg(&out)
        .status();
    if status.is_ok_and(|s| s.success()) {
        // Debug builds also look here (see rdp_freerdp::bridge_candidates).
        println!("cargo:rustc-env=XAXA_DEV_FREERDP_BRIDGE={}", out.display());
    } else {
        println!("cargo:warning=FreeRDP 3 bridge could not be built; RDP will use IronRDP");
    }
}
