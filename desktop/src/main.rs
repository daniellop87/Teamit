// Teamit de escritorio: una capa muy ligera sobre el servidor local de Teamit.
// - Presencia: un punto en la bandeja de Windows cuyo color y pulso dicen qué hace el equipo.
// - Tira en la barra de tareas: el mismo estado y un acceso a la barra flotante, en el hueco libre de la izquierda.
// - Barra flotante (Ctrl+Espacio): habla con el IT Manager encima de lo que tengas abierto, sabiendo qué ventana tenías delante.
// - Panel de misiones (clic en el punto o Ctrl+Mayús+Espacio): qué te espera y qué está en marcha.
// - La mano: cuando el equipo necesita algo de ti (una pregunta, un permiso, un aviso), una cápsula sube desde la tira sin
//   quitarte el foco; lo urgente además enciende una luz sobre la barra de tareas. «No molestar» deja pasar solo lo urgente.
// - Mi tiempo: cada 15 s mira qué ventana tienes delante (programa y título, nada más: ni capturas, ni teclas, ni el
//   contenido de las páginas) y si estás usando el equipo; lo manda a Teamit por lotes. «Pausar seguimiento» lo para.
// - Voz: dicta con el micrófono de la barra o con Ctrl+Alt+Espacio; con «Oye Teamit» encendido, basta con decirlo.
// - La aplicación: una ventana propia (ui/app.html) con todo lo de Teamit, rediseñada para el escritorio. Es la única
//   ventana de Teamit: Teamit.exe la pide con «--abrir[=<pantalla>]» (si ya hay una copia en marcha, se le pasa a ella).
// Las pantallas van dentro del programa (ui/) y todo lo que piden a Teamit pasa por el comando «api», que habla con el
// servidor con el código local que le da Teamit.exe: no hay una segunda sesión que abrir. Los cambios llegan en vivo por
// /api/stream y se avisan a las pantallas con el evento «teamit-change».
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
mod voice;
#[cfg(windows)]
mod taskbar_ui;

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri::webview::{PermissionKind, PermissionResponse};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

const HUD_W: f64 = 760.0;
const PANEL_W: f64 = 440.0;
const STRIP_W: f64 = 340.0;
const HAND_W: f64 = 420.0;
const AHORA_W: f64 = 400.0; // «Ahora»: confirmar o corregir lo que estás haciendo, encima de la tira
const HAND_MAX: usize = 6; // lo que sube de una vez; el resto queda contado en la tira

#[derive(Default)]
struct Presence {
    server: String,      // idle | working | attention | login | offline
    hud: Option<String>, // listening | thinking (mientras la barra está abierta)
    detail: String,
}

struct Shared {
    base: String,
    token: String,
    presence: Mutex<Presence>,
    panel_hidden_at: Mutex<Option<Instant>>,
    window_title: Mutex<String>, // la ventana que tenías delante al abrir la barra
    strip_on: Mutex<bool>,
    quiet: Mutex<bool>,                       // «No molestar»: solo sube lo urgente
    inbox: Mutex<Value>,                      // la última bandeja (/api/inbox)
    seen: Mutex<Option<HashSet<String>>>,     // lo que ya te ha enseñado (None hasta la primera lectura)
    hand: Mutex<Vec<String>>,                 // lo que la mano tiene que enseñarte, en orden
    strip_at: Mutex<Option<(i32, i32, u32, u32)>>,
    strip_want: Mutex<f64>,                   // lo que ocupa el contenido de la tira (píxeles lógicos), lo dice la propia tira
    raised_at: Mutex<Option<Instant>>,
    wake_on: AtomicBool,       // escuchar «Oye Teamit»
    dictating: AtomicBool,     // dictando ahora: la escucha de la palabra suelta el micrófono
    wake_reset: AtomicBool,    // la escucha se cortó sola: hay que volver a empezar
    voice_error: Mutex<String>,
    tracking: AtomicBool,                     // Mi tiempo: mirar la ventana activa («Pausar seguimiento» lo apaga)
    track_last: Mutex<Option<u64>>,           // la última muestra que se tomó (ms desde 1970)
    track_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>, // «Pausar seguimiento» en el menú de la bandeja
    track_buf: Mutex<Vec<Value>>,             // muestras aún sin mandar a Teamit
    ahora_hidden_at: Mutex<Option<Instant>>,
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

fn prefs() -> Value {
    std::fs::read_to_string(prefs_path()).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}))
}

fn pref(key: &str, default: bool) -> bool {
    prefs().get(key).and_then(Value::as_bool).unwrap_or(default)
}

