$ErrorActionPreference = "Stop"
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms

Add-Type -Namespace AgyWin -Name Native -MemberDefinition @"
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
[DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
[DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr hDesktop);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll", EntryPoint="GetWindowLong")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
[DllImport("user32.dll", EntryPoint="SetWindowLong")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
[DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
[StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
[DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT point);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extraInfo);
"@

function Test-WorkstationLocked {
  $desk = [AgyWin.Native]::OpenInputDesktop(0, $false, 0x0001)
  if ($desk -eq [IntPtr]::Zero) { return $true }
  [void][AgyWin.Native]::CloseDesktop($desk)
  return $false
}

$GWL_EXSTYLE = -20
$WS_EX_LAYERED = 0x80000
$WS_EX_TRANSPARENT = 0x20
$script:savedStyles = @{}

function Show-IfMinimized($win) {
  try {
    $handle = [IntPtr]$win.Current.NativeWindowHandle
    if ($handle -eq [IntPtr]::Zero -or -not [AgyWin.Native]::IsIconic($handle)) { return $null }
    try {
      $style = [AgyWin.Native]::GetWindowLong($handle, $GWL_EXSTYLE)
      $script:savedStyles[[string]$handle] = $style
      [void][AgyWin.Native]::SetWindowLong($handle, $GWL_EXSTYLE, ($style -bor $WS_EX_LAYERED -bor $WS_EX_TRANSPARENT))
      [void][AgyWin.Native]::SetLayeredWindowAttributes($handle, 0, 0, 2)
    } catch { }
    [void][AgyWin.Native]::ShowWindow($handle, 4)
    return $handle
  } catch {
    return $null
  }
}

function Restore-Look($handle) {
  $key = [string]$handle
  if (-not $script:savedStyles.ContainsKey($key)) { return }
  $style = $script:savedStyles[$key]
  $script:savedStyles.Remove($key)
  try {
    [void][AgyWin.Native]::SetWindowLong([IntPtr]$handle, $GWL_EXSTYLE, $style)
    if ($style -band $WS_EX_LAYERED) { [void][AgyWin.Native]::SetLayeredWindowAttributes([IntPtr]$handle, 0, 255, 2) }
  } catch { }
}

function Reveal-Shown($shown) {
  foreach ($handle in $shown) { Restore-Look $handle }
}

function Restore-Minimized($shown) {
  foreach ($handle in $shown) {
    try { [void][AgyWin.Native]::ShowWindow([IntPtr]$handle, 7) } catch { }
    Restore-Look $handle
  }
}

$script:sendLog = Join-Path $env:USERPROFILE ".mirrormixcloud\antigravity-window.log"
function Log-Send([string]$what) {
  try {
    $dir = Split-Path -Parent $script:sendLog
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    if ((Test-Path $script:sendLog) -and (Get-Item $script:sendLog).Length -gt 200KB) { Remove-Item $script:sendLog -Force }
    $line = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss.fff") + " [antigravity] " + $what
    Add-Content -Path $script:sendLog -Value $line -Encoding UTF8
  } catch { }
}

$script:frontBefore = [IntPtr]::Zero
$script:touched = @()
function Give-Front {
  $prev = $script:frontBefore
  if ($prev -eq [IntPtr]::Zero) { return }
  try {
    $now = [AgyWin.Native]::GetForegroundWindow()
    if ($now -eq $prev) { return }
    if (-not ($script:touched -contains [string]$now)) { return }
    $me = [AgyWin.Native]::GetCurrentThreadId()
    $owner = [uint32]0
    $their = [AgyWin.Native]::GetWindowThreadProcessId($now, [ref]$owner)
    $attached = $false
    if ($their -ne 0 -and $their -ne $me) { $attached = [AgyWin.Native]::AttachThreadInput($me, $their, $true) }
    try { [void][AgyWin.Native]::SetForegroundWindow($prev) } finally {
      if ($attached) { [void][AgyWin.Native]::AttachThreadInput($me, $their, $false) }
    }
  } catch { }
}

function Bring-Front($win) {
  try {
    $handle = [IntPtr]$win.Current.NativeWindowHandle
    if ($handle -eq [IntPtr]::Zero) { return }
    $now = [AgyWin.Native]::GetForegroundWindow()
    if ($now -eq $handle) { return }
    $me = [AgyWin.Native]::GetCurrentThreadId()
    $owner = [uint32]0
    $their = [AgyWin.Native]::GetWindowThreadProcessId($now, [ref]$owner)
    $attached = $false
    if ($their -ne 0 -and $their -ne $me) { $attached = [AgyWin.Native]::AttachThreadInput($me, $their, $true) }
    try { [void][AgyWin.Native]::SetForegroundWindow($handle) } finally {
      if ($attached) { [void][AgyWin.Native]::AttachThreadInput($me, $their, $false) }
    }
    Start-Sleep -Milliseconds 120
  } catch { }
}

function Emit($ok, $errorName, $text) {
  $payload = @{ id = $script:requestId; ok = $ok; error = $errorName; text = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$text)) }
  [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}

function Decode([string]$value) {
  return [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($value))
}

function Clean-Title([string]$value) {
  if (-not $value) { return "" }
  return (($value -replace '[\u200B-\u200D\uFEFF]', '' -replace '\s+', ' ').Trim())
}

function Same-Title([string]$active, [string]$wanted) {
  $a = Clean-Title $active
  $w = Clean-Title $wanted
  if (-not $a -or -not $w) { return $false }
  return $a -eq $w
}

$script:typed = New-Object System.Collections.Generic.List[string]
$script:typedFile = Join-Path $env:USERPROFILE ".mirrormixcloud\antigravity-typed.txt"
function Same-Words([string]$text) { return (($text -replace '\s+', ' ').Trim()) }
# What this tool has typed is remembered as a hash, never as the words themselves: enough to tell its own leftovers
# apart from something the person wrote, and nothing worth reading if the file is ever found.
function Hash-Words([string]$words) {
  $sha = [Security.Cryptography.SHA1]::Create()
  try { return [Convert]::ToBase64String($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($words))) } finally { $sha.Dispose() }
}
try {
  if (Test-Path $script:typedFile) {
    foreach ($entry in (Get-Content -Path $script:typedFile -Encoding UTF8)) {
      if ($entry.Trim()) { [void]$script:typed.Add($entry.Trim()) }
    }
  }
} catch { }
function Remember-Typed([string]$text) {
  $words = Same-Words $text
  if (-not $words) { return }
  $key = Hash-Words $words
  [void]$script:typed.Remove($key)
  $script:typed.Add($key)
  while ($script:typed.Count -gt 20) { $script:typed.RemoveAt(0) }
  # Kept on disk because this process is restarted often (every timeout, every server start). Without that, a draft
  # this tool left in the box looks like the person's own next time, and the page asks whether to replace words
  # nobody typed.
  try {
    $dir = Split-Path -Parent $script:typedFile
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    Set-Content -Path $script:typedFile -Value $script:typed -Encoding UTF8
  } catch { }
}
function Typed-Here([string]$draft, [string]$text) {
  $words = Same-Words $draft
  if (-not $words) { return $false }
  return [bool](($words -eq (Same-Words $text)) -or $script:typed.Contains((Hash-Words $words)))
}

function Find-AntigravityWindows {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $windows = $root.FindAll(
    [System.Windows.Automation.TreeScope]::Children,
    (New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Window))
  )
  $found = @()
  foreach ($win in $windows) {
    try { $processName = (Get-Process -Id $win.Current.ProcessId -ErrorAction Stop).ProcessName } catch { continue }
    if ($processName -ine 'Antigravity') { continue }
    $found += $win
  }
  return $found
}

