# Draws the whale-sticker task notification.
#
# ASCII-only on purpose: every user-visible string arrives as a base64 JSON
# payload, so this file never depends on the console code page.
#
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File notify.ps1 -Payload <base64>

param(
  [Parameter(Mandatory = $true)][string]$Payload,
  [string]$PreviewPath
)

$ErrorActionPreference = 'Stop'

$config = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Payload)) | ConvertFrom-Json

$cardWidth = 400
$cardHeight = 128
$enterMs = 380
$exitMs = 260
$edge = 22
$pad = 32
$holdMs = if ($null -ne $config.holdMs -and [int]$config.holdMs -ge 1200) { [int]$config.holdMs } else { 5200 }

# --- trace --------------------------------------------------------------------
# One short line per card in %TEMP%\dsh-task-notifier\last-card.log so a card
# that "did not appear" can be told apart from one that never ran: it records
# the window rect, the topmost flag and why the card went away.
function Write-Trace([string]$Text) {
  try {
    $dir = Join-Path $env:TEMP 'dsh-task-notifier'
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $stamp = (Get-Date).ToString('HH:mm:ss.fff')
    Add-Content -Path (Join-Path $dir 'last-card.log') -Value "$stamp pid=$PID $Text" -Encoding UTF8
  } catch { }
}
Write-Trace ("start kind=" + $config.kind + " style=" + $config.style + " title=" + $config.title)

# --- click to open -----------------------------------------------------------
# A click posts the session id to the Harness Web server; the open page polls
# that route and highlights the session. Without a route the click just closes.

function Focus-Harness {
  try {
    $app = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if ($app) {
      Write-Trace ("focus hwnd=" + $app.MainWindowHandle + " pid=" + $app.Id + " placement=" + (Get-WindowPlacementState $app.MainWindowHandle))
      # 9 = SW_RESTORE un-maximizes the window; 3 = SW_MAXIMIZE keeps it
      # maximized. Use 3 when the window is already maximized so a click
      # never changes the window size the user left it in.
      $show = if (Get-IsMaximized $app.MainWindowHandle) { 3 } else { 9 }
      [void][Win32Focus]::ShowWindow($app.MainWindowHandle, $show)
      [void][Win32Focus]::SetForegroundWindow($app.MainWindowHandle)
      return
    }
    Write-Trace 'focus: no windowed harness process'
  } catch { }
  try { Start-Process 'dsh://open' } catch { }
}

function Get-IsMaximized([IntPtr]$Hwnd) {
  try {
    $placement = New-Object Win32Placement+WINDOWPLACEMENT
    $placement.length = [Runtime.InteropServices.Marshal]::SizeOf($placement)
    if (-not [Win32Placement]::GetWindowPlacement($Hwnd, [ref]$placement)) { return $false }
    # showCmd: 1 normal, 2 minimized, 3 maximized
    return $placement.showCmd -eq 3
  } catch { return $false }
}

function Get-WindowPlacementState([IntPtr]$Hwnd) {
  try {
    $placement = New-Object Win32Placement+WINDOWPLACEMENT
    $placement.length = [Runtime.InteropServices.Marshal]::SizeOf($placement)
    if (-not [Win32Placement]::GetWindowPlacement($Hwnd, [ref]$placement)) { return 'unknown' }
    return "showCmd=$($placement.showCmd)"
  } catch { return 'unknown' }
}

# --- keep the card above every other window ----------------------------------
# ShowActivated=false keeps the card from stealing the keystroke you are typing,
# but it also means WPF never activates the window, so another window that comes
# to the front later can bury it even though WS_EX_TOPMOST is set. Re-inserting
# the window at HWND_TOPMOST with SWP_NOACTIVATE restores the Z-order without
# taking focus. Called once on load, then periodically while the card is up.
$script:HWND_TOPMOST = [IntPtr](-1)
$script:SWP_TOPFLAGS = [uint32]0x0013   # SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE
$script:cardHwnd = [IntPtr]::Zero

