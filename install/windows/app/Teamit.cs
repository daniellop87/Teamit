// Teamit para Windows: el programa que la persona ve y abre.
//
//  - Arranca el servidor de Teamit (Node, incluido en la instalación) sin ventanas, guarda su registro y lo reinicia si se cae.
//  - Arranca Teamit de escritorio (escritorio\TeamitEscritorio.exe), que es la ventana de Teamit, y lo vuelve a abrir si se cae.
//  - Abrir Teamit (este programa otra vez, el menú Inicio, el icono, un aviso) siempre enseña la ventana de Teamit de
//    escritorio: si no está en marcha se arranca, y si ya lo está se le pide con «--abrir». Nunca la versión web antigua; solo
//    la primera vez se abre en el navegador la página de bienvenida para crear la cuenta.
//  - Pone un icono junto al reloj con su menú (solo se ve si Teamit de escritorio no está en marcha) y avisa de lo que
//    espera una decisión.
//  - Solo puede haber uno en marcha: abrirlo otra vez enseña la ventana.
//
// Se compila con el compilador que trae Windows (.NET Framework 4, C# 5): nada de sintaxis moderna.
// Lo hace install\windows\app\construir.ps1.
//
// Opciones:  --background  arranca sin abrir la ventana (inicio con Windows)
//            --quit        pide a la copia en marcha que se cierre y espera a que lo haga (lo usa el instalador)
//
// Teamit de escritorio (ventana de Teamit, presencia, barra flotante y misiones) lo arranca y lo cierra este programa.
// Mientras está en marcha (lo haya arrancado este programa o no), su punto de presencia sustituye a este icono y su menú
// abre las opciones de aquí.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Teamit")]
[assembly: AssemblyProduct("Teamit")]
[assembly: AssemblyDescription("Tu equipo de IT formado por agentes de IA")]
[assembly: AssemblyCompany("Teamit")]

namespace Teamit
{
    internal static class Program
    {
        internal const string MutexName = "TeamitAppMutex";
        internal const string OpenEventName = "TeamitAppOpen";
        internal const string QuitEventName = "TeamitAppQuit";
        internal const string MenuEventName = "TeamitAppMenu"; // lo manda Teamit de escritorio para enseñar este menú
        internal const string DesktopMutexName = "TeamitEscritorioMutex"; // lo tiene cada copia de Teamit de escritorio en marcha