function Find-ByType($scope, $type) {
  return $scope.FindAll(
    [System.Windows.Automation.TreeScope]::Descendants,
    (New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $type))
  )
}

function Click-Point($element) {
  try {
    $rect = $element.Current.BoundingRectangle
    if ($rect.Width -le 0 -or $rect.Height -le 0 -or [double]::IsInfinity($rect.X) -or [double]::IsInfinity($rect.Y)) { return $false }
    $x = [int][Math]::Round($rect.X + [Math]::Min(80, [Math]::Max(12, $rect.Width / 2)))
    $y = [int][Math]::Round($rect.Y + ($rect.Height / 2))
    $before = New-Object AgyWin.Native+POINT
    [void][AgyWin.Native]::GetCursorPos([ref]$before)
    [void][AgyWin.Native]::SetCursorPos($x, $y)
    [AgyWin.Native]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    [AgyWin.Native]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 120
    [void][AgyWin.Native]::SetCursorPos($before.X, $before.Y)
    return $true
  } catch {
    return $false
  }
}

function Invoke-Control($item) {
  try {
    $item.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    return $true
  } catch { }
  try {
    $item.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select()
    return $true
  } catch { }
  return (Click-Point $item)
}

# What is in the editor right now. The chat composer answers on both patterns and the two disagree: ValuePattern is
# empty while TextPattern hands back the placeholder (the element's own name) as if it were content, so the longer of
# the two is the real answer once the placeholder has been thrown away.
function Get-EditorText($el) {
  $value = ""
  try {
    $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($vp) { $value = [string]$vp.Current.Value }
  } catch { }
  $text = ""
  try {
    $tp = $el.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern)
    if ($tp) { $text = [string]$tp.DocumentRange.GetText(500) }
  } catch { }
  try {
    if ((Clean-Title $text) -eq (Clean-Title ([string]$el.Current.Name))) { $text = "" }
  } catch { }
  if ($value.Trim().Length -ge $text.Trim().Length) { return $value }
  return $text
}

