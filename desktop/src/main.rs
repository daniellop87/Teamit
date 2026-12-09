// Teamit de escritorio: una capa muy ligera sobre el servidor local de Teamit.
// - Presencia: un punto en la bandeja de Windows cuyo color y pulso dicen qué hace el equipo.
// - Barra flotante (Ctrl+Espacio): habla con el IT Manager encima de lo que tengas abierto.
// - Panel de misiones (clic en el punto o Ctrl+Mayús+Espacio): qué te espera y qué está en marcha.
// Las pantallas las sirve el propio servidor (public/desktop/*.html), así usan tu sesión y no duplican lógica.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

const HUD_W: f64 = 760.0;
const PANEL_W: f64 = 440.0;

#[derive(Default)]
struct Presence {
    server: String,       // idle | working | attention | login | offline
    hud: Option<String>,  // listening | thinking (mientras la barra está abierta)
    detail: String,
}

struct Shared {
    base: String,

    presence: Mutex<Presence>,
    panel_hidden_at: Mutex<Option<Instant>>,
}

fn base_url() -> String {
    std::env::var("TEAMIT_URL").unwrap_or_else(|_| "http://127.0.0.1:3000".into()).trim_end_matches('/').to_string()
}

/* ---------- Windows: hablar con Teamit.exe y no duplicarse ---------- */

#[cfg(windows)]
mod win {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::{CreateMutexW, OpenEventW, SetEvent};

    fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() }

    /// Avisa a Teamit.exe por uno de sus eventos con nombre (TeamitAppOpen, TeamitAppMenu...).
    pub fn signal(name: &str) -> bool {
        let n = wide(name);
        unsafe {
            let h = OpenEventW(0x0002, 0, n.as_ptr()); // EVENT_MODIFY_STATE
            if h.is_null() { return false; }
            let ok = SetEvent(h) != 0;
            CloseHandle(h);
            ok
        }
    }

    /// true si ya hay otra copia en marcha. El mutex queda abierto mientras vive el proceso.
    pub fn already_running() -> bool {
        let n = wide("TeamitEscritorioMutex");
        unsafe {
            let h = CreateMutexW(std::ptr::null(), 0, n.as_ptr());
            !h.is_null() && GetLastError() == ERROR_ALREADY_EXISTS
        }
    }
}

#[cfg(not(windows))]
mod win {
    pub fn signal(_: &str) -> bool { false }
    pub fn already_running() -> bool { false }
}

/* ---------- Icono de presencia ---------- */

fn color_of(state: &str) -> ((u8, u8, u8), bool, bool) {
    // (color, pulsa, hueco)
    match state {
        "listening" => ((59, 130, 246), true, false),
        "thinking" => ((245, 158, 11), true, false),
        "working" => ((232, 105, 42), true, false),
        "attention" => ((194, 65, 12), false, false),
        "login" | "offline" => ((150, 146, 140), false, true),
        _ => ((163, 158, 149), false, false),
    }
}

fn dot_icon(state: &str, phase: f32) -> Image<'static> {
    let s = 32u32;
    let ((r, g, b), pulse, hollow) = color_of(state);
    let mut px = vec![0u8; (s * s * 4) as usize];
    let c = s as f32 / 2.0;
    for y in 0..s {
        for x in 0..s {
            let d = ((x as f32 + 0.5 - c).powi(2) + (y as f32 + 0.5 - c).powi(2)).sqrt();
            // borde oscuro suave para que se vea en barras claras y oscuras
            let edge = (8.6 - d).clamp(0.0, 1.0) * 0.45;
            let core = if hollow { (1.6 - (d - 6.0).abs()).clamp(0.0, 1.0) } else { (7.4 - d).clamp(0.0, 1.0) };
            let halo = if pulse {
                let rad = 7.5 + phase * 7.5;
                (1.4 - (d - rad).abs()).clamp(0.0, 1.0) * (1.0 - phase) * 0.8
            } else { 0.0 };
            let (mut cr, mut cg, mut cb, mut a) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
            // capa 1: halo de color
            if halo > 0.0 { cr = r as f32; cg = g as f32; cb = b as f32; a = halo; }
            // capa 2: borde oscuro
            if edge > 0.0 && !hollow { let k = edge * (1.0 - a); cr = (cr * a + 20.0 * k) / (a + k).max(1e-3); cg = (cg * a + 19.0 * k) / (a + k).max(1e-3); cb = (cb * a + 18.0 * k) / (a + k).max(1e-3); a += k; }
            // capa 3: punto
            if core > 0.0 { cr = cr * (1.0 - core) + r as f32 * core; cg = cg * (1.0 - core) + g as f32 * core; cb = cb * (1.0 - core) + b as f32 * core; a = a.max(core); }
            let i = ((y * s + x) * 4) as usize;
            px[i] = cr as u8; px[i + 1] = cg as u8; px[i + 2] = cb as u8; px[i + 3] = (a.min(1.0) * 255.0) as u8;
        }
    }
    Image::new_owned(px, s, s)
}

