# Background task output watchdog (#482)

Every 30 s the main process lists `tasks/*.output` for the Claude sessions Bodhilander started
(Windows: `%TEMP%\claude\<hash>\<session>\tasks`; macOS/Linux: `/tmp/claude-<uid>/...`, or
`$CLAUDE_CODE_TMPDIR/claude-<uid>/...`). A file over the cap, or growing faster than the rate for the
whole window, has its writer killed, is cut to its last 64 KB, and a notification names the session,
task, size and the head of the file. When no writer can be found the notice says so and the file is left.

Thresholds are rows in the preferences table (no settings screen yet):

| Key | Meaning | Default |
|---|---|---|
| `outputWatchdogEnabled` | `false` turns it off | on |
| `outputWatchdogCapMb` | hard cap, MB | 2048 |
| `outputWatchdogRateMbPerSec` | runaway rate, MB/s | 10 |
| `outputWatchdogWindowSec` | how long the rate must hold, s | 60 |
| `outputWatchdogIntervalSec` | scan interval, s (5 to 3600) | 30 |

Writers: `lsof` on macOS/Linux; the Windows Restart Manager (`rstrtmgr.dll`) on Windows, dropping any
holder that started before the file (the agent reads it too) and the app's own processes.