function Has-Draft([string]$text, [string]$placeholder) {
  $t = ($text -replace '[\u200B-\u200D\uFEFF]', '').Trim()
  $p = ($placeholder -replace '[\u200B-\u200D\uFEFF]', '').Trim()
  if (-not $t) { return $false }
  if ($p -and $t -eq $p) { return $false }
  return $true
}

# Locates Antigravity's main chat input box. In today's app that box is a contenteditable named "Message input",
# which UI Automation reports as a ComboBox (it has an @-mention popup) and never as an Edit — so searching Edit
# alone finds nothing of the chat. Worse, the same window hosts the agent's own browser, and the pages open in it
# bring inputs of their own: picking "the bottom-most Edit" once landed on a web login form's password box. A
# candidate is therefore accepted only when its name or class says it is the composer; typing someone's message
# into a stranger's web form is a good deal worse than not sending it.
function Find-Prompt($win) {
  $winRect = $win.Current.BoundingRectangle
  $candidates = @()
  foreach ($type in @([System.Windows.Automation.ControlType]::ComboBox, [System.Windows.Automation.ControlType]::Edit, [System.Windows.Automation.ControlType]::Document)) {
    foreach ($el in (Find-ByType $win $type)) {
      try {
        if (-not $el.Current.IsEnabled -or $el.Current.IsOffscreen -or -not $el.Current.IsKeyboardFocusable) { continue }
        $name = [string]$el.Current.Name
        $cls = [string]$el.Current.ClassName
        $aid = [string]$el.Current.AutomationId
        # Fields of a page in the embedded browser, and search/filter boxes: enabled and bottom-most as well.
        if ($name -match '(?i)(password|user ?name|search|filter|find|e-?mail|密码|用户名|账号|搜索|查找|筛选)') { continue }
        if ($aid -match '(?i)(password|login|user|search|e-?mail)') { continue }
        $rect = $el.Current.BoundingRectangle
        if ($rect.Width -lt 160 -or $rect.Height -lt 16) { continue }
        # A Document the size of the window is the webview wrapper, not an editor.
        if ($type -eq [System.Windows.Automation.ControlType]::Document -and $rect.Height -gt ($winRect.Height * 0.6)) { continue }
        $score = 0
        if ((Clean-Title $name) -eq 'Message input') { $score += 1000000 }
        elseif ($cls -match 'cursor-text') { $score += 500000 }
        elseif ($name -match '(Ask|Message|Prompt|Write|Chat|Reply|Type|Anything|输入|消息|发送|询问|对话)') { $score += 10000 }
        else { continue }
        $score += $rect.Y + $rect.Height
        $candidates += [pscustomobject]@{ El = $el; Score = $score }
      } catch { }
    }
  }
  if ($candidates.Count -eq 0) { return $null }
  return ($candidates | Sort-Object -Property Score -Descending | Select-Object -First 1).El
}