# --- where the card lands -----------------------------------------------------
# WPF places the window from SystemParameters.WorkArea, which is the PRIMARY
# monitor in DIP. On a multi-monitor desk that puts the card on a screen the user
# may not even be looking at. Once the window exists we move it, in physical
# pixels, to the bottom-right of the monitor that holds the Harness window.
function Place-Card([int]$SlotIndex) {
  try {
    if ($script:cardHwnd -eq [IntPtr]::Zero) { return }
    $anchor = [IntPtr]::Zero
    try {
      $app = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue |
        Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
      if ($app) { $anchor = [IntPtr]$app.MainWindowHandle }
    } catch { }
    if ($anchor -eq [IntPtr]::Zero) { $anchor = $script:cardHwnd }
    $mon = [Win32Monitor]::MonitorFromWindow($anchor, 2)  # MONITOR_DEFAULTTONEAREST
    if ($mon -eq [IntPtr]::Zero) { return }
    $info = New-Object Win32Monitor+MONITORINFO
    $info.cbSize = 40
    if (-not [Win32Monitor]::GetMonitorInfo($mon, [ref]$info)) { return }
    $rect = New-Object Win32Monitor+RECT
    if (-not [Win32Monitor]::GetWindowRect($script:cardHwnd, [ref]$rect)) { return }
    $w = $rect.Right - $rect.Left
    $h = $rect.Bottom - $rect.Top
    if ($w -le 0 -or $h -le 0) { return }
    $scale = [double]$w / [double]($cardWidth + 2 * $pad)
    $x = $info.rcWork.Right - $w - [int]($edge * $scale)
    $y = $info.rcWork.Bottom - $h - [int]($edge * $scale) - $SlotIndex * [int](($cardHeight + 10) * $scale)
    if ($x -lt $info.rcWork.Left) { $x = $info.rcWork.Left }
    if ($y -lt $info.rcWork.Top) { $y = $info.rcWork.Top }
    [void][Win32Monitor]::SetWindowPos($script:cardHwnd, $script:HWND_TOPMOST, $x, $y, 0, 0, [uint32]0x0011)  # NOSIZE|NOACTIVATE
    Write-Trace ("placed at " + $x + "," + $y + " size=" + $w + "x" + $h + " monitor=" + $info.rcWork.ToString() + " scale=" + [Math]::Round($scale, 2))
  } catch {
    Write-Trace ("place failed: " + $_.Exception.Message)
  }
}
function Nudge-Topmost {
  try {
    if ($script:cardHwnd -ne [IntPtr]::Zero) {
      [void][Win32Focus]::SetWindowPos($script:cardHwnd, $script:HWND_TOPMOST, 0, 0, 0, 0, $script:SWP_TOPFLAGS)
    }
  } catch { }
}

function Send-Jump {
  if ([string]::IsNullOrWhiteSpace([string]$config.sessionId)) {
    Write-Trace "jump skip: no sessionId"
    return
  }
  # The page polls a host route that reads this file; the card cannot call the
  # Web server itself because that route sits behind the page's cookie.
  try {
    if (-not (Test-Path $slotDir)) { [void](New-Item -ItemType Directory -Path $slotDir -Force) }
    $jumpFile = Join-Path $slotDir 'jump.json'
    $json = ConvertTo-Json -InputObject @{
      sessionId = [string]$config.sessionId
      at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    } -Compress
    [System.IO.File]::WriteAllText($jumpFile, $json, (New-Object System.Text.UTF8Encoding($false)))
    Write-Trace ("jump file written session=" + [string]$config.sessionId)
  } catch {
    # The card is closing either way; the page simply will not jump.
    Write-Trace ("jump file failed: " + $_.Exception.Message)
  }
  Focus-Harness
}

# --- card stacking -----------------------------------------------------------
# Two sessions can finish in the same second. Each card claims the next free
# vertical slot through a tiny temp file, so the second card lands above the
# first instead of covering it. Any failure here simply falls back to slot 0.
$slotDir = Join-Path $env:TEMP 'dsh-task-notifier'

function Read-Slots([System.IO.FileStream]$Stream) {
  try {
    $Stream.Position = 0
    $reader = New-Object System.IO.StreamReader ($Stream, [System.Text.Encoding]::UTF8, $false, 1024, $true)
    $text = $reader.ReadToEnd()
    $reader.Dispose()
    if ([string]::IsNullOrWhiteSpace($text)) { return @() }
    $parsed = ConvertFrom-Json -InputObject $text
    if ($parsed -and $parsed.slots) { return @($parsed.slots) }
  } catch {
    # A corrupt file just means "no other cards".
  }
  return @()
}

function Write-Slots([System.IO.FileStream]$Stream, $Slots) {
  $json = ConvertTo-Json -InputObject @{ slots = @($Slots) } -Depth 4 -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  $Stream.SetLength(0)
  $Stream.Position = 0
  $Stream.Write($bytes, 0, $bytes.Length)
  $Stream.Flush()
}

