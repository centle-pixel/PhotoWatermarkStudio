using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("萨传修图水印助手")]
[assembly: AssemblyDescription("PhotoWatermarkStudio 5.1 (SII LAB M-5.1) - 桌面与移动端 Snapseed 风格硬件加速修图与自适应水印工坊")]
[assembly: AssemblyCompany("SII Media · Surrey International Institute, DUFE")]
[assembly: AssemblyProduct("PhotoWatermarkStudio 5.1 (SII LAB M-5.1)")]
[assembly: AssemblyVersion("5.1.0.0")]
[assembly: AssemblyFileVersion("5.1.0.0")]

namespace SiiPhotoStudioM5
{
    internal static class WinNative
    {
        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll")]
        public static extern int GetWindowTextLength(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        public static void EnableHiDpi()
        {
            try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { }
            try { SetProcessDPIAware(); } catch { }
        }

        public static void StyleDarkTitleBar(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return;
            try
            {
                int useDark = 1;
                DwmSetWindowAttribute(hwnd, 20, ref useDark, sizeof(int));
            }
            catch { }
            try
            {
                // COLORREF is 0x00BBGGRR for #1d1b18 -> B=0x18, G=0x1B, R=0x1D
                int captionColor = 0x00181B1D;
                DwmSetWindowAttribute(hwnd, 35, ref captionColor, sizeof(int));
                int textColor = 0x00ECE7DF;
                DwmSetWindowAttribute(hwnd, 36, ref textColor, sizeof(int));
            }
            catch { }
        }

        public static IntPtr FindAppWindow()
        {
            IntPtr found = IntPtr.Zero;
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (!IsWindowVisible(hWnd)) return true;
                int len = GetWindowTextLength(hWnd);
                if (len <= 0) return true;
                StringBuilder sb = new StringBuilder(len + 1);
                GetWindowText(hWnd, sb, sb.Capacity);
                string title = sb.ToString();
                if (title.IndexOf("SII LAB M-5", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    title.IndexOf("PhotoWatermarkStudio 5", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    found = hWnd;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            return found;
        }
    }

    internal sealed class EmbeddedServer : IDisposable
    {
        private readonly Dictionary<string, byte[]> resources = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);
        private TcpListener listener;
        private Thread acceptThread;
        private volatile bool stopping;
        private volatile bool clientConnected;
        private long lastPingTicks = DateTime.UtcNow.Ticks;
        private long byeAtTicks = 0;

        public int Port { get; private set; }
        public int ResourceCount { get { return resources.Count; } }
        public bool ClientConnected { get { return clientConnected; } }

        public DateTime LastPing
        {
            get { return new DateTime(Interlocked.Read(ref lastPingTicks), DateTimeKind.Utc); }
        }

        public DateTime? ByeAt
        {
            get
            {
                long t = Interlocked.Read(ref byeAtTicks);
                if (t == 0) return null;
                return new DateTime(t, DateTimeKind.Utc);
            }
        }

        public EmbeddedServer()
        {
            LoadEmbeddedResources();
        }

        private void LoadEmbeddedResources()
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            string[] names = asm.GetManifestResourceNames();
            foreach (string rawName in names)
            {
                using (Stream s = asm.GetManifestResourceStream(rawName))
                {
                    if (s == null) continue;
                    using (MemoryStream ms = new MemoryStream())
                    {
                        s.CopyTo(ms);
                        string norm = rawName.Replace('\\', '/').TrimStart('/');
                        resources[norm] = ms.ToArray();
                    }
                }
            }
        }

        public void Start(bool useStablePort)
        {
            if (useStablePort)
            {
                for (int p = 15050; p <= 15055; p++)
                {
                    try
                    {
                        TcpListener tryL = new TcpListener(IPAddress.Loopback, p);
                        tryL.Start();
                        listener = tryL;
                        Port = p;
                        break;
                    }
                    catch { }
                }
            }

            if (listener == null)
            {
                listener = new TcpListener(IPAddress.Loopback, 0);
                listener.Start();
                Port = ((IPEndPoint)listener.LocalEndpoint).Port;
            }

            stopping = false;
            acceptThread = new Thread(AcceptLoop);
            acceptThread.IsBackground = true;
            acceptThread.Start();
        }

        private void AcceptLoop()
        {
            while (!stopping)
            {
                try
                {
                    TcpClient client = listener.AcceptTcpClient();
                    ThreadPool.QueueUserWorkItem(delegate { HandleClient(client); });
                }
                catch
                {
                    if (stopping) break;
                }
            }
        }

        private void HandleClient(TcpClient client)
        {
            try
            {
                client.ReceiveTimeout = 8000;
                client.SendTimeout = 12000;
                using (NetworkStream ns = client.GetStream())
                {
                    string reqLine = ReadAsciiLine(ns, 4096);
                    if (string.IsNullOrEmpty(reqLine)) return;

                    // Drain request headers cleanly
                    string h;
                    int headerCount = 0;
                    while (headerCount < 128 && (h = ReadAsciiLine(ns, 8192)) != null && h.Length > 0)
                    {
                        headerCount++;
                    }

                    string[] parts = reqLine.Split(' ');
                    if (parts.Length < 2)
                    {
                        WriteResponse(ns, 400, "Bad Request", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("Bad Request"), "no-store", false);
                        return;
                    }

                    string method = parts[0].ToUpperInvariant();
                    string target = parts[1];
                    int qIdx = target.IndexOf('?');
                    if (qIdx >= 0) target = target.Substring(0, qIdx);
                    int hashIdx = target.IndexOf('#');
                    if (hashIdx >= 0) target = target.Substring(0, hashIdx);
                    target = Uri.UnescapeDataString(target);

                    bool isHead = (method == "HEAD");
                    if (method != "GET" && method != "HEAD" && method != "POST")
                    {
                        WriteResponse(ns, 405, "Method Not Allowed", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("Method Not Allowed"), "no-store", isHead);
                        return;
                    }

                    if (string.Equals(target, "/__ping", StringComparison.OrdinalIgnoreCase))
                    {
                        clientConnected = true;
                        Interlocked.Exchange(ref lastPingTicks, DateTime.UtcNow.Ticks);
                        Interlocked.Exchange(ref byeAtTicks, 0);
                        WriteResponse(ns, 204, "No Content", "text/plain", new byte[0], "no-store", true);
                        return;
                    }

                    if (string.Equals(target, "/__bye", StringComparison.OrdinalIgnoreCase))
                    {
                        Interlocked.Exchange(ref byeAtTicks, DateTime.UtcNow.Ticks);
                        WriteResponse(ns, 204, "No Content", "text/plain", new byte[0], "no-store", true);
                        return;
                    }

                    string key = target.TrimStart('/').Replace('\\', '/');
                    if (string.IsNullOrEmpty(key)) key = "index.html";

                    byte[] data;
                    if (!resources.TryGetValue(key, out data))
                    {
                        WriteResponse(ns, 404, "Not Found", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("Not Found: " + key), "no-store", isHead);
                        return;
                    }

                    string mime = GetMimeType(key);
                    string cacheControl = IsStaticMedia(key) ? "public, max-age=86400" : "no-cache";
                    WriteResponse(ns, 200, "OK", mime, data, cacheControl, isHead);
                }
            }
            catch { }
            finally
            {
                try { client.Close(); } catch { }
            }
        }

        private static string ReadAsciiLine(NetworkStream ns, int maxLen)
        {
            List<byte> buf = new List<byte>(128);
            while (buf.Count < maxLen)
            {
                int b = ns.ReadByte();
                if (b == -1) return buf.Count == 0 ? null : Encoding.ASCII.GetString(buf.ToArray());
                if (b == '\n')
                {
                    if (buf.Count > 0 && buf[buf.Count - 1] == '\r') buf.RemoveAt(buf.Count - 1);
                    return Encoding.ASCII.GetString(buf.ToArray());
                }
                buf.Add((byte)b);
            }
            return Encoding.ASCII.GetString(buf.ToArray());
        }

        private static void WriteResponse(NetworkStream ns, int code, string reason, string mime, byte[] body, string cacheControl, bool headOnly)
        {
            StringBuilder sb = new StringBuilder();
            sb.AppendFormat("HTTP/1.1 {0} {1}\r\n", code, reason);
            sb.AppendFormat("Content-Type: {0}\r\n", mime);
            sb.AppendFormat("Content-Length: {0}\r\n", body.Length);
            sb.AppendFormat("Cache-Control: {0}\r\n", cacheControl);
            sb.Append("X-Content-Type-Options: nosniff\r\n");
            sb.Append("Connection: close\r\n\r\n");
            byte[] headerBytes = Encoding.ASCII.GetBytes(sb.ToString());
            ns.Write(headerBytes, 0, headerBytes.Length);
            if (!headOnly && body.Length > 0)
            {
                ns.Write(body, 0, body.Length);
            }
            ns.Flush();
        }

        private static bool IsStaticMedia(string path)
        {
            string ext = Path.GetExtension(path).ToLowerInvariant();
            return ext == ".png" || ext == ".jpg" || ext == ".jpeg" || ext == ".webp" || ext == ".svg" || ext == ".ico";
        }

        private static string GetMimeType(string path)
        {
            string ext = Path.GetExtension(path).ToLowerInvariant();
            switch (ext)
            {
                case ".html": return "text/html; charset=utf-8";
                case ".css": return "text/css; charset=utf-8";
                case ".js": return "application/javascript; charset=utf-8";
                case ".json": return "application/json; charset=utf-8";
                case ".png": return "image/png";
                case ".jpg":
                case ".jpeg": return "image/jpeg";
                case ".webp": return "image/webp";
                case ".svg": return "image/svg+xml";
                case ".ico": return "image/x-icon";
                default: return "application/octet-stream";
            }
        }

        public void Dispose()
        {
            stopping = true;
            try { if (listener != null) listener.Stop(); } catch { }
        }
    }

    internal static class Program
    {
        private static Process LaunchBrowserApp(string url)
        {
            string[] candidates = new string[]
            {
                @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Google\Chrome\Application\chrome.exe",
                @"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
            };

            string browser = null;
            foreach (string c in candidates)
            {
                if (File.Exists(c)) { browser = c; break; }
            }

            if (browser != null)
            {
                string profileDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "SiiPhotoStudio_M5_Profile");
                try { Directory.CreateDirectory(profileDir); } catch { }

                string extraFlags = browser.IndexOf("msedge", StringComparison.OrdinalIgnoreCase) >= 0
                    ? " --disable-features=msEdgeSidebarV2"
                    : "";
                string args = string.Format(
                    "--app=\"{0}\" --window-size=1440,900 --user-data-dir=\"{1}\" --no-first-run{2}",
                    url, profileDir, extraFlags);

                ProcessStartInfo psi = new ProcessStartInfo(browser, args);
                psi.UseShellExecute = false;
                Process proc = Process.Start(psi);

                ThreadPool.QueueUserWorkItem(delegate
                {
                    for (int i = 0; i < 30; i++)
                    {
                        Thread.Sleep(200);
                        IntPtr hw = WinNative.FindAppWindow();
                        if (hw != IntPtr.Zero)
                        {
                            WinNative.StyleDarkTitleBar(hw);
                            WinNative.ShowWindow(hw, 9);
                            WinNative.SetForegroundWindow(hw);
                            break;
                        }
                    }
                });
                return proc;
            }

            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            return null;
        }

        private static string HttpProbe(int port, string path, out int statusCode, out string contentType, out int bodyLen)
        {
            statusCode = 0;
            contentType = "";
            bodyLen = 0;
            using (TcpClient c = new TcpClient("127.0.0.1", port))
            {
                c.ReceiveTimeout = 5000;
                c.SendTimeout = 5000;
                using (NetworkStream ns = c.GetStream())
                {
                    byte[] req = Encoding.ASCII.GetBytes(
                        string.Format("GET {0} HTTP/1.1\r\nHost: 127.0.0.1:{1}\r\nConnection: close\r\n\r\n", path, port));
                    ns.Write(req, 0, req.Length);
                    ns.Flush();
                    using (MemoryStream ms = new MemoryStream())
                    {
                        byte[] buf = new byte[8192];
                        int n;
                        while ((n = ns.Read(buf, 0, buf.Length)) > 0) ms.Write(buf, 0, n);
                        byte[] all = ms.ToArray();
                        int sep = -1;
                        for (int i = 0; i <= all.Length - 4; i++)
                        {
                            if (all[i] == '\r' && all[i + 1] == '\n' && all[i + 2] == '\r' && all[i + 3] == '\n')
                            {
                                sep = i;
                                break;
                            }
                        }
                        if (sep < 0) return "Missing HTTP header terminator";
                        string head = Encoding.ASCII.GetString(all, 0, sep);
                        bodyLen = all.Length - (sep + 4);
                        string[] lines = head.Split(new string[] { "\r\n" }, StringSplitOptions.None);
                        if (lines.Length == 0) return "Empty HTTP response";
                        string[] stParts = lines[0].Split(' ');
                        if (stParts.Length >= 2) int.TryParse(stParts[1], out statusCode);
                        foreach (string line in lines)
                        {
                            if (line.StartsWith("Content-Type:", StringComparison.OrdinalIgnoreCase))
                            {
                                contentType = line.Substring(13).Trim();
                                break;
                            }
                        }
                        return null;
                    }
                }
            }
        }

        private static int RunSelfTest(string outFile)
        {
            StringBuilder log = new StringBuilder();
            try
            {
                using (EmbeddedServer srv = new EmbeddedServer())
                {
                    srv.Start(false);
                    if (srv.ResourceCount != 30)
                    {
                        throw new Exception("Expected 30 embedded resources, got " + srv.ResourceCount);
                    }

                    string[][] checks = new string[][]
                    {
                        new string[] { "/", "200", "text/html" },
                        new string[] { "/src/css/theme_v5.css?v=5.1.0", "200", "text/css" },
                        new string[] { "/src/css/mobile_v5.css?v=5.1.0", "200", "text/css" },
                        new string[] { "/src/js/main.js?v=5.1.0", "200", "javascript" },
                        new string[] { "/src/js/mobile.js?v=5.1.0", "200", "javascript" },
                        new string[] { "/sw.js", "200", "javascript" },
                        new string[] { "/assets/watermarks/clean_wm_white.png", "200", "image/png" },
                        new string[] { "/assets/icons/apple-touch-icon.png", "200", "image/png" },
                        new string[] { "/assets/demo/auditorium.jpg", "200", "image/jpeg" },
                        new string[] { "/__ping", "204", "text/plain" }
                    };

                    foreach (string[] chk in checks)
                    {
                        int code;
                        string ct;
                        int len;
                        string err = HttpProbe(srv.Port, chk[0], out code, out ct, out len);
                        if (err != null) throw new Exception(chk[0] + " probe error: " + err);
                        int expectCode = int.Parse(chk[1]);
                        if (code != expectCode) throw new Exception(chk[0] + " expected " + expectCode + ", got " + code);
                        if (ct.IndexOf(chk[2], StringComparison.OrdinalIgnoreCase) < 0)
                            throw new Exception(chk[0] + " unexpected Content-Type: " + ct);
                        if (expectCode == 200 && len <= 0) throw new Exception(chk[0] + " returned empty body");
                        log.AppendFormat("CHECK_OK {0} -> {1} ({2}, {3}B)\r\n", chk[0], code, ct, len);
                    }

                    log.AppendFormat("SELFTEST_OK resources={0} port={1}\r\n", srv.ResourceCount, srv.Port);
                }

                string msg = log.ToString();
                if (!string.IsNullOrEmpty(outFile)) File.WriteAllText(outFile, msg, Encoding.UTF8);
                try { Console.Write(msg); } catch { }
                return 0;
            }
            catch (Exception ex)
            {
                string msg = log.ToString() + "SELFTEST_ERR: " + ex.Message + "\r\n";
                if (!string.IsNullOrEmpty(outFile))
                {
                    try { File.WriteAllText(outFile, msg, Encoding.UTF8); } catch { }
                }
                try { Console.Write(msg); } catch { }
                return 1;
            }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            WinNative.EnableHiDpi();

            if (args != null && args.Length >= 1 && string.Equals(args[0], "--selftest", StringComparison.OrdinalIgnoreCase))
            {
                string outFile = args.Length >= 2 ? args[1] : null;
                return RunSelfTest(outFile);
            }

            bool createdNew;
            using (Mutex singleInst = new Mutex(true, "SiiPhotoStudio_M5_SingleInstance", out createdNew))
            {
                if (!createdNew)
                {
                    IntPtr existing = WinNative.FindAppWindow();
                    if (existing != IntPtr.Zero)
                    {
                        WinNative.ShowWindow(existing, 9);
                        WinNative.SetForegroundWindow(existing);
                    }
                    else
                    {
                        MessageBox.Show("萨传修图水印助手 M-5.0 已在运行中。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }
                    return 0;
                }

                try
                {
                    using (EmbeddedServer srv = new EmbeddedServer())
                    {
                        srv.Start(true);
                        string url = string.Format("http://127.0.0.1:{0}/?desktop=1", srv.Port);
                        Process browserProc = LaunchBrowserApp(url);

                        DateTime startUtc = DateTime.UtcNow;
                        bool fallbackOpened = false;
                        while (true)
                        {
                            Thread.Sleep(400);
                            DateTime now = DateTime.UtcNow;

                            // Clean close after pagehide beacon (2.5s grace period survives F5 reload)
                            DateTime? bye = srv.ByeAt;
                            if (bye.HasValue && (now - bye.Value).TotalSeconds > 2.5)
                            {
                                break;
                            }

                            // Heartbeat timeout if window was terminated forcibly
                            if (srv.ClientConnected && (now - srv.LastPing).TotalSeconds > 18.0)
                            {
                                break;
                            }

                            // Fallback to default browser if app-mode process exited before connecting
                            if (!srv.ClientConnected)
                            {
                                double sinceStart = (now - startUtc).TotalSeconds;
                                if (browserProc != null && browserProc.HasExited && !fallbackOpened && sinceStart > 2.5)
                                {
                                    fallbackOpened = true;
                                    try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
                                }
                                if (sinceStart > 45.0)
                                {
                                    break;
                                }
                            }
                        }
                    }
                    return 0;
                }
                catch (Exception ex)
                {
                    MessageBox.Show("启动失败：" + ex.Message, "萨传修图水印助手 M-5.0", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }
            }
        }
    }
}
