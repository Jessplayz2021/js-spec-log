<#
  JS SPEC // DAILY LOG - adds the Windows Task Scheduler task "JS SPEC Daily Log".

  - Per user, no admin needed: it runs as you, only while you're logged on, with normal rights,
    and Windows never stores your password.
  - Every day at 21:00 (change with -At "20:30"), it runs run-daily.cmd in this folder.
  - "Run task as soon as possible after a scheduled start is missed" is on, so if the PC was
    asleep at 21:00 it runs when it wakes. daily.mjs only ever logs *today*, and never before
    18:00 ("notBefore" in config.json), so a catch-up just after midnight does nothing.

  Run it again to update the task. Remove it with uninstall-schedule.ps1.
  Usage:  powershell -ExecutionPolicy Bypass -File .\install-schedule.ps1
#>
[CmdletBinding()]
param(
  [ValidatePattern('^([01]\d|2[0-3]):[0-5]\d$')]
  [string]$At = '21:00'
)

$ErrorActionPreference = 'Stop'
$TaskName = 'JS SPEC Daily Log'
$AppDir = $PSScriptRoot
$Runner = Join-Path $AppDir 'run-daily.cmd'
if (-not (Test-Path -LiteralPath $Runner)) { throw "run-daily.cmd was not found next to this script ($AppDir)." }

# Check Node can be found the same way run-daily.cmd will look for it (PATH, then Program Files).
$node = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $node) {
  foreach ($candidate in @('C:\Program Files\nodejs\node.exe', (Join-Path $env:ProgramFiles 'nodejs\node.exe'))) {
    if (Test-Path -LiteralPath $candidate) { $node = $candidate; break }
  }
}
if ($node) { Write-Host "Node.js: $node" }
else { Write-Warning 'Node.js was not found. Install Node.js 22 or newer from https://nodejs.org/ before 21:00.' }

$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
# Quoted, so a folder with spaces in its path still runs. (The working directory must not be quoted.)
$action = New-ScheduledTaskAction -Execute "`"$Runner`"" -WorkingDirectory $AppDir
$trigger = New-ScheduledTaskTrigger -Daily -At $At
# New-ScheduledTaskTrigger stores the start with a UTC offset ("...T21:00:00Z"), which makes Task
# Scheduler keep that UTC instant all year: 22:00 once the clocks go forward. Plain local time
# follows the clock through DST.
$trigger.StartBoundary = [datetime]::Today.Add([timespan]::Parse($At)).ToString('yyyy-MM-ddTHH:mm:ss')
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 15) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$task = New-ScheduledTask -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
  -Description 'JS SPEC // DAILY LOG: writes an honest summary of your GitHub activity, only on days you were not otherwise active.'

Register-ScheduledTask -TaskName $TaskName -InputObject $task -Force | Out-Null
$info = Get-ScheduledTask -TaskName $TaskName | Get-ScheduledTaskInfo
Write-Host "Installed '$TaskName' for $user`: every day at $At, only while you're logged on."
Write-Host "Next run: $($info.NextRunTime)"
Write-Host 'Check it any time with:  node daily.mjs --status'