function Is-ConversationActive($win, [string]$title) {
  if (-not $title) { return $false }
  try {
    $wName = Clean-Title $win.Current.Name
    if ($wName -eq (Clean-Title $title) -or $wName.StartsWith((Clean-Title $title) + " - ") -or $wName.EndsWith(" - " + (Clean-Title $title))) {
      return $true
    }
  } catch { }
  $winRect = $win.Current.BoundingRectangle
  $mainLeft = $winRect.X + ($winRect.Width * 0.18)
  $topBand = $winRect.Y + 130
  foreach ($type in @([System.Windows.Automation.ControlType]::Button, [System.Windows.Automation.ControlType]::Text, [System.Windows.Automation.ControlType]::Document)) {
    foreach ($el in (Find-ByType $win $type)) {
      try {
        if ($el.Current.IsOffscreen) { continue }
        $name = Clean-Title $el.Current.Name
        if (-not $name) { continue }
        if ($type -eq [System.Windows.Automation.ControlType]::Document) {
          if ($name -eq (Clean-Title $title) -or $name.StartsWith((Clean-Title $title) + " - ")) { return $true }
          continue
        }
        $rect = $el.Current.BoundingRectangle
        if ($rect.X -ge $mainLeft -and $rect.Y -le $topBand -and (Same-Title $name $title)) {
          return $true
        }
      } catch { }
    }
  }
  return $false
}

function Is-SidebarRowMatch([string]$rawName, [string]$title) {
  $name = Clean-Title $rawName
  $want = Clean-Title $title
  if (-not $name -or -not $want) { return $false }
  if ($name -eq $want) { return $true }
  if (-not $name.StartsWith($want)) { return $false }
  $rest = $name.Substring($want.Length).Trim()
  if (-not $rest) { return $true }
  # Sidebar row can append a short badge/time/status after the title.
  if ($rest.Length -le 40 -and $rest -match '^([·•\-–|,\s]*(Running|Idle|Unread|Active|Waiting|Just now|Now|\d+\s*(s|m|h|d|mo|wk|min|hr)|刚刚|\d+\s*(秒|分钟|小时|天)前|运行中|等待))') {
    return $true
  }
  return $false
}