fn effective(p: &Presence) -> String {
    p.hud.clone().unwrap_or_else(|| if p.server.is_empty() { "offline".into() } else { p.server.clone() })
}

fn label_of(state: &str) -> &'static str {
    match state {
        "listening" => "Escuchando",
        "thinking" => "Pensando",
        "working" => "Trabajando",
        "attention" => "Te espera algo",
        "login" => "Entra en Teamit",
        "offline" => "Sin conexión con Teamit",
        _ => "En reposo",
    }
}

fn pulse_loop(app: AppHandle) {
    std::thread::spawn(move || {
        let mut frame: u32 = 0;
        let mut last = String::new();
        let mut last_tip = String::new();
        loop {
            std::thread::sleep(Duration::from_millis(140));
            let (state, detail) = {
                let shared = app.state::<Shared>();
                let p = shared.presence.lock().unwrap();
                (effective(&p), p.detail.clone())
            };
            let (_, pulse, _) = color_of(&state);
            let Some(tray) = app.tray_by_id("presence") else { continue };
            if pulse {
                frame = (frame + 1) % 12;
                let _ = tray.set_icon(Some(dot_icon(&state, frame as f32 / 12.0)));
            } else if state != last {
                let _ = tray.set_icon(Some(dot_icon(&state, 0.0)));
            }
            let tip = if detail.is_empty() { format!("Teamit · {}", label_of(&state)) } else { format!("Teamit · {} · {}", label_of(&state), detail) };
            if tip != last_tip { let _ = tray.set_tooltip(Some(&tip)); last_tip = tip; }
            last = state;
        }
    });
}

/* ---------- Ventanas ---------- */

fn page(app: &AppHandle, name: &str) -> WebviewUrl {
    let base = &app.state::<Shared>().base;
    WebviewUrl::External(format!("{base}/desktop/{name}.html").parse().expect("URL de Teamit no válida"))
}

fn glass(win: &WebviewWindow) {
    #[cfg(target_os = "windows")]
    if window_vibrancy::apply_acrylic(win, Some((18, 17, 16, 150))).is_err() {
        let _ = win.eval("document.documentElement.classList.add('solid')");
    }
}

