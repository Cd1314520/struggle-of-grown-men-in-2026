# Taskbar follows the window (2026-12-02)
`taskbar-follow.ps1` hides the taskbar button of the auto-apply browsers while they sit off-screen
(config.local.yml `chrome.offscreen: true`) and shows it again when the app moves a window on-screen
(open the browser on a hand-off in the app). Windows task "Auto-apply taskbar follows window"
(logon + every 30 min, IgnoreNew; the script exits after 10 min without the app running).
Remove: Unregister-ScheduledTask -TaskName 'Auto-apply taskbar follows window' -Confirm:$false