function Select-Session($win, [string]$title) {
  if (Is-ConversationActive $win $title) { return $true }
  $winRect = $win.Current.BoundingRectangle
  $sidebarRight = $winRect.X + [Math]::Max(420, $winRect.Width * 0.42)
  $exact = $null
  $partial = $null

  foreach ($type in @([System.Windows.Automation.ControlType]::Button, [System.Windows.Automation.ControlType]::ListItem, [System.Windows.Automation.ControlType]::TreeItem, [System.Windows.Automation.ControlType]::TabItem, [System.Windows.Automation.ControlType]::Hyperlink)) {
    foreach ($el in (Find-ByType $win $type)) {
      try {
        if (-not $el.Current.IsEnabled -or $el.Current.IsOffscreen) { continue }
        $rect = $el.Current.BoundingRectangle
        if ($rect.Width -le 0 -or $rect.Height -le 0 -or $rect.X -gt $sidebarRight) { continue }
        $name = Clean-Title $el.Current.Name
        if (-not $name) { continue }
        if ($name -eq (Clean-Title $title)) { $exact = $el; break }
        if (-not $partial -and (Is-SidebarRowMatch $name $title)) { $partial = $el }
      } catch { }
    }
    if ($exact) { break }
  }

  # Fallback: sidebar row text node inside a clickable div/group.
  if (-not $exact -and -not $partial) {
    foreach ($el in (Find-ByType $win ([System.Windows.Automation.ControlType]::Text))) {
      try {
        if ($el.Current.IsOffscreen) { continue }
        $rect = $el.Current.BoundingRectangle
        if ($rect.Width -le 0 -or $rect.Height -le 0 -or $rect.X -gt $sidebarRight) { continue }
        $name = Clean-Title $el.Current.Name
        if ($name -eq (Clean-Title $title)) { $exact = $el; break }
      } catch { }
    }
  }

  $chosen = if ($exact) { $exact } else { $partial }
  if (-not $chosen) { return $false }

  # Walk up to an invokable parent if we matched a Text node.
  $target = $chosen
  if ($chosen.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text) {
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $p = $walker.GetParent($chosen)
    for ($hop = 0; $p -and $hop -lt 4; $hop++) {
      if ($p.Current.ControlType -in @([System.Windows.Automation.ControlType]::Button, [System.Windows.Automation.ControlType]::ListItem, [System.Windows.Automation.ControlType]::TreeItem, [System.Windows.Automation.ControlType]::Hyperlink)) {
        $target = $p
        break
      }
      $p = $walker.GetParent($p)
    }
  }

  if (-not (Invoke-Control $target)) { return $false }
  Start-Sleep -Milliseconds 350
  $deadline = [DateTime]::UtcNow.AddSeconds(3)
  do {
    if ((Is-ConversationActive $win $title) -or (Find-Prompt $win)) { return $true }
    Start-Sleep -Milliseconds 120
  } while ([DateTime]::UtcNow -lt $deadline)
  return [bool](Find-Prompt $win)
}

function Find-ComposerButton($prompt, [string[]]$patterns) {
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $scope = $walker.GetParent($prompt)
  for ($depth = 0; $scope -and $depth -lt 8; $depth++) {
    foreach ($button in (Find-ByType $scope ([System.Windows.Automation.ControlType]::Button))) {
      try {
        if (-not $button.Current.IsEnabled -or $button.Current.IsOffscreen) { continue }
        $name = Clean-Title $button.Current.Name
        if (-not $name) { continue }
        foreach ($pat in $patterns) {
          if ($name -match $pat) { return $button }
        }
      } catch { }
    }
    if ($scope.Current.ControlType -eq [System.Windows.Automation.ControlType]::Document) { break }
    $scope = $walker.GetParent($scope)
  }
  return $null
}

function Paste-IntoComposer($win, $prompt, [string]$text, [bool]$clearFirst) {
  Bring-Front $win
  try { $prompt.SetFocus() } catch { [void](Click-Point $prompt) }
  Start-Sleep -Milliseconds 120
  $hadText = $false
  $savedClip = ""
  try {
    if ([System.Windows.Forms.Clipboard]::ContainsText()) {
      $hadText = $true
      $savedClip = [System.Windows.Forms.Clipboard]::GetText()
    }
  } catch { }
  try {
    [System.Windows.Forms.Clipboard]::SetText($text)
    if ($clearFirst) {
      [System.Windows.Forms.SendKeys]::SendWait('^a')
      Start-Sleep -Milliseconds 50
    }
    [System.Windows.Forms.SendKeys]::SendWait('^v')
    Start-Sleep -Milliseconds 220
  } finally {
    try {
      if ($hadText) { [System.Windows.Forms.Clipboard]::SetText($savedClip) }
      else { [System.Windows.Forms.Clipboard]::Clear() }
    } catch { }
  }
}

