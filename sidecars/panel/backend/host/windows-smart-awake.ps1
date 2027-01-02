param(
  [ValidateSet('hold', 'power')]
  [string]$Mode = 'power',
  [int]$ParentPid = 0
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

if ($Mode -eq 'power') {
  Add-Type -AssemblyName System.Windows.Forms
  $status = [System.Windows.Forms.SystemInformation]::PowerStatus
  $payload = @{
    line = [string]$status.PowerLineStatus
    charge = [string]$status.BatteryChargeStatus
    pct = [double]$status.BatteryLifePercent
  }
  [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress))
  exit 0
}

$sig = @'
[DllImport("kernel32.dll", SetLastError = true)]
public static extern uint SetThreadExecutionState(uint esFlags);

public static System.Threading.Tasks.Task<string> StartReadLine() {
  return System.Threading.Tasks.Task.Factory.StartNew(() => {
    try {
      return System.Console.In.ReadLine();
    } catch {
      return null;
    }
  }, System.Threading.CancellationToken.None,
     System.Threading.Tasks.TaskCreationOptions.LongRunning,
     System.Threading.Tasks.TaskScheduler.Default);
}
'@
$native = Add-Type -MemberDefinition $sig -Name 'SmartAwakeKernel32' -Namespace 'AntigravityUsageMonitor' -PassThru
# ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x00000001) -- never ES_DISPLAY_REQUIRED
[uint32]$ES_CONTINUOUS = 2147483648
[uint32]$ES_SYSTEM_REQUIRED = 1
[uint32]$HOLD_FLAGS = $ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED

$prev = $native::SetThreadExecutionState($HOLD_FLAGS)
if ($prev -eq 0) {
  exit 1
}

[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()

try {
  $readTask = $native::StartReadLine()
  while ($true) {
    if ($readTask.Wait(500)) {
      $line = $readTask.Result
      if ($null -eq $line -or $line.Trim().Equals('STOP', [StringComparison]::OrdinalIgnoreCase)) {
        break
      }
      $readTask = $native::StartReadLine()
    }
    if ($ParentPid -gt 0) {
      try {
        $parentProc = [Diagnostics.Process]::GetProcessById($ParentPid)
        if ($parentProc.HasExited) {
          break
        }
      } catch {
        break
      }
    }
  }
} finally {
  try {
    [void]$native::SetThreadExecutionState($ES_CONTINUOUS)
  } catch {
  }
}
