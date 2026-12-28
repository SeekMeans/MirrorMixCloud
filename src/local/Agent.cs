using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

using Message = System.Collections.Generic.Dictionary<string, string>;

internal sealed class Binding {
  public string Origin, Folder, Project, Id, Token, FolderId;
  public bool Remote;
  public string ApprovedMirror;
  public override string ToString() { return Project == null ? "New pairing / 新配对" : Project + "   " + Origin; }

  static readonly string Dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "MirrorMixAgent");
  string storage;
  public Binding() : this(Dir) {}
  internal Binding(string storage) { this.storage = storage; }
  public string State { get { return Path.Combine(storage, Id + ".json"); } }

  public bool ContainsCredentials() {
    var root = Path.GetFullPath(Folder).TrimEnd('\\') + "\\";
    var records = Path.GetFullPath(storage).TrimEnd('\\') + "\\";
    return root.StartsWith(records, StringComparison.OrdinalIgnoreCase) ||
      records.StartsWith(root, StringComparison.OrdinalIgnoreCase);
  }

  public void Save() {
    Directory.CreateDirectory(storage);
    byte[] data = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(this));
    File.WriteAllBytes(State + ".device", ProtectedData.Protect(data, null, DataProtectionScope.CurrentUser));
  }

  public void Forget() {
    File.Delete(State + ".device");
    File.Delete(State);
  }

  public static IEnumerable<Binding> Load(string directory = null) {
    directory = directory ?? Dir;
    if (!Directory.Exists(directory)) yield break;
    foreach (var path in Directory.GetFiles(directory, "*.device")) {
      Binding item;
      try {
        var data = ProtectedData.Unprotect(File.ReadAllBytes(path), null, DataProtectionScope.CurrentUser);
        item = new JavaScriptSerializer().Deserialize<Binding>(Encoding.UTF8.GetString(data));
        if (item == null) continue;
        item.storage = directory;
        if (item.State + ".device" != path) continue;
      } catch { continue; }
      yield return item;
    }
  }
}

internal sealed class AgentWindow : Form {
  readonly ComboBox saved = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList };
  readonly TextBox address = new TextBox(), code = new TextBox { UseSystemPasswordChar = true }, folder = new TextBox { ReadOnly = true };
  readonly Button browse = new Button { Text = "Browse / 选择" }, forget = new Button { Text = "Forget / 移除" };
  readonly Button connect = new Button { Text = "Connect / 连接" }, stop = new Button { Text = "Stop / 停止命令", Enabled = false };
  readonly Button resolve = new Button { Text = "Resolve / 处理冲突", Enabled = false };
  readonly TextBox log = new TextBox { Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Vertical };
  readonly Label progressText = new Label();
  readonly ProgressBar progressBar = new ProgressBar();
  CancellationTokenSource lifetime;
  Session session;

  [STAThread]
  static void Main() {
    ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
    Application.EnableVisualStyles();
    Application.Run(new AgentWindow());
  }

  public AgentWindow() {
    Text = "MirrorMixCloud · Windows Agent";
    Font = SystemFonts.MessageBoxFont;
    StartPosition = FormStartPosition.CenterScreen;
    ClientSize = new Size(650, 514);
    FormBorderStyle = FormBorderStyle.FixedSingle;
    MaximizeBox = false;
    Row(18, "Project / 项目", saved, forget);
    Row(60, "URL / 网站地址", address);
    Row(102, "Pair code / 配对码", code);
    Row(144, "Folder / 本机目录", folder, browse);
    Add(new Label { Text = "Check the mode when connecting. Commands and screenshots require approval.\r\n连接时请核对工作模式。命令和截图需在此确认，关闭窗口将停止任务。" }, 18, 188, 618, 46);
    Add(connect, 18, 239, 192, 36);
    Add(stop, 224, 239, 192, 36);
    Add(resolve, 430, 239, 202, 36);
    Add(progressText, 18, 285, 614, 21);
    Add(progressBar, 18, 309, 614, 10);
    Add(log, 18, 335, 614, 161);

    saved.SelectedIndexChanged += (s, e) => {
      Binding item = (Binding)saved.SelectedItem;
      if (item == null) return;
      forget.Enabled = item.Token != null;
      address.Enabled = browse.Enabled = code.Enabled = !forget.Enabled;
      address.Text = item.Origin ?? "https://";
      folder.Text = item.Folder;
      code.Clear();
    };
    Reload(null);
    browse.Click += (s, e) => {
      using (var picker = new FolderBrowserDialog { Description = "Select a dedicated project folder / 请选择项目专用文件夹" }) {
        if (picker.ShowDialog(this) == DialogResult.OK) folder.Text = picker.SelectedPath;
      }
    };
    forget.Click += (s, e) => {
      if (!Confirm("Remove saved credentials? Revoke access separately on the website.\r\n从本机移除配对信息？请另在网站上撤销授权。", CancellationToken.None)) return;
      try { ((Binding)saved.SelectedItem).Forget(); Reload(null); } catch (Exception ex) { Write(ex.Message); }
    };
    stop.Click += (s, e) => { if (session != null) session.Stop(); };
    resolve.Click += (s, e) => {
      if (session != null && session.Connected) {
        session.Resolve();
        Write("Checking conflicts on next sync / 下次同步时检查冲突");
      }
    };
    connect.Click += async (s, e) => {
      if (lifetime != null) { lifetime.Cancel(); connect.Enabled = false; return; }
      var item = (Binding)saved.SelectedItem;
      string pairing = code.Text.Trim().ToUpperInvariant();
      if (item.Token == null) {
        Uri uri;
        if (!Uri.TryCreate(address.Text.Trim(), UriKind.Absolute, out uri) || uri.UserInfo != "" ||
            uri.PathAndQuery != "/" || uri.Fragment != "" ||
            (uri.Scheme != "https" && !(uri.Scheme == "http" && (uri.Host == "127.0.0.1" || uri.Host == "localhost")))) {
          Write("Use https://your-host or http://127.0.0.1:port / 请输入 HTTPS 网站地址或本机地址"); return;
        }
        if (!Regex.IsMatch(pairing, "^[0-9A-F]{20}$")) { Write("Check pairing code / 请检查配对码"); return; }
        item = new Binding { Origin = uri.GetLeftPart(UriPartial.Authority), Folder = folder.Text, Id = Guid.NewGuid().ToString("N") };
      }
      if (!Directory.Exists(item.Folder) || !Regex.IsMatch(item.Folder, @"^[a-zA-Z]:\\.+") || item.ContainsCredentials()) {
        Write("Select a project folder on a local drive / 请选择本机磁盘上的项目文件夹"); return;
      }
      lifetime = new CancellationTokenSource();
      connect.Text = "Disconnect / 断开";
      saved.Enabled = address.Enabled = code.Enabled = browse.Enabled = forget.Enabled = false;
      code.Clear();
      stop.Enabled = true;
      resolve.Enabled = false;
      try {
        using (var lease = new FileStream(Path.Combine(item.Folder, ".mirrormix-agent.lock"), FileMode.CreateNew,
            FileAccess.ReadWrite, FileShare.None, 1, FileOptions.DeleteOnClose)) {
          bool confirmed = false;
          while (!lifetime.IsCancellationRequested) {
            session = new Session(item, Write, Confirm, Resolve);
            session.OnConnected = remote => BeginInvoke(new Action(() => {
              resolve.Enabled = !remote && lifetime != null;
              progressText.Text = remote ? "Remote compute / 远程计算" : "Sync / 双向同步";
              progressBar.Value = 0;
            }));
            session.OnProgress = (label, percent) => BeginInvoke(new Action(() => {
              progressText.Text = label;
              progressBar.Value = percent;
            }));
            try {
              Write("Connecting / 正在连接 " + item.Origin);
              await Task.Run(() => session.Run(pairing, confirmed, lifetime.Token));
            } catch (Exception ex) {
              if (lifetime.IsCancellationRequested) break;
              Write(ex.GetBaseException().Message);
            }
            if (session.Revoked || item.Token == null || !session.Connected && !confirmed) {
              Write("Check URL, pairing code or revocation / 请检查地址、配对码或授权状态"); break;
            }
            confirmed = true;
            Write("Disconnected. Retrying in 5s / 连接断开，5 秒后重试");
            await Task.Delay(5000, lifetime.Token);
          }
        }
      } catch (OperationCanceledException) {
      } catch (Exception ex) { Write(ex.Message); }
      finally {
        session = null;
        lifetime.Dispose();
        lifetime = null;
        connect.Text = "Connect / 连接";
        connect.Enabled = saved.Enabled = true;
        stop.Enabled = resolve.Enabled = false;
        progressText.Text = "";
        progressBar.Value = 0;
        Reload(item.Id);
        Write("Disconnected / 已断开");
      }
    };
    FormClosing += (s, e) => {
      if (lifetime == null) return;
      e.Cancel = true;
      lifetime.Cancel();
      var timer = new System.Windows.Forms.Timer { Interval = 100 };
      timer.Tick += (a, b) => { if (lifetime == null) { timer.Dispose(); Close(); } };
      timer.Start();
    };
  }

  void Add(Control c, int x, int y, int w, int h) { c.SetBounds(x, y, w, h); Controls.Add(c); }
  void Row(int y, string label, Control field, Button action = null) {
    Add(new Label { Text = label }, 18, y + 5, 142, 28);
    Add(field, 160, y + 2, action == null ? 472 : 338, 28);
    if (action != null) Add(action, 508, y, 124, 32);
  }
  void Reload(string id) {
    saved.Items.Clear();
    saved.Items.Add(new Binding());
    int index = 0;
    foreach (var item in Binding.Load()) {
      int pos = saved.Items.Add(item);
      if (item.Id == id) index = pos;
    }
    saved.SelectedIndex = index;
  }
  void Write(string text) {
    if (InvokeRequired) { BeginInvoke(new Action<string>(Write), text); return; }
    if (log.TextLength > 24000) log.Text = log.Text.Substring(log.TextLength - 12000);
    log.AppendText(text + Environment.NewLine);
  }
  bool Confirm(string prompt, CancellationToken cancellation) {
    return Ask(prompt, cancellation, false) == DialogResult.Yes;
  }
  bool? Resolve(string prompt, CancellationToken cancellation) {
    var choice = Ask(prompt, cancellation, true);
    if (choice == DialogResult.Yes) return true;
    if (choice == DialogResult.No) return false;
    return null;
  }
  DialogResult Ask(string prompt, CancellationToken cancellation, bool conflict) {
    if (InvokeRequired) return (DialogResult)Invoke(new Func<string, CancellationToken, bool, DialogResult>(Ask), prompt, cancellation, conflict);
    if (cancellation.IsCancellationRequested) return DialogResult.Cancel;
    // A scrollable, selectable prompt keeps even long commands inspectable. Enter defaults to decline.
    using (var dialog = new Form { Text = Text, Font = Font, StartPosition = FormStartPosition.CenterParent,
        ClientSize = new Size(650, 346), MinimumSize = new Size(520, 330) }) {
      var details = new TextBox { Multiline = true, ReadOnly = true, Text = prompt, ScrollBars = ScrollBars.Vertical,
        Bounds = new Rectangle(15, 15, 620, 266), Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right };
      var yes = new Button { Text = "Allow / 允许", DialogResult = DialogResult.Yes, Bounds = new Rectangle(334, 296, 143, 35),
        Anchor = AnchorStyles.Right | AnchorStyles.Bottom };
      var no = new Button { Text = "Decline / 拒绝", DialogResult = DialogResult.No, Bounds = new Rectangle(492, 296, 143, 35),
        Anchor = AnchorStyles.Right | AnchorStyles.Bottom };
      dialog.Controls.AddRange(new Control[] { details, yes, no });
      dialog.AcceptButton = dialog.CancelButton = no;
      dialog.ActiveControl = no;
      if (conflict) {
        yes.Text = "Keep local / 保留本机";
        no.Text = "Keep cloud / 保留云端";
        yes.Left = 176;
        no.Left = 334;
        var cancel = new Button { Text = "Skip / 跳过", DialogResult = DialogResult.Cancel, Bounds = new Rectangle(492, 296, 143, 35),
          Anchor = AnchorStyles.Right | AnchorStyles.Bottom };
        dialog.Controls.Add(cancel);
        dialog.AcceptButton = dialog.CancelButton = cancel;
        dialog.ActiveControl = cancel;
      }
      using (cancellation.Register(() => BeginInvoke(new Action(() => { if (!dialog.IsDisposed) dialog.Close(); })))) {
        var choice = dialog.ShowDialog(this);
        return cancellation.IsCancellationRequested ? DialogResult.Cancel : choice;
      }
    }
  }
}

internal sealed class Session {
  readonly Binding item;
  readonly Action<string> log;
  readonly Func<string, CancellationToken, bool> confirm;
  readonly Func<string, CancellationToken, bool?> resolve;
  int requested;
  readonly AutoResetEvent refreshSync = new AutoResetEvent(false);
  string mirror, declinedMirror, phase;
  readonly Stopwatch progressTimer = new Stopwatch();
  int total, uploaded, downloaded, conflicts;
  readonly ClientWebSocket socket = new ClientWebSocket();
  readonly object sending = new object(), syncing = new object();
  CancellationToken token;
  ProjectSync sync;
  CancellationTokenSource command;
  // The page's interactive terminal: one per connection, allowed once by the person at this PC, then left open
  // for as long as they use it. Unlike a one-off command, what is typed into it cannot be shown for approval first.
  PseudoTerminal terminal;
  readonly object terminalGate = new object();
  bool terminalAllowed, terminalOpening;
  string identity, lastError;
  public bool Connected { get; private set; }
  public Action<bool> OnConnected;
  public Action<string, int> OnProgress;
  public bool Revoked { get; private set; }

  public Session(Binding item, Action<string> log, Func<string, CancellationToken, bool> confirm,
      Func<string, CancellationToken, bool?> resolve = null) {
    this.item = item;
    this.log = log;
    this.confirm = confirm;
    this.resolve = resolve;
  }

  void Send(object value) {
    var data = Encoding.UTF8.GetBytes(new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 }.Serialize(value));
    lock (sending) {
      socket.SendAsync(new ArraySegment<byte>(data), WebSocketMessageType.Text, true, token).GetAwaiter().GetResult();
    }
  }

  Message Receive() {
    var bytes = new byte[32768];
    int offset = 0;
    while (offset < bytes.Length) {
      var frame = socket.ReceiveAsync(new ArraySegment<byte>(bytes, offset, bytes.Length - offset), token).GetAwaiter().GetResult();
      if (frame.MessageType != WebSocketMessageType.Text) {
        Revoked = frame.CloseStatus == (WebSocketCloseStatus)4001;
        break;
      }
      offset += frame.Count;
      if (frame.EndOfMessage) return new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 }.Deserialize<Message>(Encoding.UTF8.GetString(bytes, 0, offset));
      if (offset == bytes.Length && bytes.Length < 16 * 1024 * 1024) Array.Resize(ref bytes, bytes.Length * 2);
    }
    throw new IOException("Disconnected / 已断开");
  }

  public void Run(string pairing, bool confirmed, CancellationToken lifetime) {
    using (socket)
    using (var active = CancellationTokenSource.CreateLinkedTokenSource(lifetime)) {
      token = active.Token;
      string folderId = ProjectSync.FolderId(item.Folder);
      if (item.Token != null && folderId != item.FolderId) throw new IOException("Folder replaced, pair again / 文件夹已变更，请重新配对");
      var endpoint = new UriBuilder(item.Origin + "/api/local/agent/ws");
      endpoint.Scheme = endpoint.Scheme == "https" ? "wss" : "ws";
      socket.Options.SetRequestHeader("Authorization", item.Token == null ? "Pair " + pairing : "Bearer " + item.Token);
      using (var timeout = CancellationTokenSource.CreateLinkedTokenSource(token)) {
        timeout.CancelAfter(20000);
        socket.ConnectAsync(endpoint.Uri, timeout.Token).GetAwaiter().GetResult();
      }
      var welcome = Receive();
      if (welcome["type"] != "welcome") throw new IOException("Invalid response / 无效响应");
      string project = welcome["owner"] + " · " + welcome["name"];
      identity = item.Origin + "\r\n" + project + "\r\n" + item.Folder + "\r\n\r\n";
      bool remote = welcome.ContainsKey("mode") && welcome["mode"] == "remote";
      if (item.Token != null && remote != item.Remote) throw new IOException("Mode changed, pair again / 模式已变更，请重新配对");
      item.Remote = remote;
      if (remote) identity = "Remote compute / 远程计算 · " + Environment.MachineName + "\r\n" + identity;
      string description = remote
        ? "Remote compute: allow AI to list, read, edit and delete project files directly? Requested data is sent to the host and AI. No automatic copy.\r\n远程计算：允许 AI 直接列出、读取、修改和删除项目文件？请求的数据会发送至主机和 AI，不会自动同步整个目录。"
        : "Sync files both ways, including overwrites and deletions? Files may be accessible to cloud tools. Use a dedicated folder with a backup.\r\n" +
          "允许双向同步（包括覆盖和删除）？云端工具可以访问项目文件。请使用已备份的项目专用目录。";
      if (!confirmed && !confirm(identity + description, token)) {
        throw new OperationCanceledException();
      }
      Send(new { type = "ready", folder = item.Folder, mode = remote ? "remote" : "sync", canSync = true, term = true, computer = remote ? Environment.MachineName : null });
      if (Receive()["type"] != "connected") throw new IOException("Pairing failed / 配对失败");
      if (item.Token == null) {
        item.Project = project;
        item.FolderId = folderId;
        item.Token = welcome["token"];
        item.Save();
      }
      Connected = true;
      if (OnConnected != null) OnConnected(remote);
      log((remote ? "Remote compute / 远程计算 " : "Connected / 已连接 ") + project);
      using (sync = new ProjectSync(item.Origin, welcome["id"], item.Token, item.Folder, item.FolderId, item.State, token)) {
        sync.Progress = Progress;
        sync.LargeFound = found => Send(new { type = "large", files = found });
        var syncingTask = Task.Run(() => BackgroundSync());
        Task files = Task.FromResult(0);
        Task running = null, preview = null, screenshot = null;
        try {
          while (!token.IsCancellationRequested) {
            var message = Receive();
            switch (message["type"]) {
              case "refreshSync": refreshSync.Set(); break;
              case "remote":
                if (!remote) throw new IOException("Invalid mode");
                if (message["op"] == "screenshot") {
                  if (screenshot != null && !screenshot.IsCompleted)
                    Send(new { type = "result", requestId = message["requestId"], error = "agent_busy" });
                  else screenshot = Task.Run(() => RemoteRequest(message));
                } else files = files.ContinueWith(_ => RemoteRequest(message), token);
                break;
              case "stop": Stop(); break;
              case "term": Terminal(message); break;
              case "preview":
                int port = int.Parse(message["port"]);
                if (port < 1 || port > 65535) throw new IOException("Invalid port / 端口无效");
                string url = "http://127.0.0.1:" + port + "/";
                if (preview == null || preview.IsCompleted) {
                  preview = Task.Run(() => {
                    if (!confirm(identity + "Open preview on this PC? / 在本机浏览器打开预览？\r\n" + url, token)) return;
                    try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); }
                    catch (Exception ex) { log(ex.Message); }
                  });
                }
                break;
              case "command":
                if (running != null) running.GetAwaiter().GetResult();
                command = CancellationTokenSource.CreateLinkedTokenSource(token);
                string line = message["command"];
                bool powershell = remote && message.ContainsKey("shell") && message["shell"] == "powershell";
                running = Task.Run(() => Execute(line, powershell, command.Token));
                break;
            }
          }
        } finally {
          active.Cancel();
          CloseTerminal();
          if (preview != null) preview.GetAwaiter().GetResult();
          if (screenshot != null) screenshot.GetAwaiter().GetResult();
          if (running != null) running.GetAwaiter().GetResult();
          try { files.GetAwaiter().GetResult(); } catch (OperationCanceledException) {}
          syncingTask.GetAwaiter().GetResult();
        }
      }
    }
  }

  void RemoteRequest(Message message) {
    object result = null;
    string error = null;
    try {
      token.ThrowIfCancellationRequested();
      if (message["op"] == "screenshot") result = Capture(int.Parse(message["port"]));
      else lock (syncing) result = sync.Direct(message);
    } catch (Exception ex) {
      log(ex.Message);
      error = ex is FileNotFoundException || ex is DirectoryNotFoundException ? "local_missing" :
        ex.Message == "local_conflict" || ex.Message == "local_too_large" || ex.Message == "agent_declined"
          ? ex.Message : message["op"] == "screenshot" ? "agent_capture" : "local_denied";
    }
    if (!token.IsCancellationRequested) Send(new { type = "result", requestId = message["requestId"], result, error });
  }

  string Capture(int port) {
    if (port < 1 || port > 65535) throw new IOException("Invalid port / 端口无效");
    string url = "http://127.0.0.1:" + port + "/";
    string browser = null;
    foreach (var location in new[] { Environment.SpecialFolder.ProgramFilesX86, Environment.SpecialFolder.ProgramFiles }) {
      foreach (string exe in new[] { @"Microsoft\Edge\Application\msedge.exe", @"Google\Chrome\Application\chrome.exe" }) {
        string candidate = Path.Combine(Environment.GetFolderPath(location), exe);
        if (Path.IsPathRooted(candidate) && File.Exists(candidate)) browser = candidate;
      }
    }
    if (browser == null) throw new IOException("Install Chrome or Edge / 请安装 Chrome 或 Edge");
    using (var approval = CancellationTokenSource.CreateLinkedTokenSource(token)) {
      approval.CancelAfter(25000);
      if (!confirm(identity + "Capture this site in a new browser and send the screenshot to the website or AI?\r\n在独立浏览器中打开此页面并将截图发送至网站或 AI？\r\n" + url, approval.Token))
        throw new IOException("agent_declined");
    }
    lock (syncing) sync.CheckAccess();
    token.ThrowIfCancellationRequested();
    string temp = Path.Combine(Path.GetTempPath(), "MirrorMix-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(temp);
    try {
      string image = Path.Combine(temp, "preview.png");
      var start = new ProcessStartInfo(browser, "--headless --no-first-run --disable-extensions --disable-background-networking " +
          "--window-size=1440,900 --virtual-time-budget=3500 --user-data-dir=\"" + Path.Combine(temp, "profile") +
          "\" --screenshot=\"" + image + "\" " + url) {
        UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = temp
      };
      using (var browserProcess = Process.Start(start)) {
        var elapsed = Stopwatch.StartNew();
        while (!browserProcess.WaitForExit(200)) {
          if (token.IsCancellationRequested || elapsed.ElapsedMilliseconds > 20000) {
            browserProcess.Kill();
            throw new IOException("Screenshot timed out / 截图超时");
          }
        }
        if (browserProcess.ExitCode != 0 || !File.Exists(image) || new FileInfo(image).Length > 8388608)
          throw new IOException("Capture failed / 截图失败");
        return Convert.ToBase64String(File.ReadAllBytes(image));
      }
    } finally {
      try { Directory.Delete(temp, true); } catch (IOException) {} catch (UnauthorizedAccessException) {}
    }
  }

  public void Stop() {
    var current = command;
    if (current != null) current.Cancel();
  }

  void CloseTerminal() {
    PseudoTerminal current;
    lock (terminalGate) {
      current = terminal;
      terminal = null;
    }
    if (current != null) current.Dispose();
  }

  static int Number(Message message, string key, int fallback) {
    int value;
    return message.ContainsKey(key) && int.TryParse(message[key], out value) ? value : fallback;
  }

  // What the page's terminal asks for: open, input (base64 of the bytes typed), resize, close.
  void Terminal(Message message) {
    string op = message.ContainsKey("op") ? message["op"] : "";
    if (op == "close") { CloseTerminal(); return; }
    PseudoTerminal current;
    lock (terminalGate) current = terminal;
    if (op == "input") {
      if (current != null && message.ContainsKey("data")) current.Write(Convert.FromBase64String(message["data"]));
      return;
    }
    if (op == "resize") {
      if (current != null) current.Resize(Number(message, "cols", 120), Number(message, "rows", 30));
      return;
    }
    if (op != "open") return;
    lock (terminalGate) {
      if (terminal != null || terminalOpening) return;
      terminalOpening = true;
    }
    bool powershell = message.ContainsKey("shell") && message["shell"] == "powershell";
    int cols = Number(message, "cols", 120), rows = Number(message, "rows", 30);
    Task.Run(() => {
      string error = null;
      try {
        if (!terminalAllowed) {
          if (!confirm(identity + "Open an interactive terminal on this PC for the website? Everything typed there runs as this Windows user without further prompts, and can reach files outside this folder. Output is sent to the website.\r\n" +
              "允许网站在本机打开交互式终端？之后在其中输入的命令都会以当前 Windows 用户直接执行，不再逐条确认，并且可以访问此目录以外的文件。输出会传送到网站。", token)) {
            throw new IOException("Declined / 已拒绝");
          }
          terminalAllowed = true;
        }
        token.ThrowIfCancellationRequested();
        // The prompt can outlive a network outage or revocation. Recheck before starting anything.
        lock (syncing) sync.CheckAccess();
        PseudoTerminal started = null;
        started = new PseudoTerminal(item.Folder, powershell, cols, rows,
          bytes => { try { Send(new { type = "term", kind = "data", data = Convert.ToBase64String(bytes) }); } catch (Exception) {} },
          code => {
            lock (terminalGate) { if (terminal == started) terminal = null; }
            try { if (!token.IsCancellationRequested) Send(new { type = "term", kind = "exit", code }); } catch (Exception) {}
          });
        lock (terminalGate) terminal = started;
        log("Terminal opened / 已打开终端");
      } catch (OperationCanceledException) {
      } catch (Exception ex) {
        error = ex.GetBaseException().Message;
        log(error);
      } finally {
        lock (terminalGate) terminalOpening = false;
      }
      if (error != null && !token.IsCancellationRequested) {
        try { Send(new { type = "term", kind = "exit", code = (int?)null, error }); } catch (Exception) {}
      }
    });
  }

  public void Resolve() { Interlocked.Exchange(ref requested, 1); refreshSync.Set(); }

  bool? Choose(string details) {
    return resolve(identity + "Keep one version. The other will be overwritten or deleted.\r\n" +
      "请选择保留哪个版本，另一端将被覆盖或删除。\r\n\r\n" + details, token);
  }

  void Progress(string next, int count, int up, int down, int skipped) {
    // Preserve the last meaningful transfer between unchanged background scans.
    if (phase == "done" && (next == "scanning" || next == "done" && count == 0)) return;
    total = count; uploaded = up; downloaded = down; conflicts = skipped;
    if (phase == next && (next == "upload" || next == "download") && progressTimer.ElapsedMilliseconds < 200) return;
    phase = next;
    progressTimer.Restart();
    Send(new { type = "syncProgress", mirror, phase, total, uploaded, downloaded, conflicts, error = phase == "error" ? lastError : null });
    if (OnProgress != null) {
      string label = phase == "approval" ? "Awaiting approval / 等待授权" : phase == "declined" ? "Declined / 未授权" :
        phase == "scanning" ? "Scanning / 正在扫描" : phase == "upload" ? "Upload / 上传" :
        phase == "download" ? "Download / 下载" : phase == "error" ? "Failed / 同步失败" :
        phase == "conflict" ? "Conflicts / 冲突 " + conflicts : "Synced / 已同步";
      int done = uploaded + downloaded;
      int percent = total > 0 ? done * 100 / total : phase == "done" ? 100 : 0;
      OnProgress(label + (total > 0 ? "   " + done + "/" + total + " · " + percent + "%" : ""), percent);
    }
  }

  bool AllowSync() {
    if (!item.Remote) return true;
    string current;
    lock (syncing) current = sync.CheckAccess();
    if (current != mirror) {
      mirror = current;
      phase = lastError = null;
      if (OnConnected != null) OnConnected(true);
    }
    if (mirror == null || mirror == declinedMirror) return false;
    if (item.ApprovedMirror != mirror) {
      Progress("approval", 0, 0, 0, 0);
      if (!confirm(identity + "Sync files both ways with this account's MMC workspace, including overwrites and deletions?\r\n允许与此账号的 MMC 工作区双向同步吗？覆盖和删除也会同步，请先备份。", token)) {
        declinedMirror = mirror;
        if (!token.IsCancellationRequested) Progress("declined", 0, 0, 0, 0);
        return false;
      }
      item.ApprovedMirror = mirror;
      item.Save();
    }
    if (OnConnected != null && (phase == null || phase == "approval")) OnConnected(false);
    return true;
  }

  void BackgroundSync() {
    var wait = new WaitHandle[] { token.WaitHandle, refreshSync };
    while (!token.IsCancellationRequested) {
      try {
        if (AllowSync()) {
          lock (syncing) {
            bool choose = Interlocked.Exchange(ref requested, 0) == 1 && resolve != null;
            sync.Run(choose ? (Func<string, bool?>)Choose : null, mirror);
          }
          if (lastError != "") log("Synced / 已同步");
          if (!string.IsNullOrEmpty(lastError) && !item.Remote) Send(new { type = "error", text = "" });
          lastError = "";
        }
      } catch (Exception ex) {
        if (token.IsCancellationRequested) break;
        string error = ex.GetBaseException().Message;
        if (error != lastError) log(error);
        lastError = error;
        if (phase != "conflict") Progress("error", total, uploaded, downloaded, conflicts);
        if (!item.Remote) Send(new { type = "error", text = error });
      }
      // No timer (2026-12-22): after the pass made on connecting, the next one waits for MMC's word, sent when a
      // message goes out, when its reply ends, and when a setting of the project changes, or for 处理冲突 here.
      // A pass that failed is tried again in a while, so a dropped connection does not leave it stuck.
      if (string.IsNullOrEmpty(lastError)) WaitHandle.WaitAny(wait);
      else WaitHandle.WaitAny(wait, 30000);
    }
  }

  async Task Output(StreamReader reader) {
    var buffer = new char[2048];
    int count;
    while ((count = await reader.ReadAsync(buffer, 0, buffer.Length)) > 0) {
      var text = new string(buffer, 0, count);
      Send(new { type = "output", text });
      log(text);
    }
  }

  void Execute(string line, bool powershell, CancellationToken cancelled) {
    int? code = null;
    string error = "";
    try {
      if (string.IsNullOrWhiteSpace(line) || line.Length > 2000 || Regex.IsMatch(line, @"[\p{Cc}\p{Cf}\u2028\u2029]"))
        throw new IOException("Invalid command / 无效命令");
      lock (syncing) {
        cancelled.ThrowIfCancellationRequested();
        string current = item.Remote ? sync.CheckAccess() : null;
        if (!item.Remote || (current != null && current == item.ApprovedMirror && current == mirror)) sync.Run(null, current);
      }
      cancelled.ThrowIfCancellationRequested();
      string shell = powershell ? "PowerShell" : "CMD";
      if (!confirm(identity + "Run " + shell + " as this Windows user? It can access files outside this folder. Output is sent to the website.\r\n" +
          "以当前 Windows 用户运行 " + shell + "？命令可访问此目录以外的文件，输出会传送到网站。\r\n\r\n" + line, cancelled)) {
        cancelled.ThrowIfCancellationRequested();
        throw new IOException("Declined / 已拒绝");
      }
      cancelled.ThrowIfCancellationRequested();
      // The prompt can outlive a network outage or revocation. Recheck before starting anything.
      lock (syncing) sync.CheckAccess();
      cancelled.ThrowIfCancellationRequested();
      string exe = powershell ? @"WindowsPowerShell\v1.0\powershell.exe" : "cmd.exe";
      string args = powershell ? "-NoLogo -NoProfile -NonInteractive -Command " + QuoteArgument(line) : "/D /S /C \"" + line + "\"";
      var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, exe), args) {
        WorkingDirectory = item.Folder, UseShellExecute = false,
        RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
        StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
      };
      log("> " + line);
      using (var child = Process.Start(start)) {
        child.StandardInput.Close();
        var stdout = Output(child.StandardOutput);
        var stderr = Output(child.StandardError);
        while (!child.WaitForExit(200)) {
          if (!cancelled.IsCancellationRequested) continue;
          using (var kill = Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"),
              "/PID " + child.Id + " /T /F") { UseShellExecute = false })) kill.WaitForExit(5000);
          if (!child.HasExited) child.Kill();
          break;
        }
        Task.WaitAll(new[] { stdout, stderr }, 3000);
        cancelled.ThrowIfCancellationRequested();
        code = child.ExitCode;
      }
    } catch (OperationCanceledException) { error = "Stopped / 已停止"; }
      catch (Exception ex) { error = ex.GetBaseException().Message; }
    log(code.HasValue ? "Exit / 退出码 " + code : error);
    if (!token.IsCancellationRequested) Send(new { type = "exit", code, error });
  }

  // Windows argv quoting for a single -Command argument, including quotes and trailing backslashes.
  static string QuoteArgument(string line) {
    var quoted = new StringBuilder("\"");
    int slashes = 0;
    foreach (char c in line) {
      if (c == '\\') { slashes++; continue; }
      quoted.Append('\\', c == '"' ? slashes * 2 + 1 : slashes);
      quoted.Append(c);
      slashes = 0;
    }
    return quoted.Append('\\', slashes * 2).Append('"').ToString();
  }
}