function Dump-WindowSummary($win) {
  if (-not $win) { Log-Send "dump: no Antigravity window"; return }
  try {
    Log-Send ("dump: window='" + $win.Current.Name + "'")
    $edits = @()
    foreach ($e in (Find-ByType $win ([System.Windows.Automation.ControlType]::Edit))) {
      $r = $e.Current.BoundingRectangle
      $edits += ("[Edit name='" + (Clean-Title $e.Current.Name) + "' x=" + [int]$r.X + " y=" + [int]$r.Y + " w=" + [int]$r.Width + " off=" + $e.Current.IsOffscreen + "]")
    }
    Log-Send ("dump edits: " + ($edits -join "; "))
    $btns = @()
    foreach ($b in (Find-ByType $win ([System.Windows.Automation.ControlType]::Button))) {
      $n = Clean-Title $b.Current.Name
      if ($n -and $btns.Count -lt 30) { $btns += $n }
    }
    Log-Send ("dump buttons: " + ($btns -join " | "))
    # Which box a message would be typed into, named the way the window names it: the one thing worth knowing when a
    # send goes astray, and readable without sending anything.
    $picked = Find-Prompt $win
    if ($picked) {
      $pr = $picked.Current.BoundingRectangle
      Log-Send ("dump composer: [" + $picked.Current.ControlType.ProgrammaticName + "] name='" + (Clean-Title $picked.Current.Name) +
        "' x=" + [int]$pr.X + " y=" + [int]$pr.Y + " w=" + [int]$pr.Width + " draft=" + (Has-Draft (Get-EditorText $picked) $picked.Current.Name))
    } else {
      Log-Send "dump composer: none found"
    }
  } catch { }
}

# Loose at the end on purpose: the app labels these buttons with their shortcut too ("Cancel (Ctrl+D)"), which an
# anchored exact name never matched.
$SEND_PATTERNS = @('^Send\b', '^Submit\b', '^Queue\b', '^发送', '^提交', '^加入队列')
$STOP_PATTERNS = @('^Stop\b', '^Cancel\b', '^Interrupt\b', '^停止', '^中断', '^取消')