fn create_windows(app: &AppHandle) -> tauri::Result<()> {
    let hud = WebviewWindowBuilder::new(app, "hud", page(app, "hud"))
        .title("Teamit")
        .inner_size(HUD_W, 120.0)
        .decorations(false)
        .transparent(true)
        .shadow(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .visible(false)
        .build()?;
    glass(&hud);

    let panel = WebviewWindowBuilder::new(app, "panel", page(app, "panel"))
        .title("Teamit · Misiones")
        .inner_size(PANEL_W, 700.0)
        .decorations(false)
        .transparent(true)
        .shadow(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .visible(false)
        .build()?;
    glass(&panel);

    // Ventana invisible que mira el estado del equipo y mueve el punto de la bandeja.
    WebviewWindowBuilder::new(app, "presence", page(app, "presence"))
        .title("Teamit · presencia")
        .inner_size(1.0, 1.0)
        .decorations(false)
        .skip_taskbar(true)
        .visible(false)
        .build()?;
    Ok(())
}

fn monitor_rect(win: &WebviewWindow) -> Option<(i32, i32, u32, u32, f64)> {
    let m = win.current_monitor().ok().flatten().or_else(|| win.primary_monitor().ok().flatten())?;
    Some((m.position().x, m.position().y, m.size().width, m.size().height, m.scale_factor()))
}

fn show_hud(app: &AppHandle) {
    let Some(w) = app.get_webview_window("hud") else { return };
    if let Some((mx, my, mw, mh, sc)) = monitor_rect(&w) {
        let x = mx + ((mw as f64 - HUD_W * sc) / 2.0) as i32;
        let y = my + (mh as f64 * 0.16) as i32;
        let _ = w.set_position(PhysicalPosition::new(x, y));
    }
    let _ = w.show();
    let _ = w.set_focus();
    let _ = w.eval("window.hudOpen && window.hudOpen()");
    set_hud(app, Some("listening"));
}

fn toggle_hud(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("hud") {
        if w.is_visible().unwrap_or(false) { hide(app, "hud") } else { hide(app, "panel"); show_hud(app) }
    }
}

fn toggle_panel(app: &AppHandle) {
    let Some(w) = app.get_webview_window("panel") else { return };
    if w.is_visible().unwrap_or(false) { return hide(app, "panel"); }
    // El clic en la bandeja primero quita el foco al panel (y lo oculta): no lo vuelvas a abrir en ese mismo clic.
    if app.state::<Shared>().panel_hidden_at.lock().unwrap().is_some_and(|t| t.elapsed() < Duration::from_millis(350)) { return; }
    hide(app, "hud");
    if let Some((mx, my, mw, mh, sc)) = monitor_rect(&w) {
        // Pegado al borde derecho, sin tapar la barra de tareas (48 px).
        let h = mh as f64 / sc - 48.0;
        let _ = w.set_size(LogicalSize::new(PANEL_W, h));
        let _ = w.set_position(PhysicalPosition::new(mx + mw as i32 - (PANEL_W * sc) as i32, my));
    }
    let _ = w.show();
    let _ = w.set_focus();
    let _ = w.eval("window.panelOpen && window.panelOpen()");
}

fn hide(app: &AppHandle, label: &str) {
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.hide();
    }
    if label == "hud" { set_hud(app, None) }
    if label == "panel" { *app.state::<Shared>().panel_hidden_at.lock().unwrap() = Some(Instant::now()); }
}

fn set_hud(app: &AppHandle, s: Option<&str>) {
    let shared = app.state::<Shared>();
    let mut p = shared.presence.lock().unwrap();
    // «Pensando» se mantiene aunque cierres la barra: la respuesta sigue llegando.
    if s.is_none() && p.hud.as_deref() == Some("thinking") { return; }
    p.hud = s.map(String::from);
}

fn open_app(app: &AppHandle, path: &str) {
    let url = format!("{}/{}", app.state::<Shared>().base, path.trim_start_matches('/'));
    if let Some(w) = app.get_webview_window("app") {
        let _ = w.eval(&format!("location.href = {:?}", url));
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        return;
    }
    if let Ok(u) = url.parse() {
        let _ = WebviewWindowBuilder::new(app, "app", WebviewUrl::External(u))
            .title("Teamit")
            .inner_size(1360.0, 860.0)
            .center()
            .build();
    }
}

/* ---------- Comandos que llaman las páginas ---------- */

#[tauri::command]
fn set_presence(app: AppHandle, level: String, detail: Option<String>) {
    let shared = app.state::<Shared>();
    let mut p = shared.presence.lock().unwrap();
    p.server = level;
    p.detail = detail.unwrap_or_default();
}

#[tauri::command]
fn hud_state(app: AppHandle, level: Option<String>) {
    let shared = app.state::<Shared>();
    let mut p = shared.presence.lock().unwrap();
    p.hud = level;
}

#[tauri::command]
fn hide_window(app: AppHandle, label: String) {
    hide(&app, &label);
}

#[tauri::command]
fn fit(app: AppHandle, label: String, height: f64) {
    if let Some(w) = app.get_webview_window(&label) {
        let width = if label == "hud" { HUD_W } else { PANEL_W };
        let _ = w.set_size(LogicalSize::new(width, height.clamp(60.0, 900.0)));
    }
}

#[tauri::command]
fn clipboard_text() -> String {
    arboard::Clipboard::new().and_then(|mut c| c.get_text()).map(|t| t.chars().take(4000).collect()).unwrap_or_default()
}

#[tauri::command]
fn open_teamit(app: AppHandle, path: Option<String>) {
    hide(&app, "hud");
    hide(&app, "panel");
    open_app(&app, path.as_deref().unwrap_or("/"));
}

/* ---------- Arranque ---------- */

fn main() {
    if win::already_running() { return; }
    let supervised = std::env::args().any(|a| a == "--supervised");
    let app = tauri::Builder::default()
        .manage(Shared { base: base_url(), presence: Mutex::new(Presence::default()), panel_hidden_at: Mutex::new(None) })
        .invoke_handler(tauri::generate_handler![set_presence, hud_state, hide_window, fit, clipboard_text, open_teamit])
        .on_window_event(|win, ev| {
            // La barra y el panel se van solos en cuanto pasas a otra cosa.
            if let WindowEvent::Focused(false) = ev {
                let l = win.label();
                if l == "hud" || l == "panel" { hide(win.app_handle(), l) }
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();

            let hud_key = Shortcut::new(Some(Modifiers::CONTROL), Code::Space);
            let panel_key = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space);
            handle.plugin(
                tauri_plugin_global_shortcut::Builder::new()
                    .with_handler(move |app, sc, ev| {
                        if ev.state() != ShortcutState::Pressed { return; }
                        if sc == &hud_key { toggle_hud(app) } else if sc == &panel_key { toggle_panel(app) }
                    })
                    .build(),
            )?;
            if let Err(e) = handle.global_shortcut().register(hud_key) { eprintln!("No se pudo usar Ctrl+Espacio: {e}"); }
            if let Err(e) = handle.global_shortcut().register(panel_key) { eprintln!("No se pudo usar Ctrl+Mayús+Espacio: {e}"); }

            let m_hud = MenuItem::with_id(app, "hud", "Barra flotante\tCtrl+Espacio", true, None::<&str>)?;
            let m_panel = MenuItem::with_id(app, "panel", "Misiones\tCtrl+Mayús+Espacio", true, None::<&str>)?;
            let m_app = MenuItem::with_id(app, "app", "Abrir Teamit", true, None::<&str>)?;
            // Con Teamit.exe detrás, sus opciones (arranque, actualizaciones, registro, salir) se abren desde aquí.
            let m_quit = if supervised {
                MenuItem::with_id(app, "options", "Más opciones de Teamit…", true, None::<&str>)?
            } else {
                MenuItem::with_id(app, "quit", "Salir", true, None::<&str>)?
            };
            let sep = PredefinedMenuItem::separator(app)?;
            let menu = Menu::with_items(app, &[&m_hud, &m_panel, &m_app, &sep, &m_quit])?;

            TrayIconBuilder::with_id("presence")
                .icon(dot_icon("offline", 0.0))
                .tooltip("Teamit")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, ev| match ev.id().as_ref() {
                    "hud" => show_hud(app),
                    "panel" => toggle_panel(app),
                    "app" => open_app(app, "/"),
                    "quit" => app.exit(0),
                    "options" => { win::signal("TeamitAppMenu"); }
                    _ => {}
                })
                .on_tray_icon_event(|tray, ev| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                        toggle_panel(tray.app_handle());
                    }
                })
                .build(app)?;

            create_windows(&handle)?;
            pulse_loop(handle);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("no se pudo arrancar Teamit de escritorio");

    app.run(|_, ev| {
        // Cerrar la ventana de la app no apaga la presencia: solo «Salir» lo hace.
        if let RunEvent::ExitRequested { api, code, .. } = ev {
            if code.is_none() { api.prevent_exit(); }
        }
    });
}
