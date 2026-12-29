fn main() {
    println!("cargo:rerun-if-changed=permissions");
    println!("cargo:rerun-if-changed=capabilities");
    let attributes =
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new());
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
