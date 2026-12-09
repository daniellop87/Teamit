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
            "show_surface",
            "open_teamit",
        ]),
    ))
    .expect("no se pudo preparar la app de Tauri");
}
