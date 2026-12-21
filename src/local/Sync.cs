using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

using Manifest = System.Collections.Generic.Dictionary<string, string>;

// A new pairing starts with no common ancestor. Only a path seen on both sides can propagate a deletion.
internal sealed class ProjectSync : IDisposable {
  static readonly HashSet<string> Blocked = new HashSet<string>((
    ".git .hg .svn .claude .codex .cursor .mcp.json .mirrormix .mirrormixcloud mirrormix.config.json " +
    ".ssh .aws .azure .gnupg .kube .docker .netrc _netrc .npmrc .pypirc .git-credentials .gitconfig " +
    "credentials.json secrets.json auth.json node_modules .venv __pycache__ .cache .next dist build coverage").Split(' '));
  static readonly Regex Secret = new Regex(@"^(\.env|\.mirrormix-|id_(rsa|dsa|ecdsa|ed25519))|\.(key|pem|pfx|p12|jks|keystore)$");
  static readonly Regex Device = new Regex(@"^(con|prn|aux|nul|conin\$|conout\$|(lpt|com)[0-9¹²³]) *(\.|$)|~[0-9]+(\.|$)");
  const int MaxFile = 8388608;
  readonly string root, rootId, state;
  readonly HttpClient http;
  readonly CancellationToken cancellation;
  readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
  Manifest baseline;
  string[] rules;
  string mirror;
  public Action<string, int, int, int, int> Progress;
  sealed class Access {
    public string[] exclude { get; set; }
    public string mirror { get; set; }
  }