fn save_pref(key: &str, on: bool) {
    let p = prefs_path();
    let mut v = prefs();
    v[key] = json!(on);
    if let Some(d) = p.parent() { let _ = std::fs::create_dir_all(d); }
    let _ = std::fs::write(p, v.to_string());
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

/// Lee la bandeja y deja el estado en la presencia. Lo que aparece nuevo (y no es solo informativo) se pone en la cola de la mano.
fn poll(app: &AppHandle) {
    let (base, token) = creds(app);
    let (status, inbox) = http(&base, &token, "GET", "/api/inbox", None);
    let s = app.state::<Shared>();
    let (level, detail): (&str, String) = match status {
        200 => {
            let n = |k: &str| inbox["counts"][k].as_u64().unwrap_or(0);
            let running = inbox["running"].as_array().map_or(0, Vec::len);
            let (waiting, urgent, questions) = (n("waiting"), n("urgent"), n("questions"));
            let mut parts = vec![];
            if urgent > 0 { parts.push(format!("{urgent} urgente{}", if urgent == 1 { "" } else { "s" })); }
            if questions > 0 { parts.push(format!("{questions} pregunta{}", if questions == 1 { "" } else { "s" })); }
            let others = waiting.saturating_sub(urgent + questions);
            if others > 0 { parts.push(format!("{others} {}", if others == 1 { "te espera" } else { "te esperan" })); }
            if running > 0 { parts.push(format!("{running} en marcha")); }
            let level = if urgent > 0 { "urgent" } else if waiting > 0 { "attention" } else if running > 0 { "working" } else { "idle" };

            // Lo pendiente, sin lo solo informativo (trabajo terminado que revisar): eso no te interrumpe.
            let items = inbox["items"].as_array().cloned().unwrap_or_default();
            let keys: Vec<(String, bool)> = items.iter()
                .filter(|i| i["severity"] != "info")
                .filter_map(|i| i["key"].as_str().map(|k| (k.to_string(), i["severity"] == "urgent")))
                .collect();
            let live: HashSet<&str> = keys.iter().map(|(k, _)| k.as_str()).collect();
            let quiet = *s.quiet.lock().unwrap();
            let mut hand = s.hand.lock().unwrap();
            let before = hand.clone();
            hand.retain(|k| live.contains(k.as_str())); // lo que ya has resuelto (aquí o en la web) se va
            let mut seen = s.seen.lock().unwrap();
            let first = seen.is_none();
            let seen = seen.get_or_insert_with(HashSet::new);
            for (k, urgent) in &keys {
                if seen.insert(k.clone()) && (!quiet || *urgent) && !hand.contains(k) {
                    // Al arrancar solo sube lo urgente, las preguntas, las reuniones y los recordatorios que tocan; luego, cada cosa nueva.
                    if !first || *urgent || k.starts_with("question:") || k.starts_with("meeting:") || k.starts_with("reminder:") { hand.push(k.clone()); }
                }
            }
            seen.retain(|k| live.contains(k.as_str()));
            hand.truncate(HAND_MAX);
            let changed = *hand != before;
            drop(hand);
            *s.inbox.lock().unwrap() = inbox;
            if changed { raise_hand(app, false); }
            (level, parts.join(" · "))
        }
        401 => ("login", if token.is_empty() { "ábrelo desde Teamit".into() } else { "falta crear la cuenta".into() }),
        _ => ("offline", String::new()),
    };
    let mut p = s.presence.lock().unwrap();
    p.server = level.into();
    p.detail = detail;
}

fn watch_loop(app: AppHandle) {
    std::thread::spawn(move || loop {
        poll(&app);
        std::thread::sleep(Duration::from_secs(4));
    });
}

/* ---------- Windows: Teamit.exe, barra de tareas y ventana activa ---------- */

#[cfg(windows)]
mod win {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, HWND, RECT, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Registry::{RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_DWORD, RRF_RT_REG_SZ};
    use windows_sys::Win32::System::Threading::{CreateEventW, CreateMutexW, OpenEventW, SetEvent, WaitForSingleObject, INFINITE};
    use windows_sys::Win32::UI::Shell::{SHAppBarMessage, ABM_GETSTATE, ABM_GETTASKBARPOS, APPBARDATA};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, ASFW_ANY, GetClassNameW, GetForegroundWindow, GetWindowLongPtrW, GetWindowRect, GetWindowTextW, SetWindowLongPtrW, SetWindowPos, ShowWindow, GWL_EXSTYLE,
        HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SW_HIDE, SW_SHOWNOACTIVATE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    };

    fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() }

    /// Abre un enlace con el programa que Windows tenga para él (navegador, Teams...).
    pub fn open_url(url: &str) -> bool {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        let (verb, target) = (wide("open"), wide(url));
        let r = unsafe { ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), target.as_ptr(), std::ptr::null(), std::ptr::null(), 1) };
        r as isize > 32
    }

    /// Avisa por un evento con nombre: a Teamit.exe (TeamitAppMenu) o a la copia en marcha (TeamitEscritorioAbrir).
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

    /// Los nombres que comparten las copias del programa (y Teamit.exe, que mira el mutex para saber si hay una en marcha).
    /// TEAMIT_ESCRITORIO_ID solo sirve para probar una copia de desarrollo al lado de la instalada sin que se vean.
    fn named(base: &str) -> String {
        match std::env::var("TEAMIT_ESCRITORIO_ID") {
            Ok(id) if !id.is_empty() && id.len() <= 32 && id.chars().all(|c| c.is_ascii_alphanumeric()) => format!("{base}-{id}"),
            _ => base.to_string(),
        }
    }

    /// true si ya hay otra copia en marcha. El mutex queda abierto mientras vive el proceso.
    pub fn already_running() -> bool {
        let n = wide(&named("TeamitEscritorioMutex"));
        unsafe {
            let h = CreateMutexW(std::ptr::null(), 0, n.as_ptr());
            !h.is_null() && GetLastError() == ERROR_ALREADY_EXISTS
        }
    }

    /// El evento por el que otra copia (o Teamit.exe, con «--abrir») pide abrir la ventana de la aplicación. La pantalla
    /// va antes en el registro (HKCU\Software\Teamit, valor EscritorioAbrir), como AbrirEn entre este programa y Teamit.exe.
    pub fn open_event() -> Option<usize> {
        let n = wide(&named("TeamitEscritorioAbrir"));
        let h = unsafe { CreateEventW(std::ptr::null(), 0, 0, n.as_ptr()) }; // reinicio automático, sin señalar
        if h.is_null() { None } else { Some(h as usize) }
    }

    pub fn wait_event(h: usize) -> bool {
        unsafe { WaitForSingleObject(h as HANDLE, INFINITE) == WAIT_OBJECT_0 }
    }

    /// Lo que hace la segunda copia: deja la pantalla, avisa a la que está en marcha y se va. Si esa copia acaba de
    /// arrancar y aún no escucha, se reintenta unos segundos.
    pub fn request_open(path: &str) -> bool {
        let (s, n, v) = (wide(r"Software\Teamit"), wide(&named("EscritorioAbrir")), wide(path));
        unsafe {
            RegSetKeyValueW(HKEY_CURRENT_USER, s.as_ptr(), n.as_ptr(), REG_SZ, v.as_ptr() as *const _, (v.len() * 2) as u32);
            // Quien la ha lanzado (un clic en el icono, el menú Inicio) tiene el primer plano: se lo cede para que la ventana salga delante.
            AllowSetForegroundWindow(ASFW_ANY);
        }
        let ev = named("TeamitEscritorioAbrir");
        for _ in 0..40 {
            if signal(&ev) { return true; }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
        false
    }

    /// La pantalla pedida con request_open (se borra al leerla).
    pub fn take_open_path() -> Option<String> {
        let (s, n) = (wide(r"Software\Teamit"), wide(&named("EscritorioAbrir")));
        let mut buf = [0u16; 260];
        let mut size = (buf.len() * 2) as u32;
        let r = unsafe { RegGetValueW(HKEY_CURRENT_USER, s.as_ptr(), n.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr() as *mut _, &mut size) };
        unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, s.as_ptr(), n.as_ptr()); }
        if r != 0 { return None; }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Some(String::from_utf16_lossy(&buf[..len]))
    }

    fn reg_dword(sub: &str, name: &str) -> Option<u32> {
        let (s, n) = (wide(sub), wide(name));
        let (mut v, mut size) = (0u32, 4u32);
        let r = unsafe { RegGetValueW(HKEY_CURRENT_USER, s.as_ptr(), n.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), &mut v as *mut u32 as *mut _, &mut size) };
        if r == 0 { Some(v) } else { None }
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

    /// Mi tiempo: el programa y el título de la ventana que tienes delante, cuánto hace que no tocas el teclado ni el ratón
    /// (ms) y si la pantalla está bloqueada. Solo eso: ni capturas, ni teclas, ni lo que hay dentro de la ventana.
    pub fn activity() -> (String, String, u32, bool) {
        use windows_sys::Win32::System::StationsAndDesktops::{CloseDesktop, OpenInputDesktop, SwitchDesktop, DESKTOP_SWITCHDESKTOP};
        use windows_sys::Win32::System::SystemInformation::GetTickCount;
        use windows_sys::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
        use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
        unsafe {
            let mut li = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
            let idle = if GetLastInputInfo(&mut li) != 0 { GetTickCount().wrapping_sub(li.dwTime) } else { 0 };
            // Con la pantalla bloqueada, el escritorio de entrada no es el nuestro: no se puede abrir o no se puede cambiar a él.
            let desk = OpenInputDesktop(0, 0, DESKTOP_SWITCHDESKTOP);
            let locked = desk.is_null() || { let no = SwitchDesktop(desk) == 0; CloseDesktop(desk); no };
            let h = GetForegroundWindow();
            if locked || h.is_null() || matches!(class_of(h).as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd") {
                return (String::new(), String::new(), idle, locked);
            }
            let mut buf = [0u16; 512];
            let n = GetWindowTextW(h, buf.as_mut_ptr(), 512);
            let title = String::from_utf16_lossy(&buf[..n.max(0) as usize]).trim().to_string();
            let mut pid = 0u32;
            GetWindowThreadProcessId(h, &mut pid);
            let mut app = String::new();
            let p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if !p.is_null() {
                let mut path = [0u16; 520];
                let mut size = path.len() as u32;
                if QueryFullProcessImageNameW(p, PROCESS_NAME_WIN32, path.as_mut_ptr(), &mut size) != 0 {
                    let full = String::from_utf16_lossy(&path[..size as usize]);
                    app = full.rsplit(['\\', '/']).next().unwrap_or("").to_string();
                }
                CloseHandle(p);
            }
            (app, title, idle, false)
        }
    }

    /// Una ventana que no se queda con el foco al enseñarla ni al pulsarla (la tira): lo que tenías delante sigue delante.
    pub fn no_activate(h: HWND) {
        unsafe {
            let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
            SetWindowLongPtrW(h, GWL_EXSTYLE, ex | (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW) as isize);
        }
    }

    /// La mano no se queda con el foco, salvo mientras escribes una respuesta.
    pub fn activatable(h: HWND, on: bool) {
        unsafe {
            let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
            let flag = WS_EX_NOACTIVATE as isize;
            SetWindowLongPtrW(h, GWL_EXSTYLE, if on { ex & !flag } else { ex | flag | WS_EX_TOOLWINDOW as isize });
        }
    }

    pub fn show_quiet(h: HWND) {
        unsafe { ShowWindow(h, SW_SHOWNOACTIVATE); }
    }

    /// Lo que se enseña con show_quiet hay que esconderlo igual: Tauri no sabe que está a la vista y su hide() no hace nada,
    /// y la ventana se quedaría transparente encima de lo que hay debajo, tragándose los clics.
    pub fn hide_quiet(h: HWND) {
        unsafe { ShowWindow(h, SW_HIDE); }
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
        "attention" => ((245, 158, 91), false, false),
        "urgent" => ((255, 77, 58), true, false),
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
        "urgent" => "Algo urgente",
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

/// Dónde va la tira (píxeles físicos), o None si ahora no tiene sitio. Ocupa lo que necesita su contenido (`want`, en
/// píxeles lógicos) hasta donde empiezan los iconos centrados (`icons_at`, el botón Inicio); si no se sabe dónde empiezan,
/// como mucho una cuarta parte de la barra.
#[cfg(windows)]
fn strip_rect(w: &WebviewWindow, t: &win::Taskbar, want: f64, icons_at: Option<i32>) -> Option<(i32, i32, u32, u32)> {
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
    let x = t.left + offset;
    let room = match icons_at.filter(|&s| s > x + (200.0 * sc) as i32 && s < t.left + tw / 2) {
        Some(s) => s - x - (16.0 * sc) as i32,
        None => (tw as f64 * 0.25) as i32 - offset,
    };
    let width = ((want.max(200.0) * sc).ceil() as i32).min(room);
    if width < (200.0 * sc) as i32 { return None; }
    let pad = (5.0 * sc) as i32;
    Some((x, t.top + pad, width as u32, (th - 2 * pad).max(1) as u32))
}

#[cfg(windows)]
fn strip_loop(app: AppHandle) {
    std::thread::spawn(move || {
        let mut placed: Option<(i32, i32, u32, u32)> = None;
        let mut edge: Option<(i32, i32, u32, u32)> = None;
        // Dónde empiezan los iconos centrados: se vuelve a mirar cada pocos segundos (cambian al anclar o abrir programas).
        let probe = taskbar_ui::Probe::new();
        let mut icons_at: Option<i32> = None;
        let mut probed: Option<Instant> = None;
        loop {
            std::thread::sleep(Duration::from_millis(800));
            let Some(w) = app.get_webview_window("strip") else { continue };
            let on = *app.state::<Shared>().strip_on.lock().unwrap();
            if on && probed.map_or(true, |p| p.elapsed() >= Duration::from_secs(4)) {
                icons_at = probe.as_ref().and_then(|p| p.start_left());
                probed = Some(Instant::now());
            }
            let content = *app.state::<Shared>().strip_want.lock().unwrap();
            let want = if on { win::taskbar().and_then(|t| strip_rect(&w, &t, content, icons_at)) } else { None };
            match want {
                Some(r) => {
                    let Ok(h) = w.hwnd() else { continue };
                    if placed != Some(r) {
                        let _ = w.set_size(tauri::PhysicalSize::new(r.2, r.3));
                        let _ = w.set_position(PhysicalPosition::new(r.0, r.1));
                        if placed.is_none() { win::show_quiet(h.0 as _); }
                        placed = Some(r);
                        *app.state::<Shared>().strip_at.lock().unwrap() = placed;
                        if app.get_webview_window("hand").is_some_and(|h| h.is_visible().unwrap_or(false)) { place_hand(&app); }
                    }
                    win::keep_on_top(h.0 as _);
                }
                None => if placed.take().is_some() { let _ = w.hide(); if let Ok(h) = w.hwnd() { win::hide_quiet(h.0 as _); } *app.state::<Shared>().strip_at.lock().unwrap() = None; },
            }
            edge_tick(&app, &mut edge);
            if let Some(h) = app.get_webview_window("hand").filter(|h| h.is_visible().unwrap_or(false)).and_then(|h| h.hwnd().ok()) { win::keep_on_top(h.0 as _); }
            // Lo que esperaba a que salieras de la pantalla completa, sube ahora.
            let retry = app.state::<Shared>().raised_at.lock().unwrap().is_none_or(|t| t.elapsed() > Duration::from_secs(5));
            if retry && !app.state::<Shared>().hand.lock().unwrap().is_empty() && !app.get_webview_window("hand").is_some_and(|h| h.is_visible().unwrap_or(false)) {
                raise_hand(&app, false);
            }
        }
    });
}

/// La luz sobre la barra de tareas: encendida mientras haya algo urgente sin atender (y nada a pantalla completa).
#[cfg(windows)]
fn edge_tick(app: &AppHandle, shown: &mut Option<(i32, i32, u32, u32)>) {
    let Some(w) = app.get_webview_window("edge") else { return };
    let urgent = app.state::<Shared>().inbox.lock().unwrap()["counts"]["urgent"].as_u64().unwrap_or(0) > 0;
    let want = if urgent { win::taskbar().and_then(|t| edge_rect(&w, &t)) } else { None };
    match want {
        Some(r) => {
            let Ok(h) = w.hwnd() else { return };
            if *shown != Some(r) {
                let _ = w.set_size(tauri::PhysicalSize::new(r.2, r.3));
                let _ = w.set_position(PhysicalPosition::new(r.0, r.1));
                if shown.is_none() { win::show_quiet(h.0 as _); }
                *shown = Some(r);
            }
            win::keep_on_top(h.0 as _);
        }
        // Se enseñó con show_quiet: Tauri cree que está escondida y su hide() no hace nada (la luz se quedaba encendida).
        None => if shown.take().is_some() { let _ = w.hide(); if let Ok(h) = w.hwnd() { win::hide_quiet(h.0 as _); } },
    }
}

#[cfg(windows)]
fn edge_rect(w: &WebviewWindow, t: &win::Taskbar) -> Option<(i32, i32, u32, u32)> {
    if t.autohide || (t.right - t.left) <= (t.bottom - t.top) { return None; }
    let m = w.primary_monitor().ok().flatten()?;
    let (mx, my) = (m.position().x, m.position().y);
    let (mw, mh) = (m.size().width as i32, m.size().height as i32);
    if (t.bottom - (my + mh)).abs() > 2 || t.top <= my { return None; }
    if win::fullscreen_in_front((mx, my, mx + mw, my + mh)) { return None; }
    let h = (14.0 * m.scale_factor()) as i32;
    Some((t.left, t.top - h + 1, (t.right - t.left) as u32, h as u32))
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
    for (label, page, w, h) in [
        ("hud", "hud.html", HUD_W, 120.0), ("panel", "panel.html", PANEL_W, 700.0), ("strip", "strip.html", STRIP_W, 36.0),
        ("hand", "hand.html", HAND_W, 200.0), ("edge", "edge.html", 800.0, 14.0), ("ahora", "ahora.html", AHORA_W, 420.0),
    ] {
        let win = surface(app, label, page, w, h)?;
        let _ = win.set_shadow(false);
        #[cfg(windows)]
        if matches!(label, "strip" | "hand" | "edge") { if let Ok(h) = win.hwnd() { win::no_activate(h.0 as _); } }
        if label == "edge" { let _ = win.set_ignore_cursor_events(true); }
    }
    Ok(())
}

/// Pide a la mano que se dibuje con lo que tiene en cola; ella avisa (hand_reveal) cuando está lista para subir.
/// `force`: lo pides tú (clic en la tira o en el menú): sube aunque estés a pantalla completa o en «No molestar».
fn raise_hand(app: &AppHandle, force: bool) {
    let Some(w) = app.get_webview_window("hand") else { return };
    if app.state::<Shared>().hand.lock().unwrap().is_empty() {
        if w.is_visible().unwrap_or(false) { let _ = w.eval("window.handShow && window.handShow()"); }
        return;
    }
    #[cfg(windows)]
    if !force {
        if let Some((mx, my, mw, mh, _)) = monitor_rect(&w) {
            if win::fullscreen_in_front((mx, my, mx + mw as i32, my + mh as i32)) { return; }
        }
    }
    *app.state::<Shared>().raised_at.lock().unwrap() = Some(Instant::now());
    let _ = w.eval("window.handShow && window.handShow()");
}

/// Pone en la cola todo lo que te espera (sin lo informativo) y lo sube.
fn show_all(app: &AppHandle) {
    {
        let s = app.state::<Shared>();
        let inbox = s.inbox.lock().unwrap();
        let mut hand = s.hand.lock().unwrap();
        *hand = inbox["items"].as_array().map(|a| a.iter()
            .filter(|i| i["severity"] != "info")
            .filter_map(|i| i["key"].as_str().map(String::from))
            .take(HAND_MAX).collect()).unwrap_or_default();
    }
    if app.state::<Shared>().hand.lock().unwrap().is_empty() { toggle_panel(app); } else { raise_hand(app, true); }
}

/// Coloca la mano: sube desde la tira (o desde la esquina, si no hay tira), justo encima de la barra de tareas.
fn place_hand(app: &AppHandle) {
    let Some(w) = app.get_webview_window("hand") else { return };
    let Some((mx, my, mw, mh, sc)) = monitor_rect(&w) else { return };
    let size = w.outer_size().unwrap_or(tauri::PhysicalSize::new((HAND_W * sc) as u32, 200));
    #[cfg(windows)]
    let bottom = win::taskbar().filter(|t| t.top > my && !t.autohide).map_or(my + mh as i32, |t| t.top);
    #[cfg(not(windows))]
    let bottom = my + mh as i32 - (48.0 * sc) as i32;
    let strip = *app.state::<Shared>().strip_at.lock().unwrap();
    let x = match strip {
        Some((sx, _, _, _)) => sx - (4.0 * sc) as i32,
        None => mx + mw as i32 - size.width as i32 - (8.0 * sc) as i32,
    };
    let _ = w.set_position(PhysicalPosition::new(x, bottom - size.height as i32 + (6.0 * sc) as i32));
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

/// «Ahora»: una ventanita encima de la tira (o encima de la barra de tareas, a la izquierda) para confirmar o corregir lo que
/// estás haciendo. Solo se abre con tu clic; se va en cuanto pasas a otra cosa.
fn toggle_ahora(app: &AppHandle) {
    let Some(w) = app.get_webview_window("ahora") else { return };
    if w.is_visible().unwrap_or(false) { return hide(app, "ahora"); }
    if app.state::<Shared>().ahora_hidden_at.lock().unwrap().is_some_and(|t| t.elapsed() < Duration::from_millis(350)) { return; }
    place_ahora(app, None);
    let _ = w.show();
    let _ = w.set_focus();
    let _ = w.eval("window.ahoraOpen && window.ahoraOpen()");
}

/// `height` (lógica) es la altura que se acaba de pedir: outer_size() aún puede dar la anterior y la ventana quedaría
/// desplazada (o metida bajo la barra de tareas).
fn place_ahora(app: &AppHandle, height: Option<f64>) {
    let Some(w) = app.get_webview_window("ahora") else { return };
    let Some((mx, my, _mw, mh, sc)) = monitor_rect(&w) else { return };
    let h = match height { Some(v) => (v * sc) as i32, None => w.outer_size().map(|s| s.height as i32).unwrap_or((420.0 * sc) as i32) };
    let strip = app.get_webview_window("strip").filter(|s| s.is_visible().unwrap_or(false));
    let (x, bottom) = match strip.and_then(|s| s.outer_position().ok()) {
        Some(p) => (p.x, p.y),
        None => (mx + (12.0 * sc) as i32, my + mh as i32 - (48.0 * sc) as i32),
    };
    let _ = w.set_position(PhysicalPosition::new(x.max(mx), (bottom - h - (8.0 * sc) as i32).max(my)));
}

fn hide(app: &AppHandle, label: &str) {
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.hide();
        #[cfg(windows)]
        if let Ok(h) = w.hwnd() { win::hide_quiet(h.0 as _); }
    }
    if label == "hud" { set_hud(app, None) }
    if label == "panel" { *app.state::<Shared>().panel_hidden_at.lock().unwrap() = Some(Instant::now()); }
    if label == "ahora" { *app.state::<Shared>().ahora_hidden_at.lock().unwrap() = Some(Instant::now()); }
}

fn set_hud(app: &AppHandle, s: Option<&str>) {
    let shared = app.state::<Shared>();
    let mut p = shared.presence.lock().unwrap();
    // «Pensando» se mantiene aunque cierres la barra: la respuesta sigue llegando.
    if s.is_none() && p.hud.as_deref() == Some("thinking") { return; }
    p.hud = s.map(String::from);
}

/// Abre la aplicación de escritorio (ui/app.html) en la pantalla que toque: «/#/tickets/<id>», «#/avisos»...
fn open_app(app: &AppHandle, path: &str) {
    let hash = path.trim_start_matches('/');
    let hash = if hash.starts_with('#') { hash.to_string() } else if hash.is_empty() { String::new() } else { format!("#/{hash}") };
    let w = match app.get_webview_window("main") {
        Some(w) => w,
        None => {
            let url = format!("app.html{hash}");
            let Ok(w) = WebviewWindowBuilder::new(app, "main", WebviewUrl::App(url.into()))
                .title("Teamit")
                .inner_size(1360.0, 860.0)
                .min_inner_size(980.0, 620.0)
                .decorations(false)
                .center()
                .visible(false)
                .build() else { return };
            // En pantallas pequeñas (o con mucho zoom de Windows) no cabe: se ajusta al hueco libre, sin tapar la barra de tareas.
            if let Ok(Some(m)) = w.current_monitor() {
                let k = m.scale_factor();
                let area = m.work_area();
                let (aw, ah) = (area.size.width as f64 / k, area.size.height as f64 / k);
                let (ww, wh) = (1360f64.min(aw * 0.94).max(980f64.min(aw)), 860f64.min(ah * 0.92).max(620f64.min(ah)));
                let _ = w.set_size(tauri::LogicalSize::new(ww, wh));
                let _ = w.set_position(tauri::LogicalPosition::new(area.position.x as f64 / k + (aw - ww) / 2.0, area.position.y as f64 / k + (ah - wh) / 2.0));
            }
            let _ = w.set_shadow(true); // sombra y esquinas redondeadas de Windows 11, sin la barra de título de Windows
            let _ = w.show();
            let _ = w.set_focus();
            return;
        }
    };
    if !hash.is_empty() { let _ = w.eval(&format!("window.appOpen && window.appOpen({:?})", hash)); }
    let _ = w.show();
    let _ = w.unminimize();
    let _ = w.set_focus();
}

/// Solo pantallas de la aplicación («/», «#/avisos», «/#/tickets/<id>»): lo que llega de fuera con «--abrir» no puede
/// meter otra cosa en la ventana.
fn clean_open_path(path: &str) -> String {
    let ok = path.len() <= 200 && path.chars().all(|c| c.is_ascii_alphanumeric() || "/#_-".contains(c));
    if ok && !path.is_empty() { path.to_string() } else { "/".into() }
}

/// Teamit.exe (o un segundo arranque con «--abrir») pide la ventana de la aplicación: se abre aquí, nunca la web.
#[cfg(windows)]
fn open_requests(app: AppHandle) {
    let Some(ev) = win::open_event() else { return };
    std::thread::spawn(move || {
        while win::wait_event(ev) {
            let path = clean_open_path(&win::take_open_path().unwrap_or_default());
            hide(&app, "hud");
            hide(&app, "panel");
            let a = app.clone();
            std::thread::spawn(move || open_app(&a, &path));
        }
    });
}

/// Copia de seguridad de toda la base de datos (solo administración), guardada en Descargas.
fn save_backup_file(base: &str, token: &str) -> Result<String, String> {
    let agent = ureq::AgentBuilder::new().timeout_connect(Duration::from_secs(3)).timeout(Duration::from_secs(600)).build();
    let res = match agent.get(&format!("{base}/api/backup")).set("x-teamit-desktop", token).call() {
        Ok(r) => r,
        Err(ureq::Error::Status(_, r)) => {
            let v: Value = r.into_json().unwrap_or(Value::Null);
            return Err(v["error"].as_str().unwrap_or("Teamit no ha dado la copia").to_string());
        }
        Err(_) => return Err("No hay conexión con Teamit. ¿Está abierto?".into()),
    };
    let name = res.header("content-disposition")
        .and_then(|h| h.split("filename=\"").nth(1))
        .and_then(|s| s.split('"').next())
        .filter(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)))
        .unwrap_or("teamit-copia.db")
        .to_string();
    let dir = std::env::var("USERPROFILE").map(|p| std::path::Path::new(&p).join("Downloads")).ok().filter(|d| d.is_dir())
        .unwrap_or_else(|| prefs_path().parent().map(|p| p.to_path_buf()).unwrap_or_default());
    let file = dir.join(name);
    let mut out = std::fs::File::create(&file).map_err(|e| format!("No se puede guardar en {}: {e}", dir.display()))?;
    if let Err(e) = std::io::copy(&mut res.into_reader(), &mut out) {
        drop(out);
        let _ = std::fs::remove_file(&file);
        return Err(format!("La descarga se ha cortado: {e}"));
    }
    Ok(file.display().to_string())
}

