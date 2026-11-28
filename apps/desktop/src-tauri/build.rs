fn main() {
    // The trusted licence public keys and the client's licence id are baked in by the installer
    // job (see .github/workflows/desktop-windows.yml); rebuild when they change.
    println!("cargo:rerun-if-env-changed=DAWA_LICENCE_PUBKEYS");
    println!("cargo:rerun-if-env-changed=DAWA_LICENCE_ID");
    tauri_build::build()
}
