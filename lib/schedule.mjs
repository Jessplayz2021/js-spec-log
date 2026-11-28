// Reading (never changing) the Windows Task Scheduler entry, for `--status`.
// install-schedule.ps1 / uninstall-schedule.ps1 are the only things that create or remove it.

import { execFile as nodeExecFile } from 'node:child_process';

export const TASK_NAME = 'JS SPEC Daily Log';

const SCRIPT = `$ErrorActionPreference = 'Stop'
$t = Get-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue
if (-not $t) { '{"installed":false}'; exit 0 }
$i = $t | Get-ScheduledTaskInfo
$o = [ordered]@{
  installed = $true
  state = [string]$t.State
  nextRun = $(if ($i.NextRunTime) { $i.NextRunTime.ToUniversalTime().ToString('o') } else { $null })
  lastRun = $(if ($i.LastRunTime -and $i.LastRunTime.Year -gt 2000) { $i.LastRunTime.ToUniversalTime().ToString('o') } else { $null })
  lastResult = $i.LastTaskResult
}
$o | ConvertTo-Json -Compress`;

// -> { supported, installed, state, nextRun, lastRun, lastResult } (never throws)
export function queryTask({ execFileImpl = nodeExecFile, platform = process.platform } = {}) {
  if (platform !== 'win32') return Promise.resolve({ supported: false, installed: false });
  return new Promise((resolve) => {
    execFileImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT], { windowsHide: true, encoding: 'utf8', timeout: 20_000 }, (err, stdout = '') => {
      if (err) return resolve({ supported: true, installed: false, error: 'Could not ask Task Scheduler.' });
      try {
        resolve({ supported: true, ...JSON.parse(String(stdout).trim().split('\n').pop()) });
      } catch {
        resolve({ supported: true, installed: false, error: 'Unexpected answer from Task Scheduler.' });
      }
    });
  });
}