/* ---------- Cambios en vivo ---------- */

/// Escucha /api/stream y avisa a todas las pantallas («teamit-change») cuando algo cambia en Teamit. Se reconecta sola.
fn stream_loop(app: AppHandle) {
    std::thread::spawn(move || loop {
        let (base, token) = creds(&app);
        let agent = ureq::AgentBuilder::new().timeout_connect(Duration::from_secs(3)).build();
        if let Ok(r) = agent.get(&format!("{base}/api/stream")).set("x-teamit-desktop", &token).call() {
            use std::io::BufRead;
            let reader = std::io::BufReader::new(r.into_reader());
            for line in reader.lines() {
                let Ok(line) = line else { break };
                if line.starts_with("event: change") || line.starts_with("event:change") {
                    let _ = app.emit("teamit-change", ());
                    // También la bandeja: la mano y la tira no esperan a la siguiente vuelta.
                    let a = app.clone();
                    std::thread::spawn(move || poll(&a));
                }
            }
        }
        std::thread::sleep(Duration::from_secs(3));
    });
}

/* ---------- Voz ---------- */

/// Abre la barra y se pone a escuchar (la palabra de activación o Ctrl+Alt+Espacio).
fn listen_now(app: &AppHandle) {
    if !app.get_webview_window("hud").is_some_and(|w| w.is_visible().unwrap_or(false)) { hide(app, "panel"); show_hud(app); }
    if let Some(w) = app.get_webview_window("hud") { let _ = w.eval("window.voiceListen && window.voiceListen(true)"); }
}

