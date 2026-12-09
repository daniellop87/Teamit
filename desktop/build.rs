fn main() {
    // Las ventanas cargan páginas del servidor de Teamit (origen remoto para Tauri). A un origen remoto
    // solo se le dejan usar los comandos propios declarados aquí y permitidos en capabilities/default.json.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "set_presence",
            "hud_state",
            "hide_window",
            "fit",
            "clipboard_text",
            "open_teamit",
        ]),
    ))
    .expect("no se pudo preparar la app de Tauri");
}
