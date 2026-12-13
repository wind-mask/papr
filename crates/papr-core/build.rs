use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");

    println!("cargo:rustc-check-cfg=cfg(has_builtin_embeddings)");
    // Match the prebuilt targets in Cargo.toml. Enabling a Cargo feature
    // alone does not mean this target has the runtime.
    let target = std::env::var("TARGET").unwrap();
    if !cfg!(feature = "builtin-embeddings")
        || !matches!(
            target.as_str(),
            "x86_64-unknown-linux-gnu"
                | "aarch64-apple-darwin"
                | "x86_64-pc-windows-msvc"
                | "aarch64-pc-windows-msvc"
        )
    {
        return;
    }
    println!("cargo:rustc-cfg=has_builtin_embeddings");

    // ONNX Runtime's CoreML shim (host_utils.mm.o / model.mm.o inside
    // `ort_sys`) calls `__isPlatformVersionAtLeast`, which only compiler-rt
    // provides, and the final macOS link does not add clang's runtime archive
    // (`-nodefaultlibs` on the app link drops it). Without it every macOS
    // binary that links the built-in engine fails with "Undefined symbols".
    // Link directives emitted here reach the final binary of every dependent,
    // so the desktop app and the CLI are both covered from one place.
    if target != "aarch64-apple-darwin" {
        return;
    }
    if let Ok(out) = Command::new("xcrun")
        .args(["clang", "-print-runtime-dir"])
        .output()
    {
        let dir = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if out.status.success() && !dir.is_empty() {
            println!("cargo:rustc-link-search=native={dir}");
            println!("cargo:rustc-link-lib=static=clang_rt.osx");
        }
    }
}
