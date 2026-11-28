<#
  JS SPEC // DAILY LOG - removes the "JS SPEC Daily Log" task added by install-schedule.ps1.
  Your logs, settings and git history are not touched.
  Usage:  powershell -ExecutionPolicy Bypass -File .\uninstall-schedule.ps1
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$TaskName = 'JS SPEC Daily Log'
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) {
  Write-Host "There is no task named '$TaskName', so there is nothing to remove."
  exit 0
}
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Write-Host "Removed '$TaskName'. Your logs and settings are untouched."
