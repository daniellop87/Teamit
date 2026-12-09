// Teamit de escritorio: una capa muy ligera sobre el servidor local de Teamit.
// - Presencia: un punto en la bandeja de Windows cuyo color y pulso dicen qué hace el equipo.
// - Tira en la barra de tareas: el mismo estado y un acceso a la barra flotante, en el hueco libre de la izquierda.
// - Barra flotante (Ctrl+Espacio): habla con el IT Manager encima de lo que tengas abierto, sabiendo qué ventana tenías delante.
// - Panel de misiones (clic en el punto o Ctrl+Mayús+Espacio): qué te espera y qué está en marcha.
// Las pantallas van dentro del programa (ui/) y todo lo que piden a Teamit pasa por el comando «api», que habla con el
// servidor con el código local que le da Teamit.exe: no hay una segunda sesión que abrir.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

const HUD_W: f64 = 760.0;
const PANEL_W: f64 = 440.0;
const STRIP_W: f64 = 340.0;

#[derive(Default)]
struct Presence {
    server: String,      // idle | working | attention | login | offline
    hud: Option<String>, // listening | thinking (mientras la barra está abierta)
    detail: String,
}

struct Shared {
    base: String,
    token: String,
    supervised: bool,
    presence: Mutex<Presence>,
    panel_hidden_at: Mutex<Option<Instant>>,
    window_title: Mutex<String>, // la ventana que tenías delante al abrir la barra
    strip_on: Mutex<bool>,
}

fn base_url() -> String {
    std::env::var("TEAMIT_URL").unwrap_or_else(|_| "http://127.0.0.1:3000".into()).trim_end_matches('/').to_string()
}

/* ---------- Preferencias (carpeta de datos de Teamit) ---------- */

fn prefs_path() -> std::path::PathBuf {
    let home = std::env::var("TEAMIT_HOME").ok().filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{}\\Teamit", std::env::var("LOCALAPPDATA").unwrap_or_default()));
    std::path::Path::new(&home).join("escritorio.json")
}

fn load_strip_pref() -> bool {
    std::fs::read_to_string(prefs_path()).ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("tira").and_then(Value::as_bool))
        .unwrap_or(true)
}

fn save_strip_pref(on: bool) {
    let p = prefs_path();
    if let Some(d) = p.parent() { let _ = std::fs::create_dir_all(d); }
    let _ = std::fs::write(p, json!({ "tira": on }).to_string());
}

/* ---------- Hablar con el servidor ---------- */

fn http(base: &str, token: &str, method: &str, path: &str, body: Option<&Value>) -> (u16, Value) {
    if !path.starts_with("/api/") { return (400, json!({ "error": "Ruta no permitida" })); }
    let agent = ureq::AgentBuilder::new().timeout_connect(Duration::from_secs(3)).timeout(Duration::from_secs(30)).build();
    let req = agent.request(method, &format!("{base}{path}")).set("x-teamit-desktop", token);
    let res = match body { Some(b) => req.send_json(b), None => req.call() };
    match res {
        Ok(r) => { let s = r.status(); (s, r.into_json().unwrap_or(Value::Null)) }
        Err(ureq::Error::Status(s, r)) => (s, r.into_json().unwrap_or(Value::Null)),
        Err(_) => (0, json!({ "error": "No hay conexión con Teamit. ¿Está abierto?" })),
    }
}

fn creds(app: &AppHandle) -> (String, String) {
    let s = app.state::<Shared>();
    (s.base.clone(), s.token.clone())
}