$shown = @()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  try {
    $script:requestId = ""
    $req = $line | ConvertFrom-Json
    if ($req.id) { $script:requestId = [string]$req.id }
    $title = Decode $req.title

    if ($req.op -in @("send", "stop", "dump")) {
      if (Test-WorkstationLocked) {
        Emit $false "locked" ""
        continue
      }
    }

    $windows = @(Find-AntigravityWindows)
    if ($windows.Count -eq 0) {
      Emit $false "missing" "no Antigravity window"
      continue
    }

    if ($req.op -eq "dump") {
      Dump-WindowSummary $windows[0]
      Emit $true "" ""
      continue
    }

    if ($req.op -ne "send" -and $req.op -ne "stop") {
      Emit $false "failed" "unknown op"
      continue
    }

    $shown = @()
    $script:frontBefore = [AgyWin.Native]::GetForegroundWindow()
    $script:touched = @()
    foreach ($candidate in $windows) {
      try { $script:touched += [string]$candidate.Current.NativeWindowHandle } catch { }
      $was = Show-IfMinimized $candidate
      if ($null -ne $was) { $shown += $was }
    }
    if ($shown.Count -gt 0) { Start-Sleep -Milliseconds 500 }

    $win = $null
    foreach ($candidate in $windows) {
      if (Is-ConversationActive $candidate $title) { $win = $candidate; break }
    }
    if (-not $win) {
      foreach ($candidate in $windows) {
        if (Select-Session $candidate $title) { $win = $candidate; break }
      }
    }
    if (-not $win) {
      Dump-WindowSummary $windows[0]
      Emit $false "unavailable" "conversation not found in Antigravity window"
      continue
    }

    $prompt = Find-Prompt $win
    if (-not $prompt) {
      Dump-WindowSummary $win
      Emit $false "missing" "composer not found"
      continue
    }

    if ($req.op -eq "stop") {
      $stopBtn = Find-ComposerButton $prompt $STOP_PATTERNS
      if (-not $stopBtn) {
        Emit $false "idle" ""
        continue
      }
      [void](Invoke-Control $stopBtn)
      if (@($shown).Count -gt 0) {
        Start-Sleep -Milliseconds 350
        Restore-Minimized @($shown)
        $shown = @()
      }
      Emit $true "" ""
      continue
    }

    $text = Decode $req.text
    $draft = Get-EditorText $prompt
    $hadExisting = Has-Draft $draft $prompt.Current.Name
    if ($hadExisting) {
      if (Typed-Here $draft $text) {
        Log-Send ("replaced previous helper text (length=" + $draft.Length + ")")
      } elseif ($req.replace) {
        Log-Send ("replaced draft at sender request (length=" + $draft.Length + ")")
      } else {
        Emit $false "draft" ("length=" + $draft.Length)
        continue
      }
    }

    Remember-Typed $text
    $usedValuePattern = $false
    try {
      $vp = $prompt.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
      if ($vp -and -not $vp.Current.IsReadOnly) {
        $vp.SetValue($text)
        Start-Sleep -Milliseconds 180
        $after = Get-EditorText $prompt
        if ((Same-Words $after) -eq (Same-Words $text)) { $usedValuePattern = $true }
      }
    } catch { }

    if (-not $usedValuePattern) {
      Paste-IntoComposer $win $prompt $text $hadExisting
    }

    Log-Send ("composer: name='" + (Clean-Title $prompt.Current.Name) + "' type=" + $prompt.Current.ControlType.ProgrammaticName + " byValue=" + $usedValuePattern)

    # Wait briefly for Send button to appear / enable.
    $how = ""
    $deadline = [DateTime]::UtcNow.AddSeconds(4)
    $revealAt = [DateTime]::UtcNow.AddSeconds(2)
    $send = $null
    do {
      $send = Find-ComposerButton $prompt $SEND_PATTERNS
      if ($send) { break }
      if (@($shown).Count -gt 0 -and $revealAt -and [DateTime]::UtcNow -ge $revealAt) {
        Reveal-Shown @($shown)
        $revealAt = $null
        $deadline = [DateTime]::UtcNow.AddSeconds(3)
      }
      Start-Sleep -Milliseconds 150
    } while ([DateTime]::UtcNow -lt $deadline)

    if ($send) {
      [void](Invoke-Control $send)
      $how = "the '" + (Clean-Title $send.Current.Name) + "' button"
      Start-Sleep -Milliseconds 250
    }
    # The box empties the moment a message goes, so text still in it means nothing has been sent yet. That is the
    # usual case here: the Send button is an icon with no accessible name, and a ValuePattern write does not reach
    # the React state a button click reads, so the words have to be pasted and submitted with Enter.
    if ((Same-Words (Get-EditorText $prompt)) -eq (Same-Words $text)) {
      if ($usedValuePattern) {
        Paste-IntoComposer $win $prompt $text $true
      } else {
        Bring-Front $win
        try { $prompt.SetFocus() } catch { [void](Click-Point $prompt) }
        Start-Sleep -Milliseconds 80
      }
      [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
      $how = if ($how) { $how + " and then Enter" } else { "Enter" }
      Start-Sleep -Milliseconds 300
    }

    # Whether it went at all. Answering "sent" while the words sit in the composer is what left the message on the
    # computer and then had the page ask, on the next one, whether to replace a draft nobody had typed.
    $gone = $false
    $deadline = [DateTime]::UtcNow.AddSeconds(2)
    do {
      if ((Same-Words (Get-EditorText $prompt)) -ne (Same-Words $text)) { $gone = $true; break }
      Start-Sleep -Milliseconds 150
    } while ([DateTime]::UtcNow -lt $deadline)

    Give-Front
    if (@($shown).Count -gt 0) {
      Start-Sleep -Milliseconds 350
      Restore-Minimized @($shown)
      $shown = @()
    }
    $tried = if ($how) { $how } else { "nothing" }
    if (-not $gone) {
      Log-Send ("not sent: tried " + $tried + ", the text is still in the composer")
      Dump-WindowSummary $win
      Emit $false "unsent" "the message is still in the composer"
      continue
    }
    Log-Send ("sent with " + $tried)
    Emit $true "" ""
  } catch {
    Log-Send ("error: " + $_.Exception.Message + " at line " + $_.InvocationInfo.ScriptLineNumber)
    Emit $false "failed" ($_.Exception.Message + " at line " + $_.InvocationInfo.ScriptLineNumber)
  } finally {
    if (@($shown).Count -gt 0) { Restore-Minimized @($shown) }
    $shown = @()
    Give-Front
    $script:frontBefore = [IntPtr]::Zero
    $script:touched = @()
  }
}