function Test-SlotAlive($Entry) {
  if ($null -eq $Entry) { return $false }
  $alive = $true
  try { $alive = [bool](Get-Process -Id ([int]$Entry.pid) -ErrorAction Stop) } catch { $alive = $false }
  if (-not $alive) { return $false }
  try {
    $until = [datetime]::Parse([string]$Entry.until, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind)
  } catch {
    return $false
  }
  return $until -gt (Get-Date)
}

function Open-SlotFile {
  if (-not (Test-Path $slotDir)) { New-Item -ItemType Directory -Force -Path $slotDir | Out-Null }
  $file = Join-Path $slotDir 'slots.json'
  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    try {
      return [System.IO.File]::Open($file, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    } catch {
      Start-Sleep -Milliseconds 40
    }
  }
  return $null
}

function Get-CardSlot([int]$HoldMs, [int]$ProcessId) {
  $stream = Open-SlotFile
  if ($null -eq $stream) { return 0 }
  try {
    $live = @(Read-Slots $stream | Where-Object { Test-SlotAlive $_ })
    $slot = $live.Count
    if ($slot -gt 3) { $slot = 3 }
    $live += [pscustomobject]@{
      pid   = $ProcessId
      until = (Get-Date).AddMilliseconds($HoldMs + 2000).ToString('o')
    }
    Write-Slots $stream $live
    return $slot
  } catch {
    return 0
  } finally {
    $stream.Dispose()
  }
}

function Remove-CardSlot([int]$ProcessId) {
  $stream = Open-SlotFile
  if ($null -eq $stream) { return }
  try {
    $live = @(Read-Slots $stream | Where-Object { Test-SlotAlive $_ -and [int]$_.pid -ne $ProcessId })
    Write-Slots $stream $live
  } catch {
    # Leaving a stale entry behind only costs a slot for a few seconds.
  } finally {
    $stream.Dispose()
  }
}

function Get-EaseOut([double]$p) {
  $p = [Math]::Max(0, [Math]::Min(1, $p))
  return 1 - [Math]::Pow(1 - $p, 3)
}

function Get-EaseOutBack([double]$p) {
  $p = [Math]::Max(0, [Math]::Min(1, $p))
  $c1 = 1.70158
  $c3 = $c1 + 1
  $u = $p - 1
  return 1 + $c3 * [Math]::Pow($u, 3) + $c1 * [Math]::Pow($u, 2)
}

function Get-EaseIn([double]$p) {
  $p = [Math]::Max(0, [Math]::Min(1, $p))
  return [Math]::Pow($p, 3)
}

function Get-EaseInOut([double]$p) {
  $p = [Math]::Max(0, [Math]::Min(1, $p))
  if ($p -lt 0.5) { return 4 * $p * $p * $p }
  $u = -2 * $p + 2
  return 1 - [Math]::Pow($u, 3) / 2
}

function Get-MarqueeOffset {
  param([double]$ElapsedMs, [double]$Span, [double]$PeriodMs = 4200)
  if ($Span -le 0) { return 0 }
  $cycle = ($ElapsedMs % $PeriodMs) / $PeriodMs
  if ($cycle -lt 0.5) { return -($Span * (Get-EaseInOut ($cycle * 2))) }
  return -($Span * (1 - (Get-EaseInOut (($cycle - 0.5) * 2))))
}

function New-Solid([System.Windows.Media.Color]$color) {
  New-Object System.Windows.Media.SolidColorBrush ($color)
}

function Show-Toast {
  param([string]$Title, [string]$Body, [string]$AppId, [bool]$Sound)
  $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
  $null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
  $audio = if ($Sound) { '<audio src="ms-winsoundevent:Notification.Default"/>' } else { '<audio silent="true"/>' }
  $escapedTitle = [System.Security.SecurityElement]::Escape($Title)
  $escapedBody = [System.Security.SecurityElement]::Escape($Body)
  $xml = '<toast duration="short"><visual><binding template="ToastGeneric"><text>' + $escapedTitle + '</text><text>' + $escapedBody + '</text></binding></visual>' + $audio + '</toast>'
  $doc = New-Object Windows.Data.Xml.Dom.XmlDocument
  $doc.LoadXml($xml)
  $toast = [Windows.UI.Notifications.ToastNotification]::new($doc)
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($AppId).Show($toast)
}

# --- sound -------------------------------------------------------------------
# The system "Asterisk" scheme entry is an ambient loop on some machines, i.e.
# silence, so the card plays its own short wav instead. The player stays in
# $script:chime on purpose: a collected SoundPlayer stops mid-note.
function Play-Chime {
  try {
    $script:chime = New-Object System.Media.SoundPlayer -ArgumentList (Join-Path $PSScriptRoot 'chime.wav')
    $script:chime.Load()
    $script:chime.Play()
  } catch {
    try { [System.Media.SystemSounds]::Asterisk.Play() } catch { }
  }
}