/// Cada pocos segundos mira qué hace el equipo y lo deja en la presencia (punto de la bandeja y tira).
fn watch_loop(app: AppHandle) {
    std::thread::spawn(move || loop {
        let (base, token) = creds(&app);
        let (level, detail): (&str, String) = match http(&base, &token, "GET", "/api/watch/count", None) {
            (200, count) => {
                let tickets = match http(&base, &token, "GET", "/api/tickets", None) { (200, Value::Array(a)) => a, _ => vec![] };
                let running = tickets.iter()
                    .filter(|t| matches!(t.get("job_status").and_then(Value::as_str), Some("running") | Some("queued")))
                    .count();
                let n = |k: &str| count.get(k).and_then(Value::as_u64).unwrap_or(0);
                let waiting = n("new") + n("changes");
                let mut parts = vec![];
                if running > 0 { parts.push(format!("{running} en marcha")); }
                if waiting > 0 { parts.push(format!("{waiting} {}", if waiting == 1 { "te espera" } else { "te esperan" })); }
                (if running > 0 { "working" } else if waiting > 0 { "attention" } else { "idle" }, parts.join(" · "))
            }
            (401, _) => ("login", if token.is_empty() { "ábrelo desde Teamit".into() } else { "falta crear la cuenta".into() }),
            _ => ("offline", String::new()),
        };
        {
            let s = app.state::<Shared>();
            let mut p = s.presence.lock().unwrap();
            p.server = level.into();
            p.detail = detail;
        }
        std::thread::sleep(Duration::from_secs(6));
    });
}

/* ---------- Windows: Teamit.exe, barra de tareas y ventana activa ---------- */

#[cfg(windows)]
mod win {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HWND, RECT};
    use windows_sys::Win32::System::Registry::{RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_DWORD};
    use windows_sys::Win32::System::Threading::{CreateMutexW, OpenEventW, SetEvent};
    use windows_sys::Win32::UI::Shell::{SHAppBarMessage, ABM_GETSTATE, ABM_GETTASKBARPOS, APPBARDATA};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetForegroundWindow, GetWindowLongPtrW, GetWindowRect, GetWindowTextW, SetWindowLongPtrW, SetWindowPos, ShowWindow, GWL_EXSTYLE,
        HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SW_SHOWNOACTIVATE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    };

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

    fn reg_dword(sub: &str, name: &str) -> Option<u32> {
        let (s, n) = (wide(sub), wide(name));
        let (mut v, mut size) = (0u32, 4u32);
        let r = unsafe { RegGetValueW(HKEY_CURRENT_USER, s.as_ptr(), n.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), &mut v as *mut u32 as *mut _, &mut size) };
        if r == 0 { Some(v) } else { None }
    }

    /// Dónde debe abrirse Teamit.exe (p. ej. «#/avisos»): lo recoge al recibir TeamitAppOpen.
    pub fn set_open_path(path: &str) {
        let (s, n, v) = (wide(r"Software\Teamit"), wide("AbrirEn"), wide(path));
        unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, s.as_ptr(), n.as_ptr(), REG_SZ, v.as_ptr() as *const _, (v.len() * 2) as u32); }
    }

    pub struct Taskbar { pub left: i32, pub top: i32, pub right: i32, pub bottom: i32, pub autohide: bool, pub left_aligned: bool, pub widgets: bool, pub light: bool }

    pub fn taskbar() -> Option<Taskbar> {
        let mut d: APPBARDATA = unsafe { std::mem::zeroed() };
        d.cbSize = std::mem::size_of::<APPBARDATA>() as u32;
        if unsafe { SHAppBarMessage(ABM_GETTASKBARPOS, &mut d) } == 0 { return None; }
        let state = unsafe { SHAppBarMessage(ABM_GETSTATE, &mut d) };
        let adv = r"Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced";
        Some(Taskbar {
            left: d.rc.left, top: d.rc.top, right: d.rc.right, bottom: d.rc.bottom,
            autohide: state & 1 != 0, // ABS_AUTOHIDE
            left_aligned: reg_dword(adv, "TaskbarAl") == Some(0),
            widgets: reg_dword(adv, "TaskbarDa").unwrap_or(1) != 0,
            light: reg_dword(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "SystemUsesLightTheme") == Some(1),
        })
    }

    fn class_of(h: HWND) -> String {
        let mut buf = [0u16; 64];
        let n = unsafe { GetClassNameW(h, buf.as_mut_ptr(), 64) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }

    /// Hay algo a pantalla completa delante (vídeo, presentación): entonces no se ve la barra de tareas y la tira tampoco debe.
    pub fn fullscreen_in_front(mon: (i32, i32, i32, i32)) -> bool {
        unsafe {
            let h = GetForegroundWindow();
            if h.is_null() { return false; }
            if matches!(class_of(h).as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd") { return false; }
            let mut r: RECT = std::mem::zeroed();
            if GetWindowRect(h, &mut r) == 0 { return false; }
            r.left <= mon.0 && r.top <= mon.1 && r.right >= mon.2 && r.bottom >= mon.3
        }
    }

    /// Título de la ventana que tienes delante (vacío si es el escritorio o la barra de tareas).
    pub fn foreground_title() -> String {
        unsafe {
            let h = GetForegroundWindow();
            if h.is_null() || matches!(class_of(h).as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd") { return String::new(); }
            let mut buf = [0u16; 512];
            let n = GetWindowTextW(h, buf.as_mut_ptr(), 512);
            String::from_utf16_lossy(&buf[..n.max(0) as usize]).trim().to_string()
        }
    }

    /// Una ventana que no se queda con el foco al enseñarla ni al pulsarla (la tira): lo que tenías delante sigue delante.
    pub fn no_activate(h: HWND) {
        unsafe {
            let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
            SetWindowLongPtrW(h, GWL_EXSTYLE, ex | (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW) as isize);
        }
    }

    pub fn show_quiet(h: HWND) {
        unsafe { ShowWindow(h, SW_SHOWNOACTIVATE); }
    }

    /// La barra de tareas también está siempre encima: al pulsarla puede tapar la tira, así que se vuelve a subir.
    pub fn keep_on_top(h: HWND) {
        unsafe { SetWindowPos(h, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE); }
    }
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
        "login" => "Falta entrar",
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

/* ---------- Tira en la barra de tareas ---------- */

/// Dónde va la tira (píxeles físicos), o None si ahora no tiene sitio.
#[cfg(windows)]
fn strip_rect(w: &WebviewWindow, t: &win::Taskbar) -> Option<(i32, i32, u32, u32)> {
    let (tw, th) = (t.right - t.left, t.bottom - t.top);
    // Solo con la barra abajo, fija y con los iconos centrados: es cuando queda libre el hueco de la izquierda.
    if t.autohide || t.left_aligned || tw <= th || th < 24 { return None; }
    let m = w.primary_monitor().ok().flatten()?;
    let (mx, my) = (m.position().x, m.position().y);
    let (mw, mh) = (m.size().width as i32, m.size().height as i32);
    if (t.bottom - (my + mh)).abs() > 2 || t.top <= my { return None; }
    if win::fullscreen_in_front((mx, my, mx + mw, my + mh)) { return None; }
    let sc = m.scale_factor();
    // Con Widgets activado, su botón (el tiempo) ocupa el principio de la barra.
    let offset = ((if t.widgets { 196.0 } else { 10.0 }) * sc) as i32;
    let width = ((STRIP_W * sc) as i32).min((tw as f64 * 0.25) as i32 - offset);
    if width < (200.0 * sc) as i32 { return None; }
    let pad = (5.0 * sc) as i32;
    Some((t.left + offset, t.top + pad, width as u32, (th - 2 * pad).max(1) as u32))
}

#[cfg(windows)]
fn strip_loop(app: AppHandle) {
    std::thread::spawn(move || {
        let mut placed: Option<(i32, i32, u32, u32)> = None;
        loop {
            std::thread::sleep(Duration::from_millis(800));
            let Some(w) = app.get_webview_window("strip") else { continue };
            let on = *app.state::<Shared>().strip_on.lock().unwrap();
            let want = if on { win::taskbar().and_then(|t| strip_rect(&w, &t)) } else { None };
            match want {
                Some(r) => {
                    let Ok(h) = w.hwnd() else { continue };
                    if placed != Some(r) {
                        let _ = w.set_size(tauri::PhysicalSize::new(r.2, r.3));
                        let _ = w.set_position(PhysicalPosition::new(r.0, r.1));
                        if placed.is_none() { win::show_quiet(h.0 as _); }
                        placed = Some(r);
                    }
                    win::keep_on_top(h.0 as _);
                }
                None => if placed.take().is_some() { let _ = w.hide(); },
            }
        }
    });
}

/* ---------- Ventanas ---------- */

fn surface(app: &AppHandle, label: &str, page: &str, w: f64, h: f64) -> tauri::Result<WebviewWindow> {
    WebviewWindowBuilder::new(app, label, WebviewUrl::App(page.into()))
        .title("Teamit")
        .inner_size(w, h)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .visible(false)
        .build()
}

fn create_windows(app: &AppHandle) -> tauri::Result<()> {
    // Sin sombra ni cristal de Windows: la página dibuja su propio panel redondeado (Windows 11 no respeta el tono del cristal).
    for (label, page, w, h) in [("hud", "hud.html", HUD_W, 120.0), ("panel", "panel.html", PANEL_W, 700.0), ("strip", "strip.html", STRIP_W, 36.0)] {
        let win = surface(app, label, page, w, h)?;
        let _ = win.set_shadow(false);
        #[cfg(windows)]
        if label == "strip" { if let Ok(h) = win.hwnd() { win::no_activate(h.0 as _); } }
    }
    Ok(())
}

fn monitor_rect(win: &WebviewWindow) -> Option<(i32, i32, u32, u32, f64)> {
    let m = win.current_monitor().ok().flatten().or_else(|| win.primary_monitor().ok().flatten())?;
    Some((m.position().x, m.position().y, m.size().width, m.size().height, m.scale_factor()))
}

fn show_hud(app: &AppHandle) {
    let Some(w) = app.get_webview_window("hud") else { return };
    // Antes de quitarle el foco: qué ventana tenías delante.
    #[cfg(windows)]
    {
        let t = win::foreground_title();
        *app.state::<Shared>().window_title.lock().unwrap() = if t.starts_with("Teamit") { String::new() } else { t };
    }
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
        let h = mh as f64 / sc - 48.0; // el panel deja 10 px de aire alrededor para su sombra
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

/// Abre Teamit. Con Teamit.exe detrás, en su propia ventana (la de siempre, con su sesión); si no, en una ventana de aquí.
fn open_app(app: &AppHandle, path: &str) {
    let hash = path.trim_start_matches('/');
    #[cfg(windows)]
    if app.state::<Shared>().supervised {
        win::set_open_path(hash);
        if win::signal("TeamitAppOpen") { return; }
    }
    let url = format!("{}/{}", app.state::<Shared>().base, hash);
    if let Some(w) = app.get_webview_window("app") {
        let _ = w.eval(&format!("location.href = {:?}", url));
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        return;
    }
    if let Ok(u) = url.parse() {
        let _ = WebviewWindowBuilder::new(app, "app", WebviewUrl::External(u)).title("Teamit").inner_size(1360.0, 860.0).center().build();
    }
}

/* ---------- Comandos que llaman las pantallas ---------- */

#[tauri::command]
async fn api(app: AppHandle, method: String, path: String, body: Option<Value>) -> Value {
    let (base, token) = creds(&app);
    let (status, data) = tauri::async_runtime::spawn_blocking(move || http(&base, &token, &method, &path, body.as_ref()))
        .await
        .unwrap_or((0, json!({ "error": "Fallo interno de Teamit de escritorio" })));
    json!({ "status": status, "data": data })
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

/// Lo que tenías delante al abrir la barra: el título de la ventana y lo último que copiaste.
#[tauri::command]
fn hud_context(app: AppHandle) -> Value {
    let clip: String = arboard::Clipboard::new().and_then(|mut c| c.get_text()).map(|t| t.chars().take(4000).collect()).unwrap_or_default();
    let title = app.state::<Shared>().window_title.lock().unwrap().clone();
    json!({ "title": title, "clip": clip })
}

#[tauri::command]
fn strip_info(app: AppHandle) -> Value {
    let (state, detail) = {
        let s = app.state::<Shared>();
        let p = s.presence.lock().unwrap();
        (effective(&p), p.detail.clone())
    };
    #[cfg(windows)]
    let light = win::taskbar().is_some_and(|t| t.light);
    #[cfg(not(windows))]
    let light = false;
    json!({ "state": state, "label": label_of(&state), "detail": detail, "light": light })
}

#[tauri::command]
fn show_surface(app: AppHandle, name: String) {
    match name.as_str() {
        "hud" => toggle_hud(&app),
        "panel" => toggle_panel(&app),
        _ => {}
    }
}

#[tauri::command]
fn open_teamit(app: AppHandle, path: Option<String>) {
    hide(&app, "hud");
    hide(&app, "panel");
    open_app(&app, path.as_deref().unwrap_or("/"));
}

/* ---------- Arranque ---------- */

fn main() {
    #[cfg(windows)]
    if win::already_running() { return; }
    let supervised = std::env::args().any(|a| a == "--supervised");
    let app = tauri::Builder::default()
        .manage(Shared {
            base: base_url(),
            token: std::env::var("TEAMIT_LOCAL_TOKEN").unwrap_or_default(),
            supervised,
            presence: Mutex::new(Presence::default()),
            panel_hidden_at: Mutex::new(None),
            window_title: Mutex::new(String::new()),
            strip_on: Mutex::new(load_strip_pref()),
        })
        .invoke_handler(tauri::generate_handler![api, hud_state, hide_window, fit, hud_context, strip_info, show_surface, open_teamit])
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
            let strip_on = *app.state::<Shared>().strip_on.lock().unwrap();
            let m_strip = CheckMenuItem::with_id(app, "strip", "Tira en la barra de tareas", true, strip_on, None::<&str>)?;
            // Con Teamit.exe detrás, sus opciones (arranque, actualizaciones, registro, salir) se abren desde aquí.
            let m_quit = if supervised {
                MenuItem::with_id(app, "options", "Más opciones de Teamit…", true, None::<&str>)?
            } else {
                MenuItem::with_id(app, "quit", "Salir", true, None::<&str>)?
            };
            let sep = PredefinedMenuItem::separator(app)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let menu = Menu::with_items(app, &[&m_hud, &m_panel, &m_app, &sep, &m_strip, &sep2, &m_quit])?;

            let strip_item = m_strip.clone();
            TrayIconBuilder::with_id("presence")
                .icon(dot_icon("offline", 0.0))
                .tooltip("Teamit")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, ev| match ev.id().as_ref() {
                    "hud" => show_hud(app),
                    "panel" => toggle_panel(app),
                    "app" => open_app(app, "/"),
                    "strip" => {
                        let on = {
                            let s = app.state::<Shared>();
                            let mut v = s.strip_on.lock().unwrap();
                            *v = !*v;
                            *v
                        };
                        save_strip_pref(on);
                        let _ = strip_item.set_checked(on);
                    }
                    "quit" => app.exit(0),
                    "options" => {
                        #[cfg(windows)]
                        win::signal("TeamitAppMenu");
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, ev| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                        toggle_panel(tray.app_handle());
                    }
                })
                .build(app)?;

            create_windows(&handle)?;
            watch_loop(handle.clone());
            pulse_loop(handle.clone());
            #[cfg(windows)]
            strip_loop(handle);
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
