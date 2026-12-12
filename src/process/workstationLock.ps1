$ErrorActionPreference = "Stop"
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class AimissLock {
  [DllImport("user32.dll", SetLastError=true)]
  public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
  [DllImport("user32.dll")]
  public static extern bool CloseDesktop(IntPtr hDesktop);
  // A locked session shows its lock screen through LogonUI.exe, running in that same session. The WTS
  // SessionFlags value used here before is not trustworthy: it read 1 ("locked" by the old reading, but
  // WTS_SESSIONSTATE_UNLOCK in Microsoft's definition) in an unlocked Remote Desktop session, which sent every
  // Codex message to the daemon queue, and that queue refuses to start from an elevated process.
  public static bool LockScreenShown() {
    int mine = System.Diagnostics.Process.GetCurrentProcess().SessionId;
    foreach (var process in System.Diagnostics.Process.GetProcessesByName("LogonUI")) {
      try { if (process.SessionId == mine) return true; } catch { } finally { process.Dispose(); }
    }
    return false;
  }
  public static bool IsLocked() {
    IntPtr desk = OpenInputDesktop(0, false, 0x0001);
    if (desk == IntPtr.Zero) return true;
    CloseDesktop(desk);
    return LockScreenShown();
  }
}
"@

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $locked = "0"
  try { if ([AimissLock]::IsLocked()) { $locked = "1" } } catch { $locked = "0" }
  [Console]::Out.WriteLine($locked)
  [Console]::Out.Flush()
}
