fn main() {
    // Las pantallas solo pueden usar los comandos propios declarados aquí y permitidos en capabilities/default.json.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "api",
            "hud_state",
            "hide_window",
            "fit",
            "hud_context",
            "strip_info",
            "strip_want",
            "show_surface",
            "open_teamit",
            "hand_data",
            "hand_done",
            "hand_reveal",
            "hand_focus",
            "refresh_inbox",
            "voice_listen",
            "voice_status",
            "voice_busy",
            "win_ctl",
            "open_url",
            "save_backup",
            "time_tracking",
        ]),
    ))
    .expect("no se pudo preparar la app de Tauri");
}