        [STAThread]
        private static int Main(string[] args)
        {
            bool background = HasArg(args, "--background");
            if (HasArg(args, "--quit")) return QuitRunning();

            bool created;
            using (Mutex mutex = new Mutex(true, MutexName, out created))
            {
                if (!created)
                {
                    // Ya hay un Teamit en marcha: se le pide que enseñe la ventana.
                    if (!background) Signal(OpenEventName);
                    return 0;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                try { ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072; } catch (Exception) { }
                // Detrás de un proxy de empresa que pide la cuenta de Windows, las versiones nuevas también se comprueban y descargan.
                try { IWebProxy wp = WebRequest.DefaultWebProxy; if (wp != null) wp.Credentials = CredentialCache.DefaultCredentials; } catch (Exception) { }
                TrayApp app;
                try
                {
                    app = new TrayApp(background);
                }
                catch (Exception e)
                {
                    MessageBox.Show("Teamit no ha podido arrancar:\n\n" + e.Message, "Teamit", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 2;
                }
                Application.Run(app);
                GC.KeepAlive(mutex);
                return 0;
            }
        }

        private static bool HasArg(string[] args, string name)
        {
            foreach (string a in args) if (string.Equals(a, name, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        private static bool Signal(string eventName)
        {
            try
            {
                using (EventWaitHandle ev = EventWaitHandle.OpenExisting(eventName)) { ev.Set(); }
                return true;
            }
            catch (Exception) { return false; }
        }

        private static bool Running()
        {
            try
            {
                using (Mutex m = Mutex.OpenExisting(MutexName)) { }
                return true;
            }
            catch (Exception) { return false; }
        }

        // Devuelve 0 cuando ya no queda ninguna copia en marcha, 1 si no se ha cerrado a tiempo.
        private static int QuitRunning()
        {
            if (!Running()) return 0;
            Signal(QuitEventName);
            for (int i = 0; i < 150; i++)
            {
                if (!Running()) return 0;
                Thread.Sleep(200);
            }
            return 1;
        }
    }

    internal sealed class TrayApp : ApplicationContext
    {
        private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string PrefsKey = @"Software\Teamit";
        private const string Repo = "daniellop87/Teamit";
        private const int RestartCode = 75;
        private const int PortBusyCode = 76;

        private readonly string exePath;
        private readonly string home;
        private readonly string logFile;
        private readonly string nodeExe;
        private readonly string indexJs;
        private readonly string setupToken;
        private readonly string localToken;
        private int port;
        private readonly Version version;

        private readonly Control ui = new Control();
        private readonly NotifyIcon tray = new NotifyIcon();
        private readonly ToolStripMenuItem statusItem = new ToolStripMenuItem();
        private readonly ToolStripMenuItem autostartItem = new ToolStripMenuItem("Iniciar con Windows");
        private readonly ToolStripMenuItem autoUpdateItem = new ToolStripMenuItem("Avisar de versiones nuevas");
        private readonly ToolStripMenuItem desktopItem = new ToolStripMenuItem("Presencia y barra flotante (Ctrl+Espacio)");
        private readonly System.Windows.Forms.Timer balloonHide = new System.Windows.Forms.Timer();
        private readonly List<DateTime> desktopCrashes = new List<DateTime>();
        private readonly string desktopExe;
        private Process desktop;
        private readonly System.Windows.Forms.Timer pollTimer = new System.Windows.Forms.Timer();
        private readonly System.Windows.Forms.Timer retryTimer = new System.Windows.Forms.Timer();
        private readonly System.Windows.Forms.Timer desktopTimer = new System.Windows.Forms.Timer();
        private readonly object logLock = new object();
        private readonly List<DateTime> crashes = new List<DateTime>();
        private readonly EventWaitHandle openEvent;
        private readonly EventWaitHandle quitEvent;
        private readonly EventWaitHandle menuEvent;

        private Process node;
        private volatile bool quitting;
        private bool stopped;
        private string stopReason = "";
        private bool opening;
        private bool watchingSetup;
        private bool checkingUpdate;
        private int lastNotices = -1;
        private int lastUrgent = -1;
        private int lastDecisions = -1;
        private string balloonAction = "open";
        private string pendingUpdateUrl;
        private string pendingUpdateDigest;
        private string pendingUpdateVersion;
        private DateTime lastUpdateCheck = DateTime.MinValue;

        public TrayApp(bool background)
        {
            exePath = Application.ExecutablePath;
            string exeDir = Path.GetDirectoryName(exePath);
            nodeExe = Path.Combine(exeDir, "node", "node.exe");
            indexJs = Path.Combine(exeDir, "app", "src", "index.js");
            desktopExe = Path.Combine(exeDir, "escritorio", "TeamitEscritorio.exe");
            if (!File.Exists(nodeExe) || !File.Exists(indexJs))
                throw new FileNotFoundException("La instalación está incompleta (falta " + (File.Exists(nodeExe) ? indexJs : nodeExe) + "). Vuelve a instalar Teamit.");

            string customHome = Environment.GetEnvironmentVariable("TEAMIT_HOME");
            home = string.IsNullOrEmpty(customHome)
                ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Teamit")
                : Path.GetFullPath(customHome);
            Directory.CreateDirectory(Path.Combine(home, "data"));
            Directory.CreateDirectory(Path.Combine(home, "logs"));
            Directory.CreateDirectory(Path.Combine(home, "trabajo"));
            logFile = Path.Combine(home, "logs", "teamit.log");

            port = ReadPort();
            string givenSetup = Environment.GetEnvironmentVariable("TEAMIT_SETUP_TOKEN");
            setupToken = string.IsNullOrEmpty(givenSetup) ? RandomToken() : givenSetup;
            localToken = RandomToken();
            Version v = Assembly.GetExecutingAssembly().GetName().Version;
            version = new Version(v.Major, v.Minor, Math.Max(v.Build, 0));

            IntPtr forceHandle = ui.Handle; // el control vive en el hilo de la interfaz: sirve para volver a él desde otros hilos
            GC.KeepAlive(forceHandle);

            openEvent = new EventWaitHandle(false, EventResetMode.AutoReset, Program.OpenEventName);
            quitEvent = new EventWaitHandle(false, EventResetMode.AutoReset, Program.QuitEventName);
            menuEvent = new EventWaitHandle(false, EventResetMode.AutoReset, Program.MenuEventName);
            Thread waiter = new Thread(WaitForSignals);
            waiter.IsBackground = true;
            waiter.Start();

            BuildTray();
            Log("[lanzador] Teamit " + version + " · datos en " + home + " · puerto " + port);
            StartNode();

            pollTimer.Interval = 30000;
            pollTimer.Tick += delegate { PollSummary(); MaybeCheckUpdates(); };
            pollTimer.Start();
            retryTimer.Tick += delegate { retryTimer.Stop(); if (!quitting && node == null && !stopped) StartNode(); };
            balloonHide.Interval = 12000;
            balloonHide.Tick += delegate { balloonHide.Stop(); if (DesktopRunning()) tray.Visible = false; };
            // También nota una copia del escritorio que no ha arrancado este programa (abierta a mano) y cuándo se cierra.
            desktopTimer.Interval = 5000;
            desktopTimer.Tick += delegate { SyncTray(); };
            desktopTimer.Start();
            // Sus ventanas cargan páginas del servidor: se abre cuando ya responde.
            ThreadPool.QueueUserWorkItem(delegate { if (WaitReady(120) != null) Post(delegate { StartDesktop(); }); });

            if (!background) OpenWindow();
        }

        // ------------------------------------------------------------------ icono y menú

        private void BuildTray()
        {
            Icon icon;
            try { icon = Icon.ExtractAssociatedIcon(exePath); } catch (Exception) { icon = SystemIcons.Application; }
            tray.Icon = icon;
            tray.Text = "Teamit";

            ContextMenuStrip menu = new ContextMenuStrip();
            ToolStripMenuItem open = new ToolStripMenuItem("Abrir Teamit");
            open.Font = new Font(open.Font, FontStyle.Bold);
            open.Click += delegate { OpenWindow(); };
            statusItem.Enabled = false;

            autostartItem.Click += delegate { SetAutostart(!IsAutostart()); };
            autoUpdateItem.Click += delegate { SetPref("AvisarVersiones", !GetPref("AvisarVersiones", true)); };
            desktopItem.Click += delegate
            {
                bool on = !GetPref("Escritorio", true);
                SetPref("Escritorio", on);
                if (on) { desktopCrashes.Clear(); StartDesktop(); } else StopDesktop();
            };

            ToolStripMenuItem update = new ToolStripMenuItem("Buscar actualizaciones…");
            update.Click += delegate { CheckUpdates(true); };
            ToolStripMenuItem log = new ToolStripMenuItem("Ver el registro");
            log.Click += delegate { Shell("notepad.exe", Quote(logFile)); };
            ToolStripMenuItem folder = new ToolStripMenuItem("Abrir la carpeta de datos");
            folder.Click += delegate { Shell("explorer.exe", Quote(home)); };
            ToolStripMenuItem restart = new ToolStripMenuItem("Reiniciar Teamit");
            restart.Click += delegate { RestartNode(); };
            ToolStripMenuItem quit = new ToolStripMenuItem("Salir");
            quit.Click += delegate
            {
                DialogResult r = MessageBox.Show("Si sales, los agentes dejan de trabajar y las vigilancias se paran hasta que vuelvas a abrir Teamit.\n\n¿Salir?", "Teamit", MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2);
                if (r == DialogResult.Yes) Quit();
            };

            menu.Items.Add(open);
            menu.Items.Add(statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(desktopItem);
            menu.Items.Add(autostartItem);
            menu.Items.Add(autoUpdateItem);
            menu.Items.Add(update);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(log);
            menu.Items.Add(folder);
            menu.Items.Add(restart);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(quit);
            menu.Opening += delegate
            {
                autostartItem.Checked = IsAutostart();
                autoUpdateItem.Checked = GetPref("AvisarVersiones", true);
                desktopItem.Checked = GetPref("Escritorio", true) && File.Exists(desktopExe);
                desktopItem.Enabled = File.Exists(desktopExe);
                statusItem.Text = "Teamit " + version + " · " + (stopped ? "detenido" : node == null ? "arrancando…" : "en marcha");
            };
            tray.ContextMenuStrip = menu;
            tray.MouseClick += delegate(object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) OpenWindow(); };
            tray.BalloonTipClicked += delegate
            {
                if (balloonAction == "update") InstallUpdate();
                else if (balloonAction == "repair") Shell("https://github.com/" + Repo + "/releases/latest", "");
                else OpenWindow();
            };
            tray.Visible = true;
        }

        private void Balloon(string title, string text, string action)
        {
            balloonAction = action;
            // Con Teamit de escritorio este icono está oculto: aparece un momento para el aviso y se vuelve a ir.
            if (!tray.Visible && !quitting) { tray.Visible = true; balloonHide.Stop(); balloonHide.Start(); }
            try { tray.ShowBalloonTip(8000, title, text, ToolTipIcon.Info); } catch (Exception) { }
        }

        private void SetTooltip(string text)
        {
            // Windows no admite más de 63 caracteres en el texto del icono.
            try { tray.Text = text.Length > 63 ? text.Substring(0, 63) : text; } catch (Exception) { }
        }

        // ------------------------------------------------------------------ el servidor

        private void StartNode()
        {
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = nodeExe;
            psi.Arguments = "--no-warnings " + Quote(indexJs);
            psi.WorkingDirectory = home;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardInput = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;
            // El puerto no se le impone: el servidor lo saca del mismo sitio que ReadPort (variable PORT, ajustes guardados o 3000),
            // y así se puede cambiar desde los ajustes. Se vuelve a leer en cada arranque por si ha cambiado.
            port = ReadPort();
            // El servidor hereda el entorno de este proceso. Se prepara aquí (y no con las EnvironmentVariables de ProcessStartInfo, que fallan si el
            // entorno trae la misma variable con distintas mayúsculas, p. ej. «Path» y «PATH»).
            try
            {
                Environment.SetEnvironmentVariable("HOST", "127.0.0.1");
                Environment.SetEnvironmentVariable("TEAMIT_SUPERVISED", "1");
                Environment.SetEnvironmentVariable("TEAMIT_SETUP_TOKEN", setupToken);
                Environment.SetEnvironmentVariable("TEAMIT_LOCAL_TOKEN", localToken);
                if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("TEAMIT_WORKDIR")))
                    Environment.SetEnvironmentVariable("TEAMIT_WORKDIR", Path.Combine(home, "trabajo"));
                // Si Claude Code o Git se instalaron con Teamit ya abierto, este proceso tiene la ruta de programas de entonces:
                // se vuelve a leer de Windows en cada arranque del servidor (también al elegir «Reiniciar Teamit»).
                string path = FreshPath();
                if (path != null) Environment.SetEnvironmentVariable("PATH", path);
                // Claude Code en Windows trabaja con Git Bash. Si no lo encuentra por la ruta, se le indica dónde está.
                if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("CLAUDE_CODE_GIT_BASH_PATH")))
                {
                    string bash = FindGitBash();
                    if (bash != null) Environment.SetEnvironmentVariable("CLAUDE_CODE_GIT_BASH_PATH", bash);
                }
            }
            catch (Exception e) { Log("[lanzador] preparando el entorno: " + e.Message); }

            Process p = new Process();
            p.StartInfo = psi;
            p.EnableRaisingEvents = true;
            p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Log(e.Data); };
            p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Log(e.Data); };
            p.Exited += delegate
            {
                int code = -1;
                try { code = p.ExitCode; } catch (Exception) { }
                Post(delegate { OnNodeExited(p, code); });
            };
            try
            {
                p.Start();
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
                node = p;
                stopped = false;
                SetTooltip("Teamit");
            }
            catch (Exception e)
            {
                Stop("No se ha podido arrancar el servidor de Teamit: " + e.Message);
            }
        }

