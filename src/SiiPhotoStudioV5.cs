using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("萨传修图水印助手")]
[assembly: AssemblyDescription("PhotoWatermarkStudio 5.1.1 (SII LAB M-5.1) - 桌面与移动端 Snapseed 风格硬件加速修图与自适应水印工坊")]
[assembly: AssemblyCompany("SII Media · Surrey International Institute, DUFE")]
[assembly: AssemblyProduct("PhotoWatermarkStudio 5.1.1 (SII LAB M-5.1)")]
[assembly: AssemblyVersion("5.1.2.0")]
[assembly: AssemblyFileVersion("5.1.2.0")]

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
        private static readonly HashSet<string> AllowedSaveExts = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".jpg", ".jpeg", ".png", ".webp", ".avif", ".csv"
        };
        private readonly string defaultOutDir;
        private readonly object dirLock = new object();
        private string allowedOutDir;
        private TcpListener listener;
        private Thread acceptThread;
        private volatile bool stopping;
        private volatile bool clientConnected;
        private long lastPingTicks = DateTime.UtcNow.Ticks;
        private long byeAtTicks = 0;

        public int Port { get; private set; }
        public string ApiToken { get; private set; }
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
            byte[] rnd = new byte[16];
            using (RandomNumberGenerator rng = RandomNumberGenerator.Create()) rng.GetBytes(rnd);
            ApiToken = BitConverter.ToString(rnd).Replace("-", "").ToLowerInvariant();
            defaultOutDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyPictures), "SII_LAB_成片");
            allowedOutDir = defaultOutDir;
            LoadEmbeddedResources();
        }

        private bool IsAllowedDirectory(string dir)
        {
            if (string.IsNullOrEmpty(dir) || !Path.IsPathRooted(dir)) return false;
            try
            {
                string cand = Path.GetFullPath(dir).TrimEnd('\\', '/') + "\\";
                string defFull = Path.GetFullPath(defaultOutDir).TrimEnd('\\', '/') + "\\";
                if (cand.StartsWith(defFull, StringComparison.OrdinalIgnoreCase)) return true;
                string pick;
                lock (dirLock) { pick = allowedOutDir; }
                if (!string.IsNullOrEmpty(pick))
                {
                    string pickFull = Path.GetFullPath(pick).TrimEnd('\\', '/') + "\\";
                    if (cand.StartsWith(pickFull, StringComparison.OrdinalIgnoreCase)) return true;
                }
            }
            catch { }
            return false;
        }

        private bool IsAuthorizedApi(string hdrToken, string qToken, string origin)
        {
            if (!string.Equals(hdrToken, ApiToken, StringComparison.Ordinal) &&
                !string.Equals(qToken, ApiToken, StringComparison.Ordinal))
                return false;
            if (!string.IsNullOrEmpty(origin))
            {
                string expected = "http://127.0.0.1:" + Port;
                if (!string.Equals(origin, expected, StringComparison.OrdinalIgnoreCase))
                    return false;
            }
            return true;
        }

        private static string WriteBytesAtomic(string dir, string safeName, byte[] data, bool makeUnique)
        {
            Directory.CreateDirectory(dir);
            string finalName = safeName;
            string fullPath = Path.Combine(dir, finalName);
            if (makeUnique && File.Exists(fullPath))
            {
                string stem = Path.GetFileNameWithoutExtension(safeName);
                string ext = Path.GetExtension(safeName);
                int idx = 1;
                do
                {
                    finalName = stem + "_" + idx + ext;
                    fullPath = Path.Combine(dir, finalName);
                    idx++;
                } while (File.Exists(fullPath));
            }
            string tmpPath = fullPath + "." + Process.GetCurrentProcess().Id + ".tmp";
            try
            {
                File.WriteAllBytes(tmpPath, data);
                if (File.Exists(fullPath)) File.Delete(fullPath);
                File.Move(tmpPath, fullPath);
                return finalName;
            }
            catch
            {
                try { if (File.Exists(tmpPath)) File.Delete(tmpPath); } catch { }
                throw;
            }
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

                    // Drain request headers cleanly & capture Host / Origin / X-SII-Token / Content-Length
                    string h;
                    int headerCount = 0;
                    long contentLength = 0;
                    string hostHdr = null;
                    string originHdr = null;
                    string tokenHdr = null;
                    while (headerCount < 128 && (h = ReadAsciiLine(ns, 8192)) != null && h.Length > 0)
                    {
                        int col = h.IndexOf(':');
                        if (col > 0)
                        {
                            string hk = h.Substring(0, col).Trim();
                            string hv = h.Substring(col + 1).Trim();
                            if (hk.Equals("Content-Length", StringComparison.OrdinalIgnoreCase))
                            {
                                long cl;
                                if (long.TryParse(hv, out cl) && cl >= 0) contentLength = cl;
                            }
                            else if (hk.Equals("Host", StringComparison.OrdinalIgnoreCase)) hostHdr = hv;
                            else if (hk.Equals("Origin", StringComparison.OrdinalIgnoreCase)) originHdr = hv;
                            else if (hk.Equals("X-SII-Token", StringComparison.OrdinalIgnoreCase)) tokenHdr = hv;
                        }
                        headerCount++;
                    }

                    // Prevent DNS rebinding against loopback server
                    if (!string.IsNullOrEmpty(hostHdr) &&
                        !string.Equals(hostHdr, "127.0.0.1:" + Port, StringComparison.OrdinalIgnoreCase) &&
                        !string.Equals(hostHdr, "localhost:" + Port, StringComparison.OrdinalIgnoreCase))
                    {
                        WriteResponse(ns, 403, "Forbidden", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("Forbidden Host"), "no-store", false);
                        return;
                    }

                    string[] parts = reqLine.Split(' ');
                    if (parts.Length < 2)
                    {
                        WriteResponse(ns, 400, "Bad Request", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("Bad Request"), "no-store", false);
                        return;
                    }

                    string method = parts[0].ToUpperInvariant();
                    string rawTarget = parts[1];
                    string target = rawTarget;
                    string queryStr = "";
                    int hashIdx = target.IndexOf('#');
                    if (hashIdx >= 0) target = target.Substring(0, hashIdx);
                    int qIdx = target.IndexOf('?');
                    if (qIdx >= 0)
                    {
                        queryStr = target.Substring(qIdx + 1);
                        target = target.Substring(0, qIdx);
                    }
                    Dictionary<string, string> query;
                    try
                    {
                        target = Uri.UnescapeDataString(target);
                        query = ParseQuery(queryStr);
                    }
                    catch
                    {
                        WriteResponse(ns, 400, "Bad Request", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("Malformed URL"), "no-store", false);
                        return;
                    }

                    bool isHead = (method == "HEAD");
                    if (method != "GET" && method != "HEAD" && method != "POST")
                    {
                        WriteResponse(ns, 405, "Method Not Allowed", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("Method Not Allowed"), "no-store", isHead);
                        return;
                    }

                    // Authenticate all privileged /__* endpoints
                    if (target.StartsWith("/__", StringComparison.OrdinalIgnoreCase))
                    {
                        string qToken = "";
                        query.TryGetValue("token", out qToken);
                        if (!IsAuthorizedApi(tokenHdr, qToken, originHdr))
                        {
                            WriteResponse(ns, 403, "Forbidden", "application/json; charset=utf-8", Encoding.UTF8.GetBytes("{\"ok\":false,\"error\":\"Unauthorized\"}"), "no-store", false);
                            return;
                        }
                    }

                    // Read POST body cleanly up to 100 MB and reject incomplete transfers
                    byte[] reqBody = new byte[0];
                    if (method == "POST" && contentLength > 0)
                    {
                        if (contentLength > 100L * 1024L * 1024L)
                        {
                            WriteResponse(ns, 413, "Payload Too Large", "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("File too large"), "no-store", false);
                            return;
                        }
                        reqBody = new byte[(int)contentLength];
                        int offset = 0;
                        while (offset < reqBody.Length)
                        {
                            int n = ns.Read(reqBody, offset, reqBody.Length - offset);
                            if (n <= 0) break;
                            offset += n;
                        }
                        if (offset != reqBody.Length)
                        {
                            WriteResponse(ns, 400, "Bad Request", "application/json; charset=utf-8", Encoding.UTF8.GetBytes("{\"ok\":false,\"error\":\"Incomplete upload\"}"), "no-store", false);
                            return;
                        }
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

                    if (string.Equals(target, "/__desktop_info", StringComparison.OrdinalIgnoreCase))
                    {
                        try { Directory.CreateDirectory(defaultOutDir); } catch { }
                        string json = "{\"ok\":true,\"dir\":\"" + JsonEscape(defaultOutDir) + "\"}";
                        WriteResponse(ns, 200, "OK", "application/json; charset=utf-8", Encoding.UTF8.GetBytes(json), "no-store", isHead);
                        return;
                    }

                    if (string.Equals(target, "/__pick_dir", StringComparison.OrdinalIgnoreCase) && method == "POST")
                    {
                        string initialDir = "";
                        query.TryGetValue("dir", out initialDir);
                        string chosen = PickFolderSta(initialDir);
                        if (!string.IsNullOrEmpty(chosen))
                        {
                            lock (dirLock) { allowedOutDir = chosen; }
                        }
                        string json = !string.IsNullOrEmpty(chosen)
                            ? "{\"ok\":true,\"dir\":\"" + JsonEscape(chosen) + "\"}"
                            : "{\"ok\":false,\"cancelled\":true}";
                        WriteResponse(ns, 200, "OK", "application/json; charset=utf-8", Encoding.UTF8.GetBytes(json), "no-store", false);
                        return;
                    }

                    if (string.Equals(target, "/__save_file", StringComparison.OrdinalIgnoreCase) && method == "POST")
                    {
                        string dir = "";
                        string name = "";
                        string uniqStr = "";
                        query.TryGetValue("dir", out dir);
                        query.TryGetValue("name", out name);
                        query.TryGetValue("unique", out uniqStr);
                        string safeName = string.IsNullOrEmpty(name) ? "" : Path.GetFileName(name);
                        string ext = string.IsNullOrEmpty(safeName) ? "" : Path.GetExtension(safeName);
                        if (string.IsNullOrEmpty(safeName) || !AllowedSaveExts.Contains(ext))
                        {
                            WriteResponse(ns, 403, "Forbidden", "application/json; charset=utf-8", Encoding.UTF8.GetBytes("{\"ok\":false,\"error\":\"Disallowed file type\"}"), "no-store", false);
                            return;
                        }
                        if (!IsAllowedDirectory(dir))
                        {
                            WriteResponse(ns, 403, "Forbidden", "application/json; charset=utf-8", Encoding.UTF8.GetBytes("{\"ok\":false,\"error\":\"Disallowed output directory\"}"), "no-store", false);
                            return;
                        }
                        try
                        {
                            bool makeUnique = (uniqStr == "1");
                            string savedName = WriteBytesAtomic(dir, safeName, reqBody, makeUnique);
                            string fullPath = Path.Combine(dir, savedName);
                            string json = "{\"ok\":true,\"name\":\"" + JsonEscape(savedName) + "\",\"path\":\"" + JsonEscape(fullPath) + "\"}";
                            WriteResponse(ns, 200, "OK", "application/json; charset=utf-8", Encoding.UTF8.GetBytes(json), "no-store", false);
                        }
                        catch (Exception ex)
                        {
                            string json = "{\"ok\":false,\"error\":\"" + JsonEscape(ex.Message) + "\"}";
                            WriteResponse(ns, 500, "Internal Server Error", "application/json; charset=utf-8", Encoding.UTF8.GetBytes(json), "no-store", false);
                        }
                        return;
                    }

                    if (string.Equals(target, "/__open_dir", StringComparison.OrdinalIgnoreCase) && method == "POST")
                    {
                        string dir = "";
                        query.TryGetValue("dir", out dir);
                        if (!IsAllowedDirectory(dir))
                        {
                            WriteResponse(ns, 403, "Forbidden", "application/json; charset=utf-8", Encoding.UTF8.GetBytes("{\"ok\":false,\"error\":\"Disallowed directory\"}"), "no-store", false);
                            return;
                        }
                        try { Directory.CreateDirectory(dir); } catch { }
                        try { Process.Start("explorer.exe", "\"" + dir + "\""); } catch { }
                        WriteResponse(ns, 200, "OK", "application/json; charset=utf-8", Encoding.UTF8.GetBytes("{\"ok\":true}"), "no-store", false);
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
                    string cacheControl = IsStaticMedia(key) ? "public, max-age=86400" : "no-store, no-cache, must-revalidate";
                    WriteResponse(ns, 200, "OK", mime, data, cacheControl, isHead);
                }
            }
            catch { }
            finally
            {
                try { client.Close(); } catch { }
            }
        }

        private static Dictionary<string, string> ParseQuery(string q)
        {
            Dictionary<string, string> d = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (string.IsNullOrEmpty(q)) return d;
            string[] pairs = q.Split('&');
            foreach (string pair in pairs)
            {
                if (string.IsNullOrEmpty(pair)) continue;
                int eq = pair.IndexOf('=');
                if (eq > 0)
                {
                    string k = Uri.UnescapeDataString(pair.Substring(0, eq).Replace('+', ' '));
                    string v = Uri.UnescapeDataString(pair.Substring(eq + 1).Replace('+', ' '));
                    d[k] = v;
                }
            }
            return d;
        }

        private static string JsonEscape(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            StringBuilder sb = new StringBuilder(s.Length + 8);
            foreach (char c in s)
            {
                if (c == '\\') sb.Append("\\\\");
                else if (c == '"') sb.Append("\\\"");
                else if (c == '\r') sb.Append("\\r");
                else if (c == '\n') sb.Append("\\n");
                else if (c == '\t') sb.Append("\\t");
                else sb.Append(c);
            }
            return sb.ToString();
        }

        private static string PickFolderSta(string initialDir)
        {
            string selected = null;
            Thread t = new Thread(delegate()
            {
                try
                {
                    using (FolderBrowserDialog dlg = new FolderBrowserDialog())
                    {
                        dlg.Description = "选择成片导出文件夹";
                        dlg.ShowNewFolderButton = true;
                        if (!string.IsNullOrEmpty(initialDir) && Directory.Exists(initialDir))
                        {
                            dlg.SelectedPath = initialDir;
                        }
                        IntPtr owner = WinNative.FindAppWindow();
                        DialogResult dr = owner != IntPtr.Zero ? dlg.ShowDialog(new Win32Owner(owner)) : dlg.ShowDialog();
                        if (dr == DialogResult.OK && !string.IsNullOrEmpty(dlg.SelectedPath))
                        {
                            selected = dlg.SelectedPath;
                        }
                    }
                }
                catch { }
            });
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
            t.Join();
            return selected;
        }

        private sealed class Win32Owner : IWin32Window
        {
            public IntPtr Handle { get; private set; }
            public Win32Owner(IntPtr hwnd) { Handle = hwnd; }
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
                    ? " --disable-extensions --disable-sync --no-default-browser-check --disable-features=msEdgeSidebarV2,Translate"
                    : " --disable-extensions --disable-sync --no-default-browser-check";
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

        private static string HttpProbe(int port, string path, string method, string hostOverride, string tokenHdr, out int statusCode, out string contentType, out int bodyLen)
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
                    string host = string.IsNullOrEmpty(hostOverride) ? ("127.0.0.1:" + port) : hostOverride;
                    StringBuilder reqSb = new StringBuilder();
                    reqSb.AppendFormat("{0} {1} HTTP/1.1\r\nHost: {2}\r\n", method, path, host);
                    if (!string.IsNullOrEmpty(tokenHdr)) reqSb.AppendFormat("X-SII-Token: {0}\r\n", tokenHdr);
                    if (method == "POST") reqSb.Append("Content-Length: 0\r\n");
                    reqSb.Append("Connection: close\r\n\r\n");
                    byte[] req = Encoding.ASCII.GetBytes(reqSb.ToString());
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
                        new string[] { "/", "GET", null, null, "200", "text/html" },
                        new string[] { "/src/css/theme_v5.css?v=5.1.1", "GET", null, null, "200", "text/css" },
                        new string[] { "/src/css/mobile_v5.css?v=5.1.1", "GET", null, null, "200", "text/css" },
                        new string[] { "/src/js/main.js?v=5.1.1", "GET", null, null, "200", "javascript" },
                        new string[] { "/src/js/mobile.js?v=5.1.1", "GET", null, null, "200", "javascript" },
                        new string[] { "/src/js/workers/cull-worker.js", "GET", null, null, "200", "javascript" },
                        new string[] { "/sw.js", "GET", null, null, "200", "javascript" },
                        new string[] { "/assets/watermarks/clean_wm_white.png", "GET", null, null, "200", "image/png" },
                        new string[] { "/assets/icons/apple-touch-icon.png", "GET", null, null, "200", "image/png" },
                        new string[] { "/assets/demo/auditorium.jpg", "GET", null, null, "200", "image/jpeg" },
                        new string[] { "/__ping", "GET", null, srv.ApiToken, "204", "text/plain" },
                        new string[] { "/__desktop_info", "GET", null, srv.ApiToken, "200", "application/json" },
                        // Security assertions
                        new string[] { "/__ping", "GET", null, null, "403", "application/json" },
                        new string[] { "/", "GET", "evil.example.com", null, "403", "text/plain" },
                        new string[] { "/__save_file?dir=C%3A%5CWindows%5CTemp&name=evil.bat", "POST", null, srv.ApiToken, "403", "application/json" },
                        new string[] { "/__save_file?dir=C%3A%5CWindows%5CTemp&name=ok.jpg", "POST", null, srv.ApiToken, "403", "application/json" }
                    };

                    foreach (string[] chk in checks)
                    {
                        int code;
                        string ct;
                        int len;
                        string err = HttpProbe(srv.Port, chk[0], chk[1], chk[2], chk[3], out code, out ct, out len);
                        if (err != null) throw new Exception(chk[0] + " probe error: " + err);
                        int expectCode = int.Parse(chk[4]);
                        if (code != expectCode) throw new Exception(chk[0] + " expected " + expectCode + ", got " + code);
                        if (ct.IndexOf(chk[5], StringComparison.OrdinalIgnoreCase) < 0)
                            throw new Exception(chk[0] + " unexpected Content-Type: " + ct);
                        if (expectCode == 200 && len <= 0) throw new Exception(chk[0] + " returned empty body");
                        log.AppendFormat("CHECK_OK {0} {1} -> {2} ({3}, {4}B)\r\n", chk[1], chk[0], code, ct, len);
                    }

                    log.AppendFormat("SELFTEST_OK resources={0} port={1} security=PASS\r\n", srv.ResourceCount, srv.Port);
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
                        MessageBox.Show("萨传修图水印助手 M-5.1 已在运行中。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }
                    return 0;
                }

                try
                {
                    using (EmbeddedServer srv = new EmbeddedServer())
                    {
                        srv.Start(true);
                        string url = string.Format("http://127.0.0.1:{0}/?desktop=1&token={1}&boot={2}", srv.Port, srv.ApiToken, DateTime.UtcNow.Ticks);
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
                    MessageBox.Show("启动失败：" + ex.Message, "萨传修图水印助手 M-5.1", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return 1;
                }
            }
        }
    }
}
