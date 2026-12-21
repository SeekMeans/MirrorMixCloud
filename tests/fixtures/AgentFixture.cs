using System;
using System.Linq;
using System.Text;
using System.Threading;

// Exercise the shipped transport and sync code in a temporary directory. Approve only fixed fixture commands.
internal static class AgentFixture {
  static bool declineFirstMirror = true;
  static bool Confirm(string prompt, CancellationToken token) {
    Console.WriteLine(prompt);
    if (declineFirstMirror && prompt.Contains("Sync files both ways with this account")) {
      declineFirstMirror = false;
      return false;
    }
    return prompt.Contains("Sync files both ways") || prompt.Contains("Remote compute:") ||
      prompt.Contains("Capture this site") || prompt.EndsWith("type example.txt") ||
      prompt.EndsWith("Get-Content \"example.txt\"") ||
      prompt.EndsWith("echo 测试") || prompt.EndsWith("ping -n 20 127.0.0.1");
  }

  public static int Main(string[] args) {
    Console.OutputEncoding = Encoding.UTF8;
    var item = new Binding(args[2]) { Origin = args[0], Folder = args[1], Id = "fixture" };
    var session = new Session(item, Console.WriteLine, Confirm, (prompt, token) => {
      if (prompt.Contains("keep-local.txt")) return true;
      if (prompt.Contains("keep-cloud.txt")) return false;
      return null;
    });
    session.Resolve();
    try {
      using (var lifetime = new CancellationTokenSource(TimeSpan.FromSeconds(20))) {
        session.Run(args[3], false, lifetime.Token);
      }
    } catch (Exception e) {
      Console.WriteLine(e);
      if (!session.Connected) return 1;
    }
    var saved = Binding.Load(args[2]).Single();
    return saved.Token == item.Token && saved.FolderId == item.FolderId && saved.Origin == item.Origin ? 0 : 2;
  }
}