/// Mantiene viva la escucha de «Oye Teamit» mientras esté encendida y no estés dictando.
#[cfg(windows)]
fn wake_loop(app: AppHandle) {
    std::thread::spawn(move || {
        let mut current: Option<voice::Wake> = None;
        let mut retry_at: Option<Instant> = None;
        loop {
            std::thread::sleep(Duration::from_millis(400));
            let s = app.state::<Shared>();
            let want = s.wake_on.load(Ordering::Relaxed) && !s.dictating.load(Ordering::Relaxed);
            if s.wake_reset.swap(false, Ordering::Relaxed) { current = None; }
            if !want { current = None; continue; }
            if current.is_some() || retry_at.is_some_and(|t| t.elapsed() < Duration::from_secs(30)) { continue; }
            let (a1, a2) = (app.clone(), app.clone());
            match voice::start_wake(
                move || { let a = a1.clone(); let _ = a1.run_on_main_thread(move || listen_now(&a)); },
                move || a2.state::<Shared>().wake_reset.store(true, Ordering::Relaxed),
            ) {
                Ok(w) => { current = Some(w); retry_at = None; s.voice_error.lock().unwrap().clear(); }
                Err(e) => { *s.voice_error.lock().unwrap() = e; retry_at = Some(Instant::now()); }
            }
        }
    });
}

