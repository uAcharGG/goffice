param(
  [Parameter(Mandatory = $true)]
  [string]$InstallDir
)

$ErrorActionPreference = 'SilentlyContinue'

$normalized = $InstallDir.Trim().TrimEnd('\', '/')
if (-not $normalized) { exit 0 }
$prefix = ($normalized + '\').ToLowerInvariant()

$lockTargets = @(
  (Join-Path $normalized 'Goffice.exe'),
  (Join-Path $normalized 'resources\runtime\node.exe'),
  (Join-Path $normalized 'resources\native\xlsx-sidecar.exe')
)

for ($attempt = 0; $attempt -lt 20; $attempt++) {
  $found = $false

  # 1. Prefer CIM (works across 32-bit WOW64 -> 64-bit processes)
  $procs = Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='Goffice.exe' OR Name='xlsx-sidecar.exe'" -ErrorAction SilentlyContinue
  foreach ($p in $procs) {
    $exe = $p.ExecutablePath
    if ($exe -and $exe.ToLowerInvariant().StartsWith($prefix)) {
      $found = $true
      Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
  }

  # 2. Fallback via Get-Process (works when CIM/WMI is restricted or unavailable)
  $gpProcs = Get-Process -Name 'node', 'Goffice', 'xlsx-sidecar' -ErrorAction SilentlyContinue
  foreach ($gp in $gpProcs) {
    $exe = $null
    try { $exe = $gp.Path } catch {}
    if (-not $exe) {
      try { $exe = $gp.MainModule.FileName } catch {}
    }
    if ($exe -and $exe.ToLowerInvariant().StartsWith($prefix)) {
      $found = $true
      Stop-Process -Id $gp.Id -Force -ErrorAction SilentlyContinue
    }
  }

  $locked = $false
  foreach ($file in $lockTargets) {
    if (Test-Path -LiteralPath $file -PathType Leaf) {
      try {
        $fs = [System.IO.File]::Open(
          $file,
          [System.IO.FileMode]::Open,
          [System.IO.FileAccess]::ReadWrite,
          [System.IO.FileShare]::None
        )
        $fs.Close()
      } catch {
        $locked = $true
      }
    }
  }

  if (-not $found -and -not $locked) {
    break
  }
  Start-Sleep -Milliseconds 250
}

exit 0
