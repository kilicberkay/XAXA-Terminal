fn main() {
    println!("cargo::rustc-check-cfg=cfg(has_freerdp3)");

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    probe_freerdp3();

    tauri_build::build()
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn probe_freerdp3() {
    println!("cargo:rerun-if-changed=c/freerdp_bridge.c");
    println!("cargo:rerun-if-changed=c/freerdp_bridge.h");
    println!("cargo:rerun-if-env-changed=XAXA_DISABLE_FREERDP3");

    if std::env::var_os("XAXA_DISABLE_FREERDP3").is_some() {
        return;
    }

    let Ok(freerdp) = pkg_config::Config::new()
        .atleast_version("3.0")
        .cargo_metadata(false)
        .probe("freerdp3")
    else {
        return;
    };
    let Ok(client) = pkg_config::Config::new()
        .atleast_version("3.0")
        .cargo_metadata(false)
        .probe("freerdp-client3")
    else {
        return;
    };
    let Ok(winpr) = pkg_config::Config::new()
        .atleast_version("3.0")
        .cargo_metadata(false)
        .probe("winpr3")
    else {
        return;
    };

    let mut build = cc::Build::new();
    build
        .file("c/freerdp_bridge.c")
        .include("c")
        .std("c11")
        .define("_POSIX_C_SOURCE", "200809L")
        .flag_if_supported("-Wall")
        .flag_if_supported("-Wextra")
        .flag_if_supported("-Wno-deprecated-declarations")
        .warnings(true);

    for inc in freerdp
        .include_paths
        .iter()
        .chain(client.include_paths.iter())
        .chain(winpr.include_paths.iter())
    {
        build.include(inc);
    }

    // Optional direct libavcodec H.264 -> YUV420/YUV444 GPU shader fast-path.
    let avcodec = pkg_config::Config::new()
        .cargo_metadata(false)
        .probe("libavcodec")
        .ok();
    let avutil = pkg_config::Config::new()
        .cargo_metadata(false)
        .probe("libavutil")
        .ok();
    let has_avcodec = avcodec.is_some() && avutil.is_some();
    if let (Some(ac), Some(au)) = (&avcodec, &avutil) {
        build.define("XAXA_HAS_AVCODEC", "1");
        for inc in ac.include_paths.iter().chain(au.include_paths.iter()) {
            build.include(inc);
        }
    }

    build.compile("xaxa_freerdp_bridge");

    // Emit shared library link flags AFTER the static bridge archive so GNU ld resolves symbols.
    let _ = pkg_config::Config::new()
        .atleast_version("3.0")
        .probe("freerdp-client3");
    let _ = pkg_config::Config::new()
        .atleast_version("3.0")
        .probe("freerdp3");
    let _ = pkg_config::Config::new()
        .atleast_version("3.0")
        .probe("winpr3");
    if has_avcodec {
        let _ = pkg_config::Config::new().probe("libavcodec");
        let _ = pkg_config::Config::new().probe("libavutil");
    }

    println!("cargo:rustc-cfg=has_freerdp3");
}
