using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

// An interactive command line on this PC, for the page's local terminal: cmd.exe or PowerShell on a Windows
// pseudo console (ConPTY, Windows 10 1809 and later), so that colours, the arrow keys, Ctrl+C and programs that
// never exit by themselves (a dev server) behave as they do in a console window. Bytes in, bytes out; the session
// carries them over the connection it already has, so the PC needs no SSH server and no open port.
internal sealed class PseudoTerminal : IDisposable {
  [StructLayout(LayoutKind.Sequential)]
  struct COORD { public short X, Y; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb;
    public string lpReserved, lpDesktop, lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread;
    public int dwProcessId, dwThreadId;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, IntPtr attributes, int size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern int CreatePseudoConsole(COORD size, SafeFileHandle input, SafeFileHandle output, uint flags, out IntPtr console);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern int ResizePseudoConsole(IntPtr console, COORD size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern void ClosePseudoConsole(IntPtr console);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcess(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes,
    bool inherit, uint flags, IntPtr environment, string directory, ref STARTUPINFOEX startup, out PROCESS_INFORMATION process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);

  const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  static readonly IntPtr PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = (IntPtr)0x00020016;

  readonly object gate = new object();
  IntPtr console, process, attributes;
  int pid;
  FileStream input, output;
  bool closed;

  static COORD Size(int cols, int rows) {
    return new COORD { X = (short)Math.Max(20, Math.Min(500, cols)), Y = (short)Math.Max(5, Math.Min(300, rows)) };
  }

  /// <summary>Starts the shell in `folder`. `data` gets what it prints; `exited` its exit code, once.</summary>
  public PseudoTerminal(string folder, bool powershell, int cols, int rows, Action<byte[]> data, Action<int> exited) {
    SafeFileHandle inRead = null, inWrite = null, outRead = null, outWrite = null;
    try {
      if (!CreatePipe(out inRead, out inWrite, IntPtr.Zero, 0) || !CreatePipe(out outRead, out outWrite, IntPtr.Zero, 0))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      int result;
      try { result = CreatePseudoConsole(Size(cols, rows), inRead, outWrite, 0, out console); }
      catch (EntryPointNotFoundException) { throw new IOException("Needs Windows 10 1809 or later / 需要 Windows 10 1809 或更新版本"); }
      if (result != 0) throw new Win32Exception(result);

      IntPtr size = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
      attributes = Marshal.AllocHGlobal(size);
      if (!InitializeProcThreadAttributeList(attributes, 1, 0, ref size)) throw new Win32Exception(Marshal.GetLastWin32Error());
      if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, console, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
        throw new Win32Exception(Marshal.GetLastWin32Error());

      var startup = new STARTUPINFOEX();
      startup.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
      startup.lpAttributeList = attributes;
      string exe = Path.Combine(Environment.SystemDirectory, powershell ? @"WindowsPowerShell\v1.0\powershell.exe" : "cmd.exe");
      var line = new StringBuilder("\"" + exe + "\"" + (powershell ? " -NoLogo" : ""));
      PROCESS_INFORMATION started;
      if (!CreateProcess(exe, line, IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, folder, ref startup, out started))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      CloseHandle(started.hThread);
      process = started.hProcess;
      pid = started.dwProcessId;

      // The pseudo console holds its own copies of these two ends; ours must go, or reading never sees the end.
      inRead.Dispose();
      outWrite.Dispose();
      inRead = outWrite = null;
      input = new FileStream(inWrite, FileAccess.Write, 1, false);
      output = new FileStream(outRead, FileAccess.Read, 4096, false);
      inWrite = outRead = null;
    } catch {
      foreach (var handle in new[] { inRead, inWrite, outRead, outWrite }) if (handle != null) handle.Dispose();
      Dispose();
      throw;
    }

    var reader = new Thread(() => {
      var buffer = new byte[8192];
      try {
        for (;;) {
          int count = output.Read(buffer, 0, buffer.Length);
          if (count <= 0) break;
          var chunk = new byte[count];
          Buffer.BlockCopy(buffer, 0, chunk, 0, count);
          data(chunk);
        }
      } catch (IOException) {} catch (ObjectDisposedException) {} catch (OperationCanceledException) {}
    }) { IsBackground = true };
    reader.Start();

    var waiter = new Thread(() => {
      IntPtr handle = process;
      WaitForSingleObject(handle, 0xFFFFFFFF);
      uint code;
      int exit = GetExitCodeProcess(handle, out code) ? unchecked((int)code) : -1;
      // Closing the pseudo console flushes what is left and ends the reader.
      Release(false);
      reader.Join(3000);
      // Closed here and nowhere else, so it is never closed under this thread's own wait.
      CloseHandle(handle);
      try { exited(exit); } catch (Exception) {}
    }) { IsBackground = true };
    waiter.Start();
  }

  public void Write(byte[] bytes) {
    lock (gate) {
      if (closed || input == null) return;
      try {
        input.Write(bytes, 0, bytes.Length);
        input.Flush();
      } catch (IOException) {} catch (ObjectDisposedException) {}
    }
  }

  public void Resize(int cols, int rows) {
    lock (gate) {
      if (!closed && console != IntPtr.Zero) ResizePseudoConsole(console, Size(cols, rows));
    }
  }

  void Release(bool kill) {
    lock (gate) {
      if (closed) return;
      closed = true;
      if (kill && pid != 0) {
        // The shell's children too (a dev server started from it), as stopping a one-off command does.
        try {
          using (var stop = Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"),
              "/PID " + pid + " /T /F") { UseShellExecute = false, CreateNoWindow = true })) stop.WaitForExit(5000);
        } catch (Exception) {}
      }
      if (console != IntPtr.Zero) ClosePseudoConsole(console);
      console = IntPtr.Zero;
      if (input != null) input.Dispose();
      if (output != null) output.Dispose();
      if (attributes != IntPtr.Zero) {
        DeleteProcThreadAttributeList(attributes);
        Marshal.FreeHGlobal(attributes);
        attributes = IntPtr.Zero;
      }
    }
  }

  public void Dispose() { Release(true); }
}