# The user can ask for the plain system toast instead of the sticker card.
if ($config.style -eq 'toast') {
  try {
    Show-Toast -Title $config.title -Body $config.status -AppId $config.appId -Sound ([bool]$config.sound)
    exit 0
  }
  catch {
    exit 1
  }
}

try {
  Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase
  if (-not ('Win32Focus' -as [type])) {
    Add-Type -Namespace '' -Name Win32Focus -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
'@
  }
  if (-not ('Win32Placement' -as [type])) {
    Add-Type -Namespace '' -Name Win32Placement -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT { public int length; public int flags; public int showCmd; public POINT ptMinPosition; public POINT ptMaxPosition; public RECT rcNormalPosition; }
[StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
[DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr hWnd, [In, Out] ref WINDOWPLACEMENT placement);
'@
  }
  if (-not ('Win32Monitor' -as [type])) {
  Add-Type -Namespace '' -Name Win32Monitor -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; public override string ToString() { return Left + "," + Top + "," + Right + "," + Bottom; } }
[StructLayout(LayoutKind.Sequential)] public struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public int dwFlags; }
[DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hWnd, int flags);
[DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr hMonitor, [In, Out] ref MONITORINFO info);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, [In, Out] ref RECT rect);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
'@
  }

  $accent = switch ($config.kind) {
    'error' { [System.Windows.Media.Color]::FromArgb(255, 224, 96, 92) }
    'info' { [System.Windows.Media.Color]::FromArgb(255, 96, 146, 226) }
    default { [System.Windows.Media.Color]::FromArgb(255, 62, 168, 116) }
  }

  $card = New-Object System.Windows.Controls.Border
  $card.Width = $cardWidth
  $card.Height = $cardHeight
  $card.CornerRadius = New-Object System.Windows.CornerRadius 18

  # Frosted-glass shell: semi-transparent cool blue so whatever is behind the
  # transparent window shows through, like the V1 concept card.
  $glass = New-Object System.Windows.Media.LinearGradientBrush
  $glass.StartPoint = New-Object System.Windows.Point 0.0, 0.0
  $glass.EndPoint = New-Object System.Windows.Point 0.25, 1.0
  [void]$glass.GradientStops.Add((New-Object System.Windows.Media.GradientStop -ArgumentList ([System.Windows.Media.Color]::FromArgb(220, 226, 238, 250)), 0.0))
  [void]$glass.GradientStops.Add((New-Object System.Windows.Media.GradientStop -ArgumentList ([System.Windows.Media.Color]::FromArgb(196, 178, 208, 232)), 0.46))
  [void]$glass.GradientStops.Add((New-Object System.Windows.Media.GradientStop -ArgumentList ([System.Windows.Media.Color]::FromArgb(214, 150, 205, 235)), 1.0))
  $card.Background = $glass

  # Iridescent edge: pink -> blue -> violet -> cyan light ring around the glass.
  $rim = New-Object System.Windows.Media.LinearGradientBrush
  $rim.StartPoint = New-Object System.Windows.Point 0.0, 0.0
  $rim.EndPoint = New-Object System.Windows.Point 1.0, 1.0
  [void]$rim.GradientStops.Add((New-Object System.Windows.Media.GradientStop -ArgumentList ([System.Windows.Media.Color]::FromArgb(255, 255, 214, 232)), 0.0))
  [void]$rim.GradientStops.Add((New-Object System.Windows.Media.GradientStop -ArgumentList ([System.Windows.Media.Color]::FromArgb(255, 178, 220, 255)), 0.34))
  [void]$rim.GradientStops.Add((New-Object System.Windows.Media.GradientStop -ArgumentList ([System.Windows.Media.Color]::FromArgb(255, 214, 190, 255)), 0.68))
  [void]$rim.GradientStops.Add((New-Object System.Windows.Media.GradientStop -ArgumentList ([System.Windows.Media.Color]::FromArgb(255, 168, 226, 250)), 1.0))
  $card.BorderBrush = $rim
  $card.BorderThickness = New-Object System.Windows.Thickness 2

  $shadow = New-Object System.Windows.Media.Effects.DropShadowEffect
  $shadow.BlurRadius = 28
  $shadow.ShadowDepth = 10
  $shadow.Direction = 270
  $shadow.Opacity = 0.42
  $shadow.Color = [System.Windows.Media.Color]::FromArgb(255, 24, 30, 72)
  $card.Effect = $shadow
  # Start invisible: the first animation frame sets the real opacity, so the card
  # never flashes at full size for one tick.
  $card.Opacity = 0

  # Inner glass pane: a soft translucent light-blue slab with a bright hairline,
  # echoing the recessed frosted panel of the V1 concept.
  $innerFrame = New-Object System.Windows.Controls.Border
  $innerFrame.CornerRadius = New-Object System.Windows.CornerRadius 15
  $innerFrame.Margin = New-Object System.Windows.Thickness 6
  $innerBg = New-Object System.Windows.Media.LinearGradientBrush
  $innerBg.StartPoint = New-Object System.Windows.Point 0.0, 0.0
  $innerBg.EndPoint = New-Object System.Windows.Point 0.3, 1.0
  [void]$innerBg.GradientStops.Add((New-Object System.Windows.Media.GradientStop -ArgumentList ([System.Windows.Media.Color]::FromArgb(120, 255, 255, 255)), 0.0))
  [void]$innerBg.GradientStops.Add((New-Object System.Windows.Media.GradientStop -ArgumentList ([System.Windows.Media.Color]::FromArgb(90, 200, 224, 250)), 0.55))
  [void]$innerBg.GradientStops.Add((New-Object System.Windows.Media.GradientStop -ArgumentList ([System.Windows.Media.Color]::FromArgb(110, 176, 206, 240)), 1.0))
  $innerFrame.Background = $innerBg
  $innerFrame.BorderBrush = New-Solid ([System.Windows.Media.Color]::FromArgb(190, 255, 255, 255))
  $innerFrame.BorderThickness = New-Object System.Windows.Thickness 1.2
  $innerGlow = New-Object System.Windows.Media.Effects.DropShadowEffect
  $innerGlow.BlurRadius = 9
  $innerGlow.ShadowDepth = 0
  $innerGlow.Direction = 90
  $innerGlow.Opacity = 0.22
  $innerGlow.Color = [System.Windows.Media.Color]::FromArgb(255, 190, 220, 255)
  $innerFrame.Effect = $innerGlow

  $grid = New-Object System.Windows.Controls.Grid
  $colSticker = New-Object System.Windows.Controls.ColumnDefinition
  $colSticker.Width = New-Object System.Windows.GridLength 134
  $colText = New-Object System.Windows.Controls.ColumnDefinition
  $colText.Width = New-Object System.Windows.GridLength 1, ([System.Windows.GridUnitType]::Star)
  [void]$grid.ColumnDefinitions.Add($colSticker)
  [void]$grid.ColumnDefinitions.Add($colText)

  $stickerImage = $null
  if ($config.sticker -and (Test-Path $config.sticker)) {
    $bitmap = New-Object System.Windows.Media.Imaging.BitmapImage
    $bitmap.BeginInit()
    $bitmap.UriSource = New-Object System.Uri $config.sticker
    $bitmap.CacheOption = [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad
    $bitmap.EndInit()

    $stickerTile = New-Object System.Windows.Controls.Border
    $stickerTile.Width = 116
    $stickerTile.Height = 116
    $stickerTile.CornerRadius = New-Object System.Windows.CornerRadius 26
    # Frosted inset panel: translucent white-blue glass holding the sticker.
    $tileBg = New-Object System.Windows.Media.LinearGradientBrush
    $tileBg.StartPoint = New-Object System.Windows.Point 0.0, 0.0
    $tileBg.EndPoint = New-Object System.Windows.Point 0.9, 1.0
    [void]$tileBg.GradientStops.Add((New-Object System.Windows.Media.GradientStop -ArgumentList ([System.Windows.Media.Color]::FromArgb(225, 255, 255, 255)), 0.0))
    [void]$tileBg.GradientStops.Add((New-Object System.Windows.Media.GradientStop -ArgumentList ([System.Windows.Media.Color]::FromArgb(190, 214, 232, 248)), 0.6))
    [void]$tileBg.GradientStops.Add((New-Object System.Windows.Media.GradientStop -ArgumentList ([System.Windows.Media.Color]::FromArgb(200, 178, 208, 236)), 1.0))
    $stickerTile.Background = $tileBg
    $stickerTile.BorderBrush = New-Solid ([System.Windows.Media.Color]::FromArgb(230, 255, 255, 255))
    $stickerTile.BorderThickness = New-Object System.Windows.Thickness 1.5
    $tileShadow = New-Object System.Windows.Media.Effects.DropShadowEffect
    $tileShadow.BlurRadius = 11
    $tileShadow.ShadowDepth = 3
    $tileShadow.Direction = 270
    $tileShadow.Opacity = 0.40
    $tileShadow.Color = [System.Windows.Media.Color]::FromArgb(255, 60, 80, 140)
    $stickerTile.Effect = $tileShadow
    $stickerTile.HorizontalAlignment = 'Left'
    $stickerTile.VerticalAlignment = 'Center'
    $stickerTile.Margin = New-Object System.Windows.Thickness 9, 0, 0, 2
    [System.Windows.Controls.Grid]::SetColumn($stickerTile, 0)
    [void]$grid.Children.Add($stickerTile)

    $stickerImage = New-Object System.Windows.Controls.Image
    $stickerImage.Source = $bitmap
    $stickerImage.Width = 110
    $stickerImage.Height = 110
    $stickerImage.Stretch = [System.Windows.Media.Stretch]::Uniform
    $stickerImage.HorizontalAlignment = 'Left'
    $stickerImage.VerticalAlignment = 'Center'
    $stickerImage.Margin = New-Object System.Windows.Thickness 12, 0, 0, 2
    $stickerImage.RenderTransformOrigin = New-Object System.Windows.Point 0.5, 0.5
    $stickerImage.RenderTransform = New-Object System.Windows.Media.RotateTransform -7
    [System.Windows.Controls.Grid]::SetColumn($stickerImage, 0)
    [void]$grid.Children.Add($stickerImage)
  } else {
    # No sticker asset: drop the empty column so the text starts at the edge.
    $colSticker.Width = New-Object System.Windows.GridLength 20
  }

  $textPanel = New-Object System.Windows.Controls.StackPanel
  $textPanel.VerticalAlignment = 'Center'
  $textPanel.Margin = New-Object System.Windows.Thickness 0, 0, 18, 0

  $clip = New-Object System.Windows.Controls.Border
  $clip.ClipToBounds = $true
  $clip.Height = 24

  $titleCanvas = New-Object System.Windows.Controls.Canvas
  $titleCanvas.Height = 24

  $titleText = New-Object System.Windows.Controls.TextBlock
  $titleText.Text = [string]$config.title
  $titleText.FontSize = 15
  $titleText.FontWeight = [System.Windows.FontWeights]::SemiBold
  $titleText.FontFamily = New-Object System.Windows.Media.FontFamily 'Segoe UI, Microsoft YaHei UI, Microsoft YaHei'
  $titleText.Foreground = New-Solid ([System.Windows.Media.Color]::FromArgb(255, 27, 34, 48))
  [System.Windows.Controls.Canvas]::SetLeft($titleText, 0)
  [System.Windows.Controls.Canvas]::SetTop($titleText, 1)
  [void]$titleCanvas.Children.Add($titleText)
  $clip.Child = $titleCanvas

  # The soft right edge only exists while the title is actually crawling.
  $script:clipView = $clip
  $script:applyFade = {
    param([double]$Viewport, [bool]$Active)
    if (-not $Active -or $Viewport -le 40) {
      $script:clipView.OpacityMask = $null
      return
    }
    $fadeStart = [Math]::Max(0.0, 1.0 - (18.0 / $Viewport))
    $brush = New-Object System.Windows.Media.LinearGradientBrush
    $brush.StartPoint = New-Object System.Windows.Point 0, 0
    $brush.EndPoint = New-Object System.Windows.Point 1, 0
    $brush.MappingMode = [System.Windows.Media.BrushMappingMode]::RelativeToBoundingBox
    [void]$brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop ([System.Windows.Media.Colors]::White), 0.0))
    [void]$brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop ([System.Windows.Media.Colors]::White), $fadeStart))
    [void]$brush.GradientStops.Add((New-Object System.Windows.Media.GradientStop ([System.Windows.Media.Colors]::Transparent), 1.0))
    $script:clipView.OpacityMask = $brush
  }

  [void]$textPanel.Children.Add($clip)

  $statusRow = New-Object System.Windows.Controls.StackPanel
  $statusRow.Orientation = 'Horizontal'
  $statusRow.Margin = New-Object System.Windows.Thickness 1, 7, 0, 0

  $dot = New-Object System.Windows.Shapes.Ellipse
  $dot.Width = 7
  $dot.Height = 7
  $dot.Fill = New-Solid $accent
  $dot.VerticalAlignment = 'Center'
  $statusRow.Children.Add($dot) | Out-Null

  $statusLabel = New-Object System.Windows.Controls.TextBlock
  $statusLabel.Text = [string]$config.status
  $statusLabel.FontSize = 12
  $statusLabel.FontFamily = New-Object System.Windows.Media.FontFamily 'Segoe UI, Microsoft YaHei UI, Microsoft YaHei'
  $statusLabel.Foreground = New-Solid ([System.Windows.Media.Color]::FromArgb(255, 124, 134, 152))
  $statusLabel.Margin = New-Object System.Windows.Thickness 7, 1, 0, 0
  $statusLabel.TextTrimming = 'CharacterEllipsis'
  $statusLabel.MaxWidth = $cardWidth - 134 - 18 - 16
  $statusRow.Children.Add($statusLabel) | Out-Null

  [void]$textPanel.Children.Add($statusRow)
  [System.Windows.Controls.Grid]::SetColumn($textPanel, 1)
  [void]$grid.Children.Add($textPanel)

  # A slim accent ribbon on the left edge, echoing the blue dot in the concept.

  $innerFrame.Child = $grid
  $card.Child = $innerFrame

  $workArea = [System.Windows.SystemParameters]::WorkArea
  $slot = Get-CardSlot $holdMs $PID
  $script:slotPid = $PID

  $window = New-Object System.Windows.Window
  $window.WindowStyle = 'None'
  $window.AllowsTransparency = $true
  $window.Background = [System.Windows.Media.Brushes]::Transparent
  $window.Topmost = $true
  $window.ShowActivated = $false
  $window.ShowInTaskbar = $false
  $window.ResizeMode = [System.Windows.ResizeMode]::NoResize
  $window.Width = $cardWidth + 2 * $pad
  $window.Height = $cardHeight + 2 * $pad
  $window.Left = [Math]::Max($workArea.Left, ($workArea.Right - $cardWidth - $edge - $pad))
  $staked = $workArea.Bottom - $cardHeight - $edge - $pad - $slot * ($cardHeight + 10)
  $window.Top = [Math]::Max($workArea.Top, $staked)
  $window.Opacity = 1

  $stage = New-Object System.Windows.Controls.Canvas
  $stage.Width = $cardWidth + 2 * $pad
  $stage.Height = $cardHeight + 2 * $pad
  [System.Windows.Controls.Canvas]::SetLeft($card, $pad)
  [System.Windows.Controls.Canvas]::SetTop($card, $pad)
  [void]$stage.Children.Add($card)
  $window.Content = $stage

  $scale = New-Object System.Windows.Media.ScaleTransform 1, 1
  $scale.CenterX = $cardWidth / 2
  $scale.CenterY = $cardHeight / 2
  $translate = New-Object System.Windows.Media.TranslateTransform 0, 0
  $group = New-Object System.Windows.Media.TransformGroup
  [void]$group.Children.Add($scale)
  [void]$group.Children.Add($translate)
  $card.RenderTransform = $group

  $formatted = New-Object System.Windows.Media.FormattedText (
    $titleText.Text,
    [System.Globalization.CultureInfo]::CurrentUICulture,
    [System.Windows.FlowDirection]::LeftToRight,
    (New-Object System.Windows.Media.Typeface ($titleText.FontFamily, $titleText.FontStyle, $titleText.FontWeight, $titleText.FontStretch)),
    $titleText.FontSize,
    [System.Windows.Media.Brushes]::Black,
    1.0
  )
  # Measured against the real viewport width once the window has laid out; the
  # hard-coded fallback only covers a layout that has not happened yet.
  $script:marqueeSpan = 0.0
  $titleShift = New-Object System.Windows.Media.TranslateTransform 0, 0
  $titleText.RenderTransform = $titleShift

  $script:state = @{ Phase = 'enter'; PhaseStart = 0.0; Closed = $false; Clock = $null; Ticks = 0 }
  $script:frameTimer = New-Object System.Windows.Threading.DispatcherTimer
  $script:frameTimer.Interval = [TimeSpan]::FromMilliseconds(16)

  $script:frameTimer.Add_Tick({
    if ($script:state.Closed) { return }
    $elapsed = $script:state.Clock.Elapsed.TotalMilliseconds - $script:state.PhaseStart

    # Re-assert topmost about twice a second so a window that rises mid-hold
    # cannot quietly bury the card. SWP_NOACTIVATE keeps focus untouched.
    $script:state.Ticks++
    if (($script:state.Ticks % 32) -eq 0) { Nudge-Topmost }

    switch ($script:state.Phase) {
      'enter' {
        $p = [Math]::Min(1.0, $elapsed / $enterMs)
        $eased = Get-EaseOutBack $p
        $scale.ScaleX = 0.92 + 0.08 * $eased
        $scale.ScaleY = 0.92 + 0.08 * $eased
        $translate.X = 36 * (1 - (Get-EaseOut $p))
        $card.Opacity = [Math]::Min(1.0, $p * 1.6)
        if ($stickerImage -ne $null) { $stickerImage.RenderTransform.Angle = -26 + 19 * $eased }
        if ($p -ge 1) {
          $script:state.Phase = 'hold'
          $script:state.PhaseStart = $script:state.Clock.Elapsed.TotalMilliseconds
        }
      }
      'hold' {
        if ($script:marqueeSpan -gt 0) {
          $titleShift.X = Get-MarqueeOffset $elapsed $script:marqueeSpan
        }
        if ($elapsed -ge $holdMs) {
          $script:state.Phase = 'exit'
          $script:state.PhaseStart = $script:state.Clock.Elapsed.TotalMilliseconds
        }
      }
      'exit' {
        $p = [Math]::Min(1.0, $elapsed / $exitMs)
        $eased = Get-EaseIn $p
        $card.Opacity = 1 - $eased
        $scale.ScaleX = 1 - 0.03 * $eased
        $scale.ScaleY = 1 - 0.03 * $eased
        $translate.X = 26 * $eased
        if ($p -ge 1) {
          $script:state.Closed = $true
          $script:frameTimer.Stop()
          try { Remove-CardSlot $script:slotPid } catch { }
          $window.Close()
          Write-Trace 'closed after hold'
        }
      }
    }
  })

  $window.Add_MouseLeftButtonDown({
    Write-Trace 'click'
    $script:state.Closed = $true
    $script:frameTimer.Stop()
    try { Remove-CardSlot $script:slotPid } catch { }
    # Hand the session to the open page before the card disappears.
    Send-Jump
    $window.Close()
  })

  # Optional offline preview: render the card to a PNG without showing a window.
  # Used by the local style iteration script; normal notifications never pass it.
  if ($PreviewPath) {
    $window.Add_Loaded({
      $window.UpdateLayout()
      # The animation starts with opacity 0; force the final frame for preview.
      $card.Opacity = 1
      $target = New-Object System.Windows.Media.Imaging.RenderTargetBitmap(
        [int]($cardWidth + 2 * $pad), [int]($cardHeight + 2 * $pad), 96, 96,
        [System.Windows.Media.PixelFormats]::Pbgra32)
      $target.Render($window)
      $encoder = New-Object System.Windows.Media.Imaging.PngBitmapEncoder
      [void]$encoder.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($target))
      $stream = [System.IO.File]::Create($PreviewPath)
      try { $encoder.Save($stream) } finally { $stream.Dispose() }
      Write-Trace ("preview saved " + $PreviewPath)
      $window.Close()
    })
    [void]$window.ShowDialog()
    exit 0
  }

  $window.Add_Loaded({
    $script:state.Clock = [System.Diagnostics.Stopwatch]::StartNew()
    $script:state.PhaseStart = 0
    # Grab the real Win32 handle now that the window exists, and re-assert the
    # topmost Z-order. Without this, ShowActivated=false can leave the card
    # painted underneath a window that rises later (verified on this machine).
    $script:cardHwnd = [System.Windows.Interop.WindowInteropHelper]::new($window).Handle
    Nudge-Topmost
    Place-Card $slot
    Write-Trace ("loaded hwnd=" + $script:cardHwnd + " left=" + [int]$window.Left + " top=" + [int]$window.Top + " size=" + [int]$window.Width + "x" + [int]$window.Height + " slot=" + $slot + " area=" + $workArea.ToString())
    # Layout is final here, so the crawl distance matches the visible width.
    $viewport = if ($clip.ActualWidth -gt 40) { $clip.ActualWidth } else { $cardWidth - 134 - 18 }
    $script:marqueeSpan = [Math]::Max(0.0, [Math]::Ceiling($formatted.WidthIncludingTrailingWhitespace - $viewport + 6))
    & $script:applyFade $viewport ($script:marqueeSpan -gt 0)
    $script:frameTimer.Start()
    if ($config.sound) { Play-Chime }
  })

  [void]$window.ShowDialog()
  exit 0
}
catch {
  Write-Trace ("card failed: " + $_.Exception.GetType().Name + " " + $_.Exception.Message)
  # The card failed: fall back to a native toast so the signal is not lost.
  try {
    Show-Toast -Title $config.title -Body $config.status -AppId $config.appId -Sound ([bool]$config.sound)
    Write-Trace 'toast fallback shown'
    exit 0
  }
  catch {
    Write-Trace ("toast fallback failed: " + $_.Exception.Message)
    exit 1
  }
}