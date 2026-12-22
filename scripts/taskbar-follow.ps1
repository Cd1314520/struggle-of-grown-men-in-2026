# Taskbar follows the window (Chris 2026-12-02): the auto-apply browsers sit off-screen at (-32000,-32000) while workers use
# them (config chrome.offscreen). Off-screen => no taskbar button / Alt+Tab entry. When the app brings a window on-screen
# (you click "open browser" on a hand-off), the button comes back within 2 seconds, and goes again when it moves off-screen.
# Only touches chrome.exe started with --user-data-dir=...\auto-apply\data\chrome-profile*. Never moves, closes or focuses a window.
# Stops by itself when no auto-apply server (bun src/server.ts) has been running for 10 minutes; the logon task starts it again.
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -Namespace W -Name T -MemberDefinition @'
[DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
[DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int i, int v);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
'@
$GWL = -20; $TOOL = 0x80; $APP = 0x40000
$idle = 0
# Stopping the scheduled task kills only the conhost wrapper. Exit with it, or an old copy keeps fighting the new one.
$parent = Get-Process -Id (Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId
while (-not $parent.HasExited) {
  $procs = Get-CimInstance Win32_Process
  $server = $procs | Where-Object { $_.Name -eq 'bun.exe' -and $_.CommandLine -like '*auto-apply*server.ts*' }
  $chromes = $procs | Where-Object { $_.Name -eq 'chrome.exe' -and $_.CommandLine -like '*auto-apply\data\chrome-profile*' -and $_.CommandLine -notlike '*--type=*' }
  if ($server -or $chromes) { $idle = 0 } else { $idle += 2; if ($idle -ge 600) { break } }
  foreach ($c in $chromes) {
    $h = (Get-Process -Id $c.ProcessId).MainWindowHandle
    if (-not $h -or $h -eq [IntPtr]::Zero) { continue }
    $r = New-Object W.T+RECT
    [W.T]::GetWindowRect($h, [ref]$r) | Out-Null
    $off = ($r.L -le -20000)                        # display scaling shrinks -32000 (e.g. -26214 at 125%)
    $s = [W.T]::GetWindowLong($h, $GWL)
    $isTool = (($s -band $TOOL) -ne 0)
    if ($off -and -not $isTool) { $new = ($s -bor $TOOL) -band (-bnot $APP) }
    elseif (-not $off -and $isTool) { $new = ($s -band (-bnot $TOOL)) -bor $APP }
    else { continue }
    [W.T]::ShowWindow($h, 0) | Out-Null          # the taskbar only re-reads the style on a hide/show
    [W.T]::SetWindowLong($h, $GWL, $new) | Out-Null
    [W.T]::ShowWindow($h, 4) | Out-Null          # SW_SHOWNOACTIVATE: no focus steal
  }
  Start-Sleep -Seconds 2
}