/// Dicta una frase: { text } o { error }.
#[tauri::command]
async fn voice_listen(app: AppHandle) -> Value {
    #[cfg(windows)]
    {
        app.state::<Shared>().dictating.store(true, Ordering::Relaxed);
        std::thread::sleep(Duration::from_millis(450)); // que la escucha de la palabra suelte el micrófono
        let r = tauri::async_runtime::spawn_blocking(voice::listen_once).await.unwrap_or_else(|_| Err("Fallo interno al dictar".into()));
        app.state::<Shared>().dictating.store(false, Ordering::Relaxed);
        match r { Ok(t) => json!({ "text": t }), Err(e) => json!({ "error": e }) }
    }
    #[cfg(not(windows))]
    { let _ = app; json!({ "error": "La voz solo está disponible en Windows" }) }
}

/// La página está grabando con el micrófono (voz con ElevenLabs): la escucha de «Oye Teamit» lo suelta mientras tanto.
#[tauri::command]
fn voice_busy(app: AppHandle, on: bool) {
    app.state::<Shared>().dictating.store(on, Ordering::Relaxed);
}

#[tauri::command]
fn voice_status(app: AppHandle) -> Value {
    let s = app.state::<Shared>();
    json!({ "wake": s.wake_on.load(Ordering::Relaxed), "error": s.voice_error.lock().unwrap().clone() })
}

/* ---------- Mi tiempo ---------- */

const TRACK_EVERY: Duration = Duration::from_secs(15);
const TRACK_FLUSH: Duration = Duration::from_secs(30); // «Ahora» en la tira va como mucho medio minuto por detrás
const TRACK_KEEP: usize = 2880; // si Teamit no responde, se guardan hasta 12 horas de muestras y se mandan al volver

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Lo que no se registra nunca (lista de cada persona en «Mi tiempo»): se mira aquí mismo, antes de guardar nada.
fn private(app: &str, title: &str, ignore: &[String]) -> bool {
    let hay = format!("{} {}", app.to_lowercase(), title.to_lowercase());
    ignore.iter().any(|p| !p.is_empty() && hay.contains(p.as_str()))
}

fn load_ignore(base: &str, token: &str) -> Option<Vec<String>> {
    let (status, v) = http(base, token, "GET", "/api/time/settings", None);
    if status != 200 { return None; }
    Some(v["ignore"].as_array()?.iter().filter_map(|x| x.as_str().map(|s| s.to_lowercase())).collect())
}

/// Cada 15 s, la ventana activa; cada 2 minutos (o en cuanto vuelva la conexión), el lote a Teamit. En pausa no se mira nada.
fn track_loop(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last_flush = Instant::now();
        let mut ignore: Option<Vec<String>> = None;
        let mut ignore_at = Instant::now();
        loop {
            std::thread::sleep(TRACK_EVERY);
            let (base, token) = creds(&app);
            if ignore.is_none() || ignore_at.elapsed() > Duration::from_secs(600) {
                if let Some(list) = load_ignore(&base, &token) { ignore = Some(list); }
                ignore_at = Instant::now();
            }
            let on = app.state::<Shared>().tracking.load(Ordering::Relaxed);
            #[cfg(windows)]
            if on {
                let (exe, title, idle, locked) = win::activity();
                let at = now_ms();
                // Hasta saber qué no se registra, no se guarda ningún título.
                let hide = ignore.as_ref().map_or(true, |l| private(&exe, &title, l));
                let sample = if hide && !locked { json!({ "at": at, "private": true, "idle_ms": idle }) }
                    else { json!({ "at": at, "app": exe, "title": title, "idle_ms": idle, "locked": locked }) };
                app.state::<Shared>().track_buf.lock().unwrap().push(sample);
                *app.state::<Shared>().track_last.lock().unwrap() = Some(at);
            }
            if last_flush.elapsed() >= TRACK_FLUSH || !on {
                flush_samples(&app, &base, &token);
                last_flush = Instant::now();
            }
        }
    });
}

/// Manda a Teamit las muestras pendientes, en trozos de 400 y por orden. Si no llegan, se quedan para la próxima vez.
fn flush_samples(app: &AppHandle, base: &str, token: &str) {
    let s = app.state::<Shared>();
    let mut buf = s.track_buf.lock().unwrap();
    while !buf.is_empty() {
        let n = buf.len().min(400);
        let body = json!({ "samples": &buf[..n], "interval_ms": TRACK_EVERY.as_millis() as u64 });
        let (status, _) = http(base, token, "POST", "/api/time/samples", Some(&body));
        // Lo que Teamit rechaza por mal formado no se reintenta; sin conexión o sin sesión, se guarda para después.
        if status == 200 || ((400..500).contains(&status) && status != 401 && status != 429) { buf.drain(..n); } else { break; }
    }
    if buf.len() > TRACK_KEEP { let extra = buf.len() - TRACK_KEEP; buf.drain(..extra); }
}

fn set_tracking(app: &AppHandle, on: bool) {
    let s = app.state::<Shared>();
    s.tracking.store(on, Ordering::Relaxed);
    save_pref("seguimiento", on);
    if let Some(item) = s.track_item.lock().unwrap().as_ref() { let _ = item.set_checked(!on); };
}

/// Mi tiempo: { available, paused, last_at }. Con `paused`, primero lo cambia («Pausar seguimiento»).
#[tauri::command]
fn time_tracking(app: AppHandle, paused: Option<bool>, flush: Option<bool>) -> Value {
    if let Some(p) = paused { set_tracking(&app, !p); }
    // Antes de enseñar «Ahora»: que Teamit tenga ya lo último.
    if flush == Some(true) { let (base, token) = creds(&app); flush_samples(&app, &base, &token); }
    let s = app.state::<Shared>();
    let last = *s.track_last.lock().unwrap();
    json!({ "available": cfg!(windows), "paused": !s.tracking.load(Ordering::Relaxed), "last_at": last })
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
        let width = match label.as_str() { "hud" => HUD_W, "hand" => HAND_W, "ahora" => AHORA_W, _ => PANEL_W };
        let _ = w.set_size(LogicalSize::new(width, height.clamp(60.0, 900.0)));
    }
    if label == "hand" { place_hand(&app); }
    if label == "ahora" { place_ahora(&app, Some(height.clamp(60.0, 900.0))); }
}

/// Lo que la mano tiene que enseñarte, con todos sus datos, y cuántas cosas te esperan en total.
#[tauri::command]
fn hand_data(app: AppHandle) -> Value {
    let s = app.state::<Shared>();
    let inbox = s.inbox.lock().unwrap();
    let hand = s.hand.lock().unwrap();
    let all = inbox["items"].as_array().cloned().unwrap_or_default();
    let items: Vec<Value> = hand.iter().filter_map(|k| all.iter().find(|i| i["key"] == k.as_str()).cloned()).collect();
    json!({ "items": items, "waiting": inbox["counts"]["waiting"] })
}

/// Ya lo has visto: sale de la mano (sigue contado en la tira hasta que lo resuelvas). Sin key, se recoge todo.
#[tauri::command]
fn hand_done(app: AppHandle, key: Option<String>) {
    let s = app.state::<Shared>();
    let mut hand = s.hand.lock().unwrap();
    match key { Some(k) => hand.retain(|x| *x != k), None => hand.clear() }
}

/// La mano ya está dibujada y medida: ahora sube, sin quitarte el foco.
#[tauri::command]
fn hand_reveal(app: AppHandle) {
    let Some(w) = app.get_webview_window("hand") else { return };
    place_hand(&app);
    #[cfg(windows)]
    if let Ok(h) = w.hwnd() { win::show_quiet(h.0 as _); win::keep_on_top(h.0 as _); }
    #[cfg(not(windows))]
    let _ = w.show();
}

/// Para escribir una respuesta, la mano sí recibe el teclado; al terminar lo devuelve.
#[tauri::command]
fn hand_focus(app: AppHandle, on: bool) {
    let Some(w) = app.get_webview_window("hand") else { return };
    #[cfg(windows)]
    if let Ok(h) = w.hwnd() { win::activatable(h.0 as _, on); }
    if on { let _ = w.set_focus(); }
}

/// Acabas de actuar: vuelve a mirar la bandeja ya, sin esperar a la siguiente vuelta.
#[tauri::command]
async fn refresh_inbox(app: AppHandle) {
    let _ = tauri::async_runtime::spawn_blocking(move || poll(&app)).await;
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
    let s = app.state::<Shared>();
    let (counts, running) = {
        let inbox = s.inbox.lock().unwrap();
        (inbox["counts"].clone(), inbox["running"].as_array().map_or(0, Vec::len))
    };
    let quiet = *s.quiet.lock().unwrap();
    let tracking = if !cfg!(windows) { "off" } else if s.tracking.load(Ordering::Relaxed) { "on" } else { "paused" };
    json!({ "state": state, "label": label_of(&state), "detail": detail, "light": light, "counts": counts, "running": running, "quiet": quiet, "tracking": tracking })
}

#[tauri::command]
fn show_surface(app: AppHandle, name: String) {
    match name.as_str() {
        "hud" => toggle_hud(&app),
        "panel" => toggle_panel(&app),
        "hand" => show_all(&app),
        "ahora" => toggle_ahora(&app),
        _ => {}
    }
}

/// Botones de la ventana de la aplicación (no tiene la barra de título de Windows).
#[tauri::command]
fn win_ctl(app: AppHandle, action: String) {
    let Some(w) = app.get_webview_window("main") else { return };
    match action.as_str() {
        "min" => { let _ = w.minimize(); }
        "max" => { if w.is_maximized().unwrap_or(false) { let _ = w.unmaximize(); } else { let _ = w.maximize(); } }
        "close" => { let _ = w.hide(); } // la presencia sigue; se vuelve a abrir desde la bandeja
        _ => {}
    }
}

/// Abre un enlace de fuera (web, Teams, correo) con Windows. Solo esquemas conocidos.
#[tauri::command]
fn open_url(url: String) -> bool {
    let ok = ["https://", "http://", "mailto:", "msteams:", "ms-outlook:"].iter().any(|p| url.to_ascii_lowercase().starts_with(p)) && url.len() < 4000;
    if !ok { return false; }
    #[cfg(windows)]
    { win::open_url(&url) }
    #[cfg(not(windows))]
    { false }
}

/// Descarga la copia de seguridad y la enseña en el Explorador. Sin pasar por la versión web.
#[tauri::command]
async fn save_backup(app: AppHandle) -> Value {
    let (base, token) = creds(&app);
    let r = tauri::async_runtime::spawn_blocking(move || save_backup_file(&base, &token))
        .await
        .unwrap_or_else(|_| Err("Fallo interno de Teamit de escritorio".into()));
    match r {
        Ok(path) => {
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                let _ = std::process::Command::new("explorer.exe").raw_arg(format!("/select,\"{path}\"")).spawn();
            }
            json!({ "path": path })
        }
        Err(e) => json!({ "error": e }),
    }
}

/// La tira dice cuánto ocupa su contenido (píxeles lógicos) para que su ventana se ajuste a él.
#[tauri::command]
fn strip_want(app: AppHandle, width: f64) {
    if !width.is_finite() { return; }
    *app.state::<Shared>().strip_want.lock().unwrap() = width.clamp(200.0, 1200.0);
}

#[tauri::command]
fn open_teamit(app: AppHandle, path: Option<String>) {
    hide(&app, "hud");
    hide(&app, "panel");
    // En Windows, crear una ventana dentro de un comando síncrono se queda bloqueado: se hace desde otro hilo.
    let path = path.unwrap_or_else(|| "/".into());
    std::thread::spawn(move || open_app(&app, &path));
}

/* ---------- Arranque ---------- */

fn main() {
    // «--abrir[=<pantalla>]»: abrir la ventana de la aplicación al arrancar. Si ya hay una copia en marcha, se le pasa a
    // ella y esta se va (así Teamit.exe, el menú Inicio o un segundo doble clic siempre llevan a la aplicación).
    let open_at = std::env::args().find_map(|a| {
        if a == "--abrir" { Some("/".to_string()) } else { a.strip_prefix("--abrir=").map(clean_open_path) }
    });
    #[cfg(windows)]
    if win::already_running() {
        if let Some(path) = &open_at { win::request_open(path); }
        return;
    }
    let supervised = std::env::args().any(|a| a == "--supervised");
    let app = tauri::Builder::default()
        .manage(Shared {
            base: base_url(),
            token: std::env::var("TEAMIT_LOCAL_TOKEN").unwrap_or_default(),
            presence: Mutex::new(Presence::default()),
            panel_hidden_at: Mutex::new(None),
            window_title: Mutex::new(String::new()),
            strip_on: Mutex::new(pref("tira", true)),
            quiet: Mutex::new(pref("no_molestar", false)),
            inbox: Mutex::new(json!({})),
            seen: Mutex::new(None),
            hand: Mutex::new(vec![]),
            strip_at: Mutex::new(None),
            strip_want: Mutex::new(STRIP_W),
            raised_at: Mutex::new(None),
            wake_on: AtomicBool::new(pref("palabra", false)),
            dictating: AtomicBool::new(false),
            wake_reset: AtomicBool::new(false),
            voice_error: Mutex::new(String::new()),
            tracking: AtomicBool::new(pref("seguimiento", true)),
            track_last: Mutex::new(None),
            track_item: Mutex::new(None),
            track_buf: Mutex::new(Vec::new()),
            ahora_hidden_at: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            api, hud_state, hide_window, fit, hud_context, strip_info, strip_want, show_surface, open_teamit,
            hand_data, hand_done, hand_reveal, hand_focus, refresh_inbox, voice_listen, voice_status, voice_busy, win_ctl, open_url, save_backup, time_tracking
        ])
        // Micrófono sin preguntar cada vez, pero solo para nuestras propias pantallas (todas cargan páginas del programa, nunca
        // webs de fuera: los enlaces se abren con Windows). Reproducir audio sin gesto, para leer las respuestas cortas.
        .on_permission_request(|wv, kind| match (wv.label(), kind) {
            ("hud" | "panel" | "main", PermissionKind::Microphone | PermissionKind::Autoplay) => PermissionResponse::Allow,
            _ => PermissionResponse::Default,
        })
        .on_window_event(|win, ev| {
            if let WindowEvent::CloseRequested { api, .. } = ev {
                if win.label() == "main" { api.prevent_close(); let _ = win.hide(); return; }
            }
            // La barra y el panel se van solos en cuanto pasas a otra cosa; la mano se queda, pero devuelve el teclado.
            if let WindowEvent::Focused(false) = ev {
                let l = win.label();
                if l == "hud" || l == "panel" || l == "ahora" { hide(win.app_handle(), l) }
                #[cfg(windows)]
                if l == "hand" { if let Ok(h) = win.hwnd() { win::activatable(h.0 as _, false); } }
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();

            let hud_key = Shortcut::new(Some(Modifiers::CONTROL), Code::Space);
            let panel_key = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space);
            let voice_key = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::Space);
            handle.plugin(
                tauri_plugin_global_shortcut::Builder::new()
                    .with_handler(move |app, sc, ev| {
                        if ev.state() != ShortcutState::Pressed { return; }
                        if sc == &hud_key { toggle_hud(app) } else if sc == &panel_key { toggle_panel(app) } else if sc == &voice_key { listen_now(app) }
                    })
                    .build(),
            )?;
            if let Err(e) = handle.global_shortcut().register(hud_key) { eprintln!("No se pudo usar Ctrl+Espacio: {e}"); }
            if let Err(e) = handle.global_shortcut().register(panel_key) { eprintln!("No se pudo usar Ctrl+Mayús+Espacio: {e}"); }
            if let Err(e) = handle.global_shortcut().register(voice_key) { eprintln!("No se pudo usar Ctrl+Alt+Espacio: {e}"); }

            let m_hud = MenuItem::with_id(app, "hud", "Barra flotante\tCtrl+Espacio", true, None::<&str>)?;
            let m_panel = MenuItem::with_id(app, "panel", "Misiones\tCtrl+Mayús+Espacio", true, None::<&str>)?;
            let m_app = MenuItem::with_id(app, "app", "Abrir Teamit", true, None::<&str>)?;
            let m_wait = MenuItem::with_id(app, "waiting", "Lo que te espera", true, None::<&str>)?;
            let strip_on = *app.state::<Shared>().strip_on.lock().unwrap();
            let m_strip = CheckMenuItem::with_id(app, "strip", "Tira en la barra de tareas", true, strip_on, None::<&str>)?;
            let quiet_on = *app.state::<Shared>().quiet.lock().unwrap();
            let m_quiet = CheckMenuItem::with_id(app, "quiet", "No molestar (solo lo urgente)", true, quiet_on, None::<&str>)?;
            let m_voice = MenuItem::with_id(app, "voice", "Hablar\tCtrl+Alt+Espacio", true, None::<&str>)?;
            let wake_on = app.state::<Shared>().wake_on.load(Ordering::Relaxed);
            let m_wake = CheckMenuItem::with_id(app, "wake", "Escuchar «Oye Teamit»", cfg!(windows), wake_on, None::<&str>)?;
            let track_paused = !app.state::<Shared>().tracking.load(Ordering::Relaxed);
            let m_track = CheckMenuItem::with_id(app, "track", "Pausar seguimiento del tiempo", cfg!(windows), track_paused, None::<&str>)?;
            *app.state::<Shared>().track_item.lock().unwrap() = Some(m_track.clone());
            let m_time = MenuItem::with_id(app, "time", "Mi tiempo", true, None::<&str>)?;
            // Con Teamit.exe detrás, sus opciones (arranque, actualizaciones, registro, salir) se abren desde aquí.
            let m_quit = if supervised {
                MenuItem::with_id(app, "options", "Más opciones de Teamit…", true, None::<&str>)?
            } else {
                MenuItem::with_id(app, "quit", "Salir", true, None::<&str>)?
            };
            let sep = PredefinedMenuItem::separator(app)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let menu = Menu::with_items(app, &[&m_wait, &m_hud, &m_voice, &m_panel, &m_app, &m_time, &sep, &m_strip, &m_quiet, &m_wake, &m_track, &sep2, &m_quit])?;

            let strip_item = m_strip.clone();
            let quiet_item = m_quiet.clone();
            let wake_item = m_wake.clone();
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
                        save_pref("tira", on);
                        let _ = strip_item.set_checked(on);
                    }
                    "quiet" => {
                        let on = {
                            let s = app.state::<Shared>();
                            let mut v = s.quiet.lock().unwrap();
                            *v = !*v;
                            *v
                        };
                        save_pref("no_molestar", on);
                        let _ = quiet_item.set_checked(on);
                    }
                    "waiting" => show_all(app),
                    "voice" => listen_now(app),
                    "wake" => {
                        let s = app.state::<Shared>();
                        let on = !s.wake_on.load(Ordering::Relaxed);
                        s.wake_on.store(on, Ordering::Relaxed);
                        save_pref("palabra", on);
                        let _ = wake_item.set_checked(on);
                    }
                    "track" => { let on = app.state::<Shared>().tracking.load(Ordering::Relaxed); set_tracking(app, !on); }
                    "time" => open_app(app, "/tiempo"),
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
            #[cfg(windows)]
            open_requests(handle.clone());
            if let Some(path) = open_at {
                let h = handle.clone();
                std::thread::spawn(move || open_app(&h, &path));
            }
            watch_loop(handle.clone());
            stream_loop(handle.clone());
            pulse_loop(handle.clone());
            track_loop(handle.clone());
            #[cfg(windows)]
            wake_loop(handle.clone());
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