        // Ruta de programas actual según Windows (sistema + usuario), más lo que este proceso tenía y Windows no.
        private static string FreshPath()
        {
            List<string> parts = new List<string>();
            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            string[] sources = new string[] {
                Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.Machine),
                Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.User),
                Environment.GetEnvironmentVariable("PATH"),
            };
            foreach (string src in sources)
            {
                if (string.IsNullOrEmpty(src)) continue;
                foreach (string raw in src.Split(';'))
                {
                    string d = Environment.ExpandEnvironmentVariables(raw.Trim());
                    if (d.Length > 0 && seen.Add(d.TrimEnd('\\'))) parts.Add(d);
                }
            }
            return parts.Count > 0 ? string.Join(";", parts.ToArray()) : null;
        }

        // bash.exe de Git para Windows, en los sitios donde lo deja su instalador (para todos o solo para este usuario).
        private static string FindGitBash()
        {
            string[] roots = new string[] {
                Environment.GetEnvironmentVariable("ProgramFiles"),
                Environment.GetEnvironmentVariable("ProgramW6432"),
                Environment.GetEnvironmentVariable("ProgramFiles(x86)"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs"),
            };
            foreach (string r in roots)
            {
                if (string.IsNullOrEmpty(r)) continue;
                string bash = Path.Combine(r, "Git", "bin", "bash.exe");
                if (File.Exists(bash)) return bash;
            }
            return null;
        }

        // Cierra un proceso y todo lo que haya arrancado (Claude Code y sus conectores), no solo el proceso principal.
        private static void KillTree(Process p)
        {
            try
            {
                ProcessStartInfo k = new ProcessStartInfo("taskkill", "/T /F /PID " + p.Id);
                k.UseShellExecute = false;
                k.CreateNoWindow = true;
                using (Process t = Process.Start(k)) { t.WaitForExit(10000); }
            }
            catch (Exception) { }
            try { if (!p.HasExited) p.Kill(); } catch (Exception) { }
        }

        private void OnNodeExited(Process p, int code)
        {
            if (p != node) return;
            node = null;
            if (quitting) return;
            Log("[lanzador] el servidor ha terminado con código " + code);
            if (code == RestartCode) { StartNode(); return; }
            if (code == PortBusyCode)
            {
                Stop("El puerto " + port + " ya lo usa otro programa (¿una instalación anterior de Teamit?). Ciérralo y elige «Reiniciar Teamit» en este menú.");
                return;
            }
            DateTime now = DateTime.UtcNow;
            crashes.Add(now);
            crashes.RemoveAll(delegate(DateTime t) { return (now - t).TotalSeconds > 120; });
            if (crashes.Count >= 5)
            {
                Stop("Teamit se ha cerrado varias veces seguidas. Mira el registro (clic derecho en el icono → Ver el registro).");
                return;
            }
            retryTimer.Interval = 3000;
            retryTimer.Start();
        }

        private void Stop(string reason)
        {
            stopped = true;
            stopReason = reason;
            Log("[lanzador] " + reason);
            SetTooltip("Teamit · detenido");
            Balloon("Teamit no está funcionando", reason, "open");
        }

        private void RestartNode()
        {
            crashes.Clear();
            Process p = node;
            if (p == null) { stopped = false; StartNode(); return; }
            try { p.StandardInput.WriteLine("reiniciar"); p.StandardInput.Flush(); } catch (Exception) { }
        }

        private void Quit()
        {
            if (quitting) return;
            quitting = true;
            pollTimer.Stop();
            retryTimer.Stop();
            balloonHide.Stop();
            desktopTimer.Stop();
            KillDesktop();
            tray.Visible = false;
            Process p = node;
            node = null;
            if (p != null)
            {
                // Apagado ordenado: el servidor cierra lo que tiene en marcha. Si no responde, se le obliga.
                try { p.StandardInput.WriteLine("salir"); p.StandardInput.Flush(); } catch (Exception) { }
                bool exited = false;
                try { exited = p.WaitForExit(12000); } catch (Exception) { }
                if (!exited) KillTree(p);
            }
            Log("[lanzador] Teamit cerrado");
            tray.Dispose();
            ExitThread();
        }

        // ------------------------------------------------------------------ ventana

        private void OpenWindow()
        {
            if (stopped)
            {
                MessageBox.Show(stopReason, "Teamit", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (opening) return;
            opening = true;
            ThreadPool.QueueUserWorkItem(delegate
            {
                Dictionary<string, object> health = WaitReady(90);
                Post(delegate
                {
                    opening = false;
                    if (quitting) return;
                    if (health == null)
                    {
                        if (!stopped) Balloon("Teamit está tardando en arrancar", "Vuelve a intentarlo en un momento o mira el registro desde este icono.", "open");
                        return;
                    }
                    bool setup = health.ContainsKey("setup") && true.Equals(health["setup"]);
                    string where = TakeOpenPath();
                    if (setup)
                    {
                        // Primera vez: la cuenta de administrador se crea en la página de bienvenida del servidor, con el código de
                        // un solo uso. En cuanto existe, se abre la aplicación de escritorio.
                        LaunchBrowser("http://127.0.0.1:" + port + "/" + "#instalar=" + setupToken);
                        WatchSetup();
                        return;
                    }
                    // Teamit es la aplicación de escritorio: nunca se abre la versión web antigua. Si falta o no arranca, se dice
                    // cómo arreglarlo.
                    if (OpenDesktop(where)) return;
                    Log("[lanzador] ventana: no se puede abrir (falta Teamit de escritorio o no arranca)");
                    Balloon("No se puede abrir Teamit", "Falta una parte de Teamit o no arranca. Vuelve a instalarlo (tus datos no se tocan): haz clic aquí para descargarlo.", "repair");
                });
            });
        }

        // Cuando la persona crea la cuenta en la página de bienvenida, se abre la aplicación de escritorio.
        private void WatchSetup()
        {
            if (watchingSetup) return;
            watchingSetup = true;
            ThreadPool.QueueUserWorkItem(delegate
            {
                bool done = false;
                for (int i = 0; i < 3600 && !quitting && !done; i++) // hasta dos horas
                {
                    Thread.Sleep(2000);
                    Dictionary<string, object> h = GetJson("/api/health", 2000, false);
                    done = h != null && h.ContainsKey("app") && "teamit".Equals(h["app"]) && !h.ContainsKey("setup");
                }
                Post(delegate
                {
                    watchingSetup = false;
                    if (done && !quitting) OpenWindow();
                });
            });
        }

        // Abre la ventana de Teamit de escritorio en la pantalla pedida (o la de inicio). Si no está en marcha, se arranca
        // (aunque se hubiera rendido tras varias caídas); si ya lo está, la haya arrancado este programa o no, una copia con
        // «--abrir» se lo pasa a la que está en marcha y termina. false si falta el programa o no arranca.
        private bool OpenDesktop(string where)
        {
            if (!File.Exists(desktopExe) || !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("TEAMIT_NO_DESKTOP"))) return false;
            string arg = "\"--abrir=" + (where ?? "/").Replace("\"", "") + "\"";
            if (!GetPref("Escritorio", true))
            {
                SetPref("Escritorio", true); // es la ventana de Teamit: abrirla vuelve a encenderlo
                Log("[lanzador] se vuelve a activar Teamit de escritorio para abrir su ventana");
            }
            bool ok;
            if (DesktopRunning()) ok = HandToDesktop(arg);
            else
            {
                desktopCrashes.Clear();
                ok = StartDesktop(arg);
            }
            if (ok) Log("[lanzador] ventana: Teamit de escritorio " + (where ?? "/"));
            return ok;
        }

        private bool HandToDesktop(string arg)
        {
            try
            {
                // --supervised por si la copia en marcha se cierra justo ahora: entonces esta se queda, con el código de este arranque.
                ProcessStartInfo psi = new ProcessStartInfo(desktopExe, "--supervised " + arg);
                psi.UseShellExecute = false;
                psi.WorkingDirectory = Path.GetDirectoryName(desktopExe);
                Environment.SetEnvironmentVariable("TEAMIT_URL", "http://127.0.0.1:" + port);
                AllowSetForegroundWindow(-1); // ASFW_ANY: la ventana sale delante aunque la abra otro proceso
                using (Process.Start(psi)) { }
                return true;
            }
            catch (Exception e)
            {
                Log("[lanzador] no se pudo pedir la ventana al escritorio: " + e.Message);
                return false;
            }
        }

        // Pantalla que se pide abrir («#/avisos»), dejada en el registro antes de avisar con TeamitAppOpen. La dejaba la versión
        // anterior de Teamit de escritorio; se sigue respetando y se pasa a su ventana.
        private static string TakeOpenPath()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(PrefsKey, true))
                {
                    if (k == null) return null;
                    string v = k.GetValue("AbrirEn") as string;
                    if (v != null) k.DeleteValue("AbrirEn", false);
                    return v != null && Regex.IsMatch(v, @"^#/[A-Za-z0-9/_-]*$") ? v : null;
                }
            }
            catch (Exception) { return null; }
        }

        private Dictionary<string, object> WaitReady(int seconds)
        {
            for (int i = 0; i < seconds * 2 && !quitting && !stopped; i++)
            {
                Dictionary<string, object> h = GetJson("/api/health", 2000, false);
                if (h != null && h.ContainsKey("app") && "teamit".Equals(h["app"])) return h;
                Thread.Sleep(500);
            }
            return null;
        }

        // Solo para la página de bienvenida de la primera vez (crear la cuenta): el resto de Teamit es la aplicación de escritorio.
        private void LaunchBrowser(string url)
        {
            // Para las pruebas automáticas del instalador: se anota en el registro en lugar de abrir un navegador.
            if (!string.IsNullOrEmpty(Environment.GetEnvironmentVariable("TEAMIT_NO_BROWSER")))
            {
                Log("[lanzador] ventana: " + url.Split('#')[0] + (url.Contains("#instalar=") ? " (primera vez)" : ""));
                return;
            }
            try
            {
                string browser = GetPref("VentanaPropia", true) ? FindAppBrowser() : null;
                ProcessStartInfo psi;
                if (browser != null)
                {
                    psi = new ProcessStartInfo(browser, "--app=" + url + " --window-size=1280,860");
                    psi.UseShellExecute = false;
                }
                else
                {
                    psi = new ProcessStartInfo(url);
                    psi.UseShellExecute = true;
                }
                Process.Start(psi);
            }
            catch (Exception e)
            {
                Log("[lanzador] no se pudo abrir el navegador: " + e.Message);
                MessageBox.Show("No he podido abrir el navegador. Abre esta dirección a mano:\n\nhttp://127.0.0.1:" + port + "/", "Teamit", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
        }

        // Edge viene con Windows; si no, Chrome. Los dos saben abrir una dirección como aplicación (sin barra de navegador).
        private static string FindAppBrowser()
        {
            string[] names = { "msedge.exe", "chrome.exe" };
            foreach (string name in names)
            {
                foreach (RegistryKey root in new RegistryKey[] { Registry.CurrentUser, Registry.LocalMachine })
                {
                    try
                    {
                        using (RegistryKey k = root.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\" + name))
                        {
                            string path = k == null ? null : k.GetValue(null) as string;
                            if (!string.IsNullOrEmpty(path) && File.Exists(path)) return path;
                        }
                    }
                    catch (Exception) { }
                }
            }
            string[] guesses =
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Google\Chrome\Application\chrome.exe"),
            };
            foreach (string g in guesses) if (File.Exists(g)) return g;
            return null;
        }

        [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool AllowSetForegroundWindow(int processId);

        // ------------------------------------------------------------------ avisos

        private void PollSummary()
        {
            if (quitting || stopped || node == null) return;
            ThreadPool.QueueUserWorkItem(delegate
            {
                Dictionary<string, object> s = GetJson("/api/local/summary", 3000, true);
                if (s == null) return;
                int notices = Num(s, "notices"), urgent = Num(s, "urgent");
                int decisions = Num(s, "approvals") + Num(s, "changes") + Num(s, "vms");
                Post(delegate
                {
                    if (quitting) return;
                    List<string> parts = new List<string>();
                    if (notices > 0) parts.Add(notices + (notices == 1 ? " aviso" : " avisos"));
                    if (decisions > 0) parts.Add(decisions + (decisions == 1 ? " decisión pendiente" : " decisiones pendientes"));
                    SetTooltip(parts.Count == 0 ? "Teamit" : "Teamit · " + string.Join(", ", parts.ToArray()));
                    // Solo se avisa de lo que aparece mientras Teamit está en marcha, no de lo que ya había al arrancar.
                    if (lastNotices >= 0)
                    {
                        if (urgent > lastUrgent) Balloon("Aviso urgente del IT Manager", "Hay algo que requiere tu atención. Haz clic para verlo.", "open");
                        else if (notices > lastNotices) Balloon("Teamit", (notices - lastNotices == 1 ? "El IT Manager tiene un aviso nuevo para ti." : "El IT Manager tiene avisos nuevos para ti.") + " Haz clic para verlo.", "open");
                        else if (decisions > lastDecisions) Balloon("Teamit", "El equipo espera una decisión tuya para seguir. Haz clic para verla.", "open");
                    }
                    lastNotices = notices; lastUrgent = urgent; lastDecisions = decisions;
                });
            });
        }

        private static int Num(Dictionary<string, object> d, string key)
        {
            try { return d.ContainsKey(key) ? Convert.ToInt32(d[key]) : 0; } catch (Exception) { return 0; }
        }

        // ------------------------------------------------------------------ actualizaciones

        private void MaybeCheckUpdates()
        {
            if (!GetPref("AvisarVersiones", true)) return;
            if ((DateTime.UtcNow - lastUpdateCheck).TotalHours < 24) return;
            CheckUpdates(false);
        }

        private void CheckUpdates(bool asked)
        {
            if (checkingUpdate) return;
            checkingUpdate = true;
            lastUpdateCheck = DateTime.UtcNow;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string error = null, tag = null, url = null, digest = null;
                try
                {
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create("https://api.github.com/repos/" + Repo + "/releases/latest");
                    req.UserAgent = "Teamit-App";
                    req.Accept = "application/vnd.github+json";
                    req.Timeout = 15000;
                    string body;
                    using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                    using (StreamReader r = new StreamReader(res.GetResponseStream(), Encoding.UTF8)) body = r.ReadToEnd();
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    js.MaxJsonLength = 8 * 1024 * 1024;
                    Dictionary<string, object> rel = js.DeserializeObject(body) as Dictionary<string, object>;
                    tag = rel != null && rel.ContainsKey("tag_name") ? rel["tag_name"] as string : null;
                    object[] assets = rel != null && rel.ContainsKey("assets") ? rel["assets"] as object[] : null;
                    if (assets != null)
                    {
                        foreach (object o in assets)
                        {
                            Dictionary<string, object> a = o as Dictionary<string, object>;
                            if (a == null || !"TeamitSetup.exe".Equals(a.ContainsKey("name") ? a["name"] : null)) continue;
                            url = a.ContainsKey("browser_download_url") ? a["browser_download_url"] as string : null;
                            digest = a.ContainsKey("digest") ? a["digest"] as string : null;
                        }
                    }
                }
                catch (WebException e)
                {
                    HttpWebResponse res = e.Response as HttpWebResponse;
                    error = res != null && res.StatusCode == HttpStatusCode.NotFound ? "Todavía no hay ninguna versión publicada." : "No he podido consultar las versiones publicadas (" + e.Message + ").";
                }
                catch (Exception e) { error = "No he podido consultar las versiones publicadas (" + e.Message + ")."; }

                Post(delegate
                {
                    checkingUpdate = false;
                    if (quitting) return;
                    Version latest = ParseVersion(tag);
                    bool newer = error == null && latest != null && url != null && latest > version
                        && url.StartsWith("https://github.com/" + Repo + "/releases/download/", StringComparison.OrdinalIgnoreCase);
                    if (newer)
                    {
                        pendingUpdateUrl = url; pendingUpdateDigest = digest; pendingUpdateVersion = latest.ToString();
                        if (asked) InstallUpdate();
                        else Balloon("Hay una versión nueva de Teamit", "Versión " + latest + ". Haz clic aquí para instalarla.", "update");
                    }
                    else if (asked)
                    {
                        MessageBox.Show(error ?? ("Tienes la última versión (" + version + ")."), "Teamit", MessageBoxButtons.OK, error == null ? MessageBoxIcon.Information : MessageBoxIcon.Warning);
                    }
                });
            });
        }

        private static Version ParseVersion(string tag)
        {
            if (string.IsNullOrEmpty(tag)) return null;
            Match m = Regex.Match(tag, @"^v?(\d+)\.(\d+)\.(\d+)$");
            return m.Success ? new Version(int.Parse(m.Groups[1].Value), int.Parse(m.Groups[2].Value), int.Parse(m.Groups[3].Value)) : null;
        }

        private void InstallUpdate()
        {
            string url = pendingUpdateUrl, digest = pendingUpdateDigest, ver = pendingUpdateVersion;
            if (url == null) return;
            DialogResult r = MessageBox.Show("Hay una versión nueva de Teamit (" + ver + "; tienes la " + version + ").\n\nSe descarga, se instala y Teamit vuelve a abrirse solo. Tus datos no se tocan.\n\n¿Instalarla ahora?", "Teamit", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (r != DialogResult.Yes) return;
            SetTooltip("Teamit · descargando la versión " + ver);
            ThreadPool.QueueUserWorkItem(delegate
            {
                string file = Path.Combine(Path.GetTempPath(), "TeamitSetup-" + ver + ".exe");
                string error = null;
                try
                {
                    using (WebClient wc = new WebClient())
                    {
                        wc.Headers[HttpRequestHeader.UserAgent] = "Teamit-App";
                        wc.DownloadFile(url, file);
                    }
                    if (new FileInfo(file).Length < 1024 * 1024) error = "La descarga está incompleta.";
                    else if (!string.IsNullOrEmpty(digest) && digest.StartsWith("sha256:", StringComparison.OrdinalIgnoreCase))
                    {
                        // GitHub publica la huella del fichero: si no coincide, no se ejecuta.
                        using (SHA256 sha = SHA256.Create())
                        using (FileStream fs = File.OpenRead(file))
                        {
                            string got = BitConverter.ToString(sha.ComputeHash(fs)).Replace("-", "");
                            if (!got.Equals(digest.Substring(7), StringComparison.OrdinalIgnoreCase)) error = "El fichero descargado no coincide con el publicado.";
                        }
                    }
                }
                catch (Exception e) { error = e.Message; }
                Post(delegate
                {
                    if (quitting) return;
                    if (error != null)
                    {
                        SetTooltip("Teamit");
                        MessageBox.Show("No se ha podido descargar la versión nueva: " + error + "\n\nPuedes descargarla a mano desde https://github.com/" + Repo + "/releases/latest", "Teamit", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        return;
                    }
                    try
                    {
                        Log("[lanzador] instalando la versión " + ver);
                        ProcessStartInfo psi = new ProcessStartInfo(file, "/SILENT /NORESTART /RELANZAR=1");
                        psi.UseShellExecute = true;
                        Process.Start(psi);
                        Quit();
                    }
                    catch (Exception e)
                    {
                        MessageBox.Show("No se ha podido iniciar el instalador: " + e.Message, "Teamit", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    }
                });
            });
        }

        // ------------------------------------------------------------------ utilidades

        private void WaitForSignals()
        {
            WaitHandle[] handles = { openEvent, quitEvent, menuEvent };
            while (!quitting)
            {
                int i = WaitHandle.WaitAny(handles);
                if (i == 0) Post(delegate { OpenWindow(); });
                else if (i == 2) Post(delegate { ShowMenuAtCursor(); });
                else { Post(delegate { Quit(); }); return; }
            }
        }

        private void ShowMenuAtCursor()
        {
            if (quitting || tray.ContextMenuStrip == null) return;
            try { SetForegroundWindow(ui.Handle); } catch (Exception) { }
            tray.ContextMenuStrip.Show(Cursor.Position);
        }

        // ------------------------------------------------------------------ Teamit de escritorio

        // En marcha la que arrancó este programa o cualquier otra copia (abierta a mano, o que quedó de antes): todas tienen el
        // mismo mutex. Con una en marcha no se arranca otra (se cerraría al momento y contaría como caída) y este icono no se ve.
        private bool DesktopRunning()
        {
            Process p = desktop;
            try { if (p != null && !p.HasExited) return true; } catch (Exception) { }
            try
            {
                using (Mutex m = Mutex.OpenExisting(Program.DesktopMutexName)) { }
                return true;
            }
            catch (Exception) { return false; }
        }

        // Este icono solo se ve cuando no hay Teamit de escritorio (y un momento, para enseñar un aviso).
        private void SyncTray()
        {
            if (quitting || balloonHide.Enabled) return;
            bool show = !DesktopRunning();
            if (tray.Visible != show) tray.Visible = show;
        }

        private void StartDesktop()
        {
            StartDesktop(null);
        }

        // extra: «--abrir=<pantalla>» para que abra su ventana al arrancar. true si queda en marcha.
        private bool StartDesktop(string extra)
        {
            if (quitting || DesktopRunning() || !GetPref("Escritorio", true) || !File.Exists(desktopExe)) return false;
            if (!string.IsNullOrEmpty(Environment.GetEnvironmentVariable("TEAMIT_NO_DESKTOP"))) return false;
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(desktopExe, extra == null ? "--supervised" : "--supervised " + extra);
                psi.UseShellExecute = false;
                psi.WorkingDirectory = Path.GetDirectoryName(desktopExe);
                Environment.SetEnvironmentVariable("TEAMIT_URL", "http://127.0.0.1:" + port);
                Process p = new Process();
                p.StartInfo = psi;
                p.EnableRaisingEvents = true;
                p.Exited += delegate { Post(delegate { DesktopExited(p); }); };
                p.Start();
                desktop = p;
                tray.Visible = false;
                Log("[lanzador] escritorio en marcha: presencia, barra flotante (Ctrl+Espacio) y misiones");
                return true;
            }
            catch (Exception e)
            {
                desktop = null;
                tray.Visible = true;
                Log("[lanzador] no se pudo abrir el escritorio: " + e.Message);
                return false;
            }
        }

        private void DesktopExited(Process p)
        {
            if (desktop != p) return;
            desktop = null;
            if (quitting) return;
            int code = -1;
            try { code = p.ExitCode; } catch (Exception) { }
            Log("[lanzador] el escritorio se ha cerrado (codigo " + code + ")");
            if (DesktopRunning())
            {
                // Había otra copia en marcha (abierta fuera de este programa): la nuestra se ha ido al verla. Se usa esa.
                tray.Visible = false;
                Log("[lanzador] sigue en marcha otra copia del escritorio: se usa esa");
                return;
            }
            tray.Visible = true;
            if (!GetPref("Escritorio", true)) return;
            // Si se cae, se vuelve a abrir; si se cae una y otra vez, se deja este icono y se avisa en el registro.
            DateTime now = DateTime.Now;
            desktopCrashes.RemoveAll(delegate(DateTime t) { return (now - t).TotalMinutes > 10; });
            desktopCrashes.Add(now);
            if (desktopCrashes.Count > 3) { Log("[lanzador] el escritorio se ha cerrado varias veces seguidas: se deja de abrir hasta reiniciar Teamit"); return; }
            System.Windows.Forms.Timer again = new System.Windows.Forms.Timer();
            again.Interval = 3000;
            again.Tick += delegate { again.Stop(); again.Dispose(); StartDesktop(); };
            again.Start();
        }

        private void StopDesktop()
        {
            KillDesktop();
            if (!quitting) tray.Visible = true;
        }

        private void KillDesktop()
        {
            Process p = desktop;
            desktop = null;
            if (p == null) return;
            try { if (!p.HasExited) { p.Kill(); p.WaitForExit(5000); } } catch (Exception) { }
        }

        private void Post(MethodInvoker action)
        {
            try { if (ui.IsHandleCreated && !ui.IsDisposed) ui.BeginInvoke(action); } catch (Exception) { }
        }

        private Dictionary<string, object> GetJson(string path, int timeoutMs, bool withLocalToken)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + path);
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.Proxy = null; // es este mismo equipo: nunca por el proxy del sistema
                req.KeepAlive = false;
                if (withLocalToken) req.Headers["X-Teamit-Local"] = localToken;
                using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                using (StreamReader r = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
                    return new JavaScriptSerializer().DeserializeObject(r.ReadToEnd()) as Dictionary<string, object>;
            }
            catch (Exception) { return null; }
        }

        // El puerto: variable de entorno PORT, o el guardado en los ajustes, o 3000.
        private int ReadPort()
        {
            int p;
            string env = Environment.GetEnvironmentVariable("PORT");
            if (!string.IsNullOrEmpty(env) && int.TryParse(env, out p) && p >= 1024 && p <= 65535) return p;
            try
            {
                string file = Path.Combine(home, "data", "ajustes.json");
                if (File.Exists(file))
                {
                    Match m = Regex.Match(File.ReadAllText(file), "\"port\"\\s*:\\s*(\\d{4,5})");
                    if (m.Success && int.TryParse(m.Groups[1].Value, out p) && p >= 1024 && p <= 65535) return p;
                }
            }
            catch (Exception) { }
            return 3000;
        }

        private static string RandomToken()
        {
            byte[] b = new byte[24];
            using (RandomNumberGenerator rng = RandomNumberGenerator.Create()) rng.GetBytes(b);
            return Convert.ToBase64String(b).Replace('+', '-').Replace('/', '_').TrimEnd('=');
        }

        private static string Quote(string s) { return "\"" + s + "\""; }

        private void Shell(string file, string args)
        {
            try { Process.Start(file, args); } catch (Exception e) { Log("[lanzador] " + file + ": " + e.Message); }
        }

        private void Log(string line)
        {
            lock (logLock)
            {
                try
                {
                    FileInfo f = new FileInfo(logFile);
                    if (f.Exists && f.Length > 5 * 1024 * 1024)
                    {
                        string old = logFile + ".1";
                        if (File.Exists(old)) File.Delete(old);
                        File.Move(logFile, old);
                    }
                    File.AppendAllText(logFile, "[" + DateTime.Now.ToString("s") + "] " + line + Environment.NewLine, new UTF8Encoding(false));
                }
                catch (Exception) { }
            }
        }

        private bool IsAutostart()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunKey))
                    return k != null && k.GetValue("Teamit") != null;
            }
            catch (Exception) { return false; }
        }

        private void SetAutostart(bool on)
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RunKey))
                {
                    if (on) k.SetValue("Teamit", Quote(exePath) + " --background");
                    else k.DeleteValue("Teamit", false);
                }
            }
            catch (Exception e) { Log("[lanzador] inicio con Windows: " + e.Message); }
        }

        private static bool GetPref(string name, bool fallback)
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(PrefsKey))
                {
                    object v = k == null ? null : k.GetValue(name);
                    return v == null ? fallback : Convert.ToInt32(v) != 0;
                }
            }
            catch (Exception) { return fallback; }
        }

        private static void SetPref(string name, bool value)
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.CreateSubKey(PrefsKey)) k.SetValue(name, value ? 1 : 0, RegistryValueKind.DWord);
            }
            catch (Exception) { }
        }
    }
}
