// Dónde empiezan los iconos centrados de la barra de tareas (Windows 11), para que la tira ocupe todo el hueco libre de la
// izquierda sin pisarlos. Se pregunta con UI Automation por el botón Inicio, que es el primero del grupo centrado.
// Solo lee la posición de ese botón: nada del contenido de la barra ni de otras ventanas.

use windows::core::{w, BSTR};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation, TreeScope_Descendants, UIA_AutomationIdPropertyId};
use windows::Win32::UI::WindowsAndMessaging::FindWindowW;

pub struct Probe {
    ua: IUIAutomation,
}

impl Probe {
    /// Se crea en el hilo que la va a usar (la tira), que queda dentro de COM.
    pub fn new() -> Option<Self> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok().map(|ua| Probe { ua })
        }
    }

    /// Borde izquierdo (píxeles físicos) del botón Inicio, o None si no se encuentra.
    pub fn start_left(&self) -> Option<i32> {
        unsafe {
            let tray = FindWindowW(w!("Shell_TrayWnd"), None).ok()?;
            let root = self.ua.ElementFromHandle(tray).ok()?;
            let id = VARIANT::from(BSTR::from("StartButton"));
            let cond = self.ua.CreatePropertyCondition(UIA_AutomationIdPropertyId, &id).ok()?;
            let el = root.FindFirst(TreeScope_Descendants, &cond).ok()?;
            let r = el.CurrentBoundingRectangle().ok()?;
            if r.right > r.left { Some(r.left) } else { None }
        }
    }
}
