// Voz: dictado de una frase y palabra de activación («Oye Teamit»), con el reconocimiento de voz de Windows.
// - Dictar: una sola frase, cuando tú lo pides (botón del micrófono o Ctrl+Alt+Espacio). Usa el dictado de Windows, que
//   necesita tener activado «Reconocimiento de voz en línea» en Configuración > Privacidad > Voz.
// - Palabra de activación: una gramática cerrada con unas pocas frases, que funciona sin conexión. Solo escucha si la
//   enciendes en el menú; mientras escucha, Windows enseña que el micrófono está en uso.
// Lo que Teamit dice en voz alta lo hace la propia página (síntesis de voz del navegador, con las voces de Windows).

use windows::core::{Ref, HSTRING};
use windows::Foundation::{TimeSpan, TypedEventHandler};
use windows::Globalization::Language;
use windows::Media::SpeechRecognition::{
    SpeechContinuousRecognitionCompletedEventArgs, SpeechContinuousRecognitionResultGeneratedEventArgs, SpeechContinuousRecognitionSession,
    SpeechRecognitionConfidence, SpeechRecognitionListConstraint, SpeechRecognitionResultStatus, SpeechRecognizer,
};
use windows_collections::IIterable;

const WAKE: [&str; 6] = ["oye teamit", "hola teamit", "oye timit", "hola timit", "oye team it", "teamit escucha"];
const SEC: i64 = 10_000_000; // TimeSpan va en unidades de 100 ns

fn recognizer() -> Result<SpeechRecognizer, String> {
    // Español si está instalado; si no, el idioma de voz del sistema.
    let es = Language::CreateLanguage(&HSTRING::from("es-ES")).ok();
    if let Some(l) = es {
        if let Ok(r) = SpeechRecognizer::Create(&l) { return Ok(r); }
    }
    SpeechRecognizer::new().map_err(|e| explain(e.code().0, "No hay reconocimiento de voz en este Windows"))
}

/// Mensajes que se entienden para los errores típicos del reconocimiento de Windows.
fn explain(code: i32, fallback: &str) -> String {
    match code as u32 {
        0x80045509 => "Para dictar, activa «Reconocimiento de voz en línea» en Configuración de Windows > Privacidad y seguridad > Voz.".into(),
        0x80070005 => "Windows no deja usar el micrófono: actívalo en Configuración > Privacidad y seguridad > Micrófono (también para las aplicaciones de escritorio).".into(),
        0x8004503A | 0x800455A0 => "No se encuentra un micrófono.".into(),
        _ => format!("{fallback} (código 0x{:08X}).", code as u32),
    }
}

fn status_text(s: SpeechRecognitionResultStatus) -> String {
    match s {
        SpeechRecognitionResultStatus::Success => String::new(),
        SpeechRecognitionResultStatus::TimeoutExceeded => "No te he oído. Prueba otra vez.".into(),
        SpeechRecognitionResultStatus::MicrophoneUnavailable => "No hay micrófono disponible.".into(),
        SpeechRecognitionResultStatus::NetworkFailure => "El dictado de Windows necesita conexión a internet.".into(),
        SpeechRecognitionResultStatus::UserCanceled => "Cancelado.".into(),
        SpeechRecognitionResultStatus::TopicLanguageNotSupported | SpeechRecognitionResultStatus::GrammarLanguageMismatch =>
            "El idioma de voz de Windows no admite dictado. Instala el paquete de voz de español en Configuración > Hora e idioma > Voz.".into(),
        _ => "No ha podido ser.".into(),
    }
}

/// Dicta una frase y devuelve el texto.
pub fn listen_once() -> Result<String, String> {
    let rec = recognizer()?;
    let wrap = |e: windows::core::Error| explain(e.code().0, "No se pudo dictar");
    if let Ok(t) = rec.Timeouts() {
        let _ = t.SetInitialSilenceTimeout(TimeSpan { Duration: 6 * SEC });
        let _ = t.SetEndSilenceTimeout(TimeSpan { Duration: SEC + SEC / 4 });
    }
    let compiled = rec.CompileConstraintsAsync().and_then(|o| o.join()).map_err(wrap)?;
    let st = compiled.Status().map_err(wrap)?;
    if st != SpeechRecognitionResultStatus::Success { return Err(status_text(st)); }
    let r = rec.RecognizeAsync().and_then(|o| o.join()).map_err(wrap)?;
    let st = r.Status().map_err(wrap)?;
    if st != SpeechRecognitionResultStatus::Success { return Err(status_text(st)); }
    let text = r.Text().map_err(wrap)?.to_string();
    if text.trim().is_empty() { return Err("No te he oído. Prueba otra vez.".into()); }
    Ok(text)
}

/// Escucha continua de la palabra de activación. Al soltarlo, deja de escuchar.
pub struct Wake {
    _rec: SpeechRecognizer,
    session: SpeechContinuousRecognitionSession,
}

impl Drop for Wake {
    fn drop(&mut self) {
        if let Ok(op) = self.session.CancelAsync() { let _ = op.join(); }
    }
}

/// Empieza a escuchar. `on_wake` se llama cuando oye la frase; `on_end` si la escucha se corta sola (para volver a empezar).
pub fn start_wake<W, E>(on_wake: W, on_end: E) -> Result<Wake, String>
where
    W: Fn() + Send + 'static,
    E: Fn() + Send + 'static,
{
    let rec = recognizer()?;
    let wrap = |e: windows::core::Error| explain(e.code().0, "No se pudo escuchar");
    let phrases: Vec<HSTRING> = WAKE.iter().map(|p| HSTRING::from(*p)).collect();
    let list = SpeechRecognitionListConstraint::CreateWithTag(&IIterable::from(phrases), &HSTRING::from("wake")).map_err(wrap)?;
    rec.Constraints().and_then(|c| c.Append(&list)).map_err(wrap)?;
    let compiled = rec.CompileConstraintsAsync().and_then(|o| o.join()).map_err(wrap)?;
    let st = compiled.Status().map_err(wrap)?;
    if st != SpeechRecognitionResultStatus::Success { return Err(status_text(st)); }
    let session = rec.ContinuousRecognitionSession().map_err(wrap)?;
    let _ = session.SetAutoStopSilenceTimeout(TimeSpan { Duration: 24 * 3600 * SEC });
    session.ResultGenerated(&TypedEventHandler::new(move |_: Ref<SpeechContinuousRecognitionSession>, a: Ref<SpeechContinuousRecognitionResultGeneratedEventArgs>| {
        if let Ok(args) = a.ok() {
            let r = args.Result()?;
            let c = r.Confidence()?;
            if c == SpeechRecognitionConfidence::High || c == SpeechRecognitionConfidence::Medium { on_wake(); }
        }
        Ok(())
    })).map_err(wrap)?;
    session.Completed(&TypedEventHandler::new(move |_: Ref<SpeechContinuousRecognitionSession>, _: Ref<SpeechContinuousRecognitionCompletedEventArgs>| {
        on_end();
        Ok(())
    })).map_err(wrap)?;
    session.StartAsync().and_then(|o| o.join()).map_err(wrap)?;
    Ok(Wake { _rec: rec, session })
}
