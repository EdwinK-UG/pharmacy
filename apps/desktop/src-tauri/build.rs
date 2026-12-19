fn main() {
    // The trusted licence public keys and the client's licence id are baked in by the installer
    // job (see .github/workflows/desktop-windows.yml); rebuild when they change.
    println!("cargo:rerun-if-env-changed=DAWA_LICENCE_PUBKEYS");
    println!("cargo:rerun-if-env-changed=DAWA_LICENCE_ID");
    let voice = tauri_build::InlinedPlugin::new().commands(&[
        "voice_model_status",
        "voice_model_progress",
        "voice_model_challenge",
        "voice_model_revoke",
        "voice_model_install",
        "voice_model_remove",
        "voice_transcribe",
        "voice_cancel",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().plugin("voice", voice))
        .expect("failed to build Tauri application");
}