  public ProjectSync(string origin, string id, string token, string folder, string folderId, string stateFile, CancellationToken cancellation) {
    root = folder;
    rootId = folderId;
    state = stateFile;
    this.cancellation = cancellation;
    baseline = File.Exists(state) ? json.Deserialize<Manifest>(File.ReadAllText(state)) : new Manifest();
    http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false });
    http.BaseAddress = new Uri(origin + "/api/local/projects/" + Uri.EscapeDataString(id) + "/");
    http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
    http.DefaultRequestHeaders.Add("X-Local-Client", "mirror");
    http.MaxResponseContentBufferSize = json.MaxJsonLength;
  }

  public void Dispose() { http.Dispose(); }

  public string CheckAccess() {
    var access = Request<Access>("");
    if (access.exclude == null) throw new IOException("Missing exclusion rules / 缺少排除规则");
    rules = access.exclude;
    mirror = access.mirror;
    if (FolderId(root) != rootId) throw new IOException("Folder replaced / 文件夹已变更");
    return mirror;
  }

  T Request<T>(string suffix, object body = null, bool checkDeleted = false) {
    var url = suffix == "" ? http.BaseAddress.AbsoluteUri.TrimEnd('/') : suffix;
    using (var req = new HttpRequestMessage(body == null ? HttpMethod.Get : HttpMethod.Put, url)) {
      if (suffix != "" && mirror != null) req.Headers.Add("X-Local-Mirror", mirror);
      if (body != null) req.Content = new StringContent(json.Serialize(body), Encoding.UTF8, "application/json");
      using (var response = http.SendAsync(req, cancellation).GetAwaiter().GetResult()) {
        var raw = response.Content.ReadAsStringAsync().GetAwaiter().GetResult();
        if (checkDeleted && (int)response.StatusCode == 404 && Lookup(json.Deserialize<Manifest>(raw), "error") == "local_missing") {
          return default(T);
        }
        if (!response.IsSuccessStatusCode) {
          throw new IOException("HTTP " + (int)response.StatusCode + " " + raw.Substring(0, Math.Min(raw.Length, 120)));
        }
        return json.Deserialize<T>(raw);
      }
    }
  }

  // Match src/shared/local.ts. Check every remote path locally even if the server has already filtered it.
  internal static bool Excluded(string path, string[] rules) {
    string lower = path.ToLowerInvariant();
    var parts = lower.Split('/');
    if (path.Length > 1024 || parts.Length > 64 || parts.Any(p =>
        p.Length == 0 || p.Length > 255 || p.EndsWith(" ") || p.EndsWith(".") ||
        p.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || Device.IsMatch(p) || Blocked.Contains(p) || Secret.IsMatch(p))) return true;
    foreach (string raw in rules) {
      string pattern = Regex.Replace(raw.Trim().Replace('\\', '/'), @"^\.?/", "").TrimEnd('/').ToLowerInvariant();
      if (pattern == "") continue;
      if (pattern.StartsWith("*")) {
        if (parts.Any(p => p.EndsWith(pattern.Substring(1), StringComparison.Ordinal))) return true;
      } else if (pattern.Contains("/") ? lower == pattern || lower.StartsWith(pattern + "/", StringComparison.Ordinal) : parts.Contains(pattern)) {
        return true;
      }
    }
    return false;
  }

  static bool Link(FileAttributes attr) { return (attr & FileAttributes.ReparsePoint) != 0; }

  string SafePath(string relative) {
    if (Excluded(relative, rules) || FolderId(root) != rootId) throw new IOException(relative);
    string path = root;
    foreach (string part in relative.Split('/')) {
      path = Path.Combine(path, part);
      try {
        if (Link(File.GetAttributes(path))) throw new IOException(relative);
      } catch (FileNotFoundException) {
      } catch (DirectoryNotFoundException) {}
    }
    return path;
  }

  static string Hash(byte[] data) {
    using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(data)).Replace("-", "").ToLowerInvariant();
  }

  [StructLayout(LayoutKind.Sequential)]
  struct FileInfo {
    public uint Attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Modified;
    public uint Volume, SizeHigh, SizeLow, Links, IdHigh, IdLow;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFile(string name, uint access, FileShare share, IntPtr security,
    FileMode creation, uint flags, IntPtr template);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo info);

  // A replacement folder at the same path is not permission to delete or publish its contents.
  internal static string FolderId(string folder) {
    if (Link(File.GetAttributes(folder))) throw new IOException(folder);
    using (var handle = CreateFile(folder, 0, FileShare.ReadWrite, IntPtr.Zero, FileMode.Open, 0x02000000, IntPtr.Zero)) {
      FileInfo info;
      if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info)) throw new IOException(folder);
      return info.Volume + "-" + info.IdHigh + "-" + info.IdLow + "-" + info.Created.dwHighDateTime + "-" + info.Created.dwLowDateTime;
    }
  }

  static byte[] Read(string file) {
    using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read)) {
      FileInfo info;
      if (!GetFileInformationByHandle(stream.SafeFileHandle, out info) || info.Links != 1) {
        throw new IOException("Linked file / 硬链接文件: " + file);
      }
      if (stream.Length > MaxFile) throw new IOException("> 8 MiB: " + file);
      using (var reader = new BinaryReader(stream)) return reader.ReadBytes((int)stream.Length);
    }
  }

  void Scan(string relative, Manifest local, ref long bytes) {
    foreach (string path in Directory.EnumerateFileSystemEntries(relative == "" ? root : SafePath(relative))) {
      cancellation.ThrowIfCancellationRequested();
      string sub = (relative == "" ? "" : relative + "/") + Path.GetFileName(path);
      if (Excluded(sub, rules)) continue;
      var attr = File.GetAttributes(path);
      if (Link(attr)) continue;
      if ((attr & FileAttributes.Directory) != 0) {
        Scan(sub, local, ref bytes);
      } else {
        var data = Read(path);
        bytes += data.Length;
        if (bytes > 256 * 1024 * 1024 || local.Count >= 5000) throw new IOException("> 256 MiB / 5000 files 文件");
        local.Add(sub, Hash(data));
      }
    }
  }

  static string Lookup(Manifest files, string key) { string value; return files.TryGetValue(key, out value) ? value : null; }

  void Pull(string path, string previous, string hash) {
    byte[] data = null;
    // Exclusions or remote contents may have changed since the manifest was generated.
    var result = Request<Manifest>("file?path=" + Uri.EscapeDataString(path), null, hash == null);
    if (hash == null) {
      if (result != null) throw new IOException(path);
    } else {
      data = Convert.FromBase64String(result["data"]);
      if (data.Length > MaxFile || Hash(data) != hash) throw new IOException(path);
    }
    Replace(path, previous, data);
  }

  public object Direct(Dictionary<string, string> message) {
    CheckAccess();
    if (message["op"] == "list") {
      var files = new Manifest();
      long total = 0;
      Scan("", files, ref total);
      return files;
    }
    string path = message["path"];
    string file = SafePath(path);
    if (message["op"] == "read") {
      byte[] content = Read(file);
      return new { hash = Hash(content), data = Convert.ToBase64String(content) };
    }
    if (message["op"] != "write") throw new IOException("local_invalid");
    string previous = message["base"];
    byte[] next = message["data"] == null ? null : Convert.FromBase64String(message["data"]);
    if (next != null && next.Length > MaxFile) throw new IOException("local_too_large");
    if (previous == null && File.Exists(file)) throw new IOException("local_conflict");
    if (next != null || previous != null) Replace(path, previous, next);
    return new { hash = next == null ? null : Hash(next) };
  }

  void Replace(string path, string previous, byte[] data) {
    var file = SafePath(path);
    var parent = Path.GetDirectoryName(file);
    if (data != null) Directory.CreateDirectory(parent);
    var temp = Path.Combine(parent, ".mirrormix-" + Guid.NewGuid().ToString("N"));
    try {
      if (data != null) File.WriteAllBytes(temp, data);
      cancellation.ThrowIfCancellationRequested();
      if (previous == null) {
        File.Move(temp, SafePath(path));
      } else {
        if (Hash(Read(SafePath(path))) != previous) throw new IOException("local_conflict");
        if (data == null) File.Delete(file);
        else File.Replace(temp, file, null);
      }
    } finally {
      if (File.Exists(temp)) File.Delete(temp);
    }
  }

  public void Run(Func<string, bool?> resolve = null, string approvedMirror = null) {
    if (CheckAccess() != approvedMirror) throw new IOException("Sync mode changed / 同步设置已变更");
    if (Progress != null) Progress("scanning", 0, 0, 0, 0);
    var local = new Manifest();
    long bytes = 0;
    Scan("", local, ref bytes);
    var cloud = Request<Manifest>("manifest");
    var paths = local.Keys.Union(cloud.Keys).Union(baseline.Keys).Where(p => !Excluded(p, rules)).ToList();
    var duplicates = paths.GroupBy(p => p, StringComparer.OrdinalIgnoreCase).FirstOrDefault(g => g.Count() > 1);
    if (duplicates != null) throw new IOException("Case conflict / 大小写冲突: " + duplicates.Key);
    string conflict = null;
    int total = paths.Count(p => Lookup(local, p) != Lookup(cloud, p));
    int uploaded = 0, downloaded = 0, conflicts = 0;
    bool dirty = false;
    try {
      foreach (var path in paths) {
        cancellation.ThrowIfCancellationRequested();
        string before = Lookup(baseline, path), here = Lookup(local, path), there = Lookup(cloud, path);
        if (here != there) {
          // Do not treat a skipped symlink as a deletion.
          string file = SafePath(path);
          bool push = before == there;
          if (!push && before != here) {
            bool? localWins = null;
            if (resolve != null) {
              var details = path + "\r\n\r\nLocal / 本机: " + (here ?? "Deleted / 已删除") +
                "\r\nCloud / 云端: " + (there ?? "Deleted / 已删除");
              localWins = resolve(details);
            }
            if (!localWins.HasValue) {
              resolve = null;
              conflict = conflict ?? path;
              conflicts++;
              continue;
            }
            push = localWins.Value;
            cancellation.ThrowIfCancellationRequested();
          }
          if (push) {
            if (Progress != null) Progress("upload", total, uploaded, downloaded, conflicts);
            byte[] content = here == null ? null : Read(file);
            if (content == null ? File.Exists(file) || Directory.Exists(file) : Hash(content) != here) throw new IOException(path);
            var reply = Request<Manifest>("file", new { path, @base = there, data = content == null ? null : Convert.ToBase64String(content) });
            if (reply["hash"] != here) throw new IOException(path);
            uploaded++;
          } else {
            if (Progress != null) Progress("download", total, uploaded, downloaded, conflicts);
            Pull(path, here, there);
            here = there;
            downloaded++;
          }
        }
        if (before == here) continue;
        if (here == null) baseline.Remove(path);
        else baseline[path] = here;
        dirty = true;
      }
    } finally {
      if (dirty) {
        File.WriteAllText(state + ".tmp", json.Serialize(baseline));
        if (File.Exists(state)) File.Replace(state + ".tmp", state, null);
        else File.Move(state + ".tmp", state);
      }
    }
    if (Progress != null) Progress(conflict == null ? "done" : "conflict", total, uploaded, downloaded, conflicts);
    if (conflict != null) throw new IOException("Conflict, click Resolve on the PC / 请在本机点击「处理冲突」: " + conflict);
  }
}
