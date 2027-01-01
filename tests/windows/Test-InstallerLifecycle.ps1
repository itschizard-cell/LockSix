# Windows only. Silent lifecycle test for the NSIS installer, with synthetic data only.
#
# It writes synthetic files into the per-user SecureVault data folders, records their SHA-256
# hashes, and then runs: silent install, an update-mode reinstall (/P /UPDATE, the two arguments
# the in-app updater's installer run uses from this template), uninstall, and reinstall. The data
# files must keep their hashes after each step. It never starts the app, never opens a vault and
# never reads real data. It installs and uninstalls the real program, so it refuses to run unless
# CI=true (GitHub Actions sets it) or ALLOW_LIFECYCLE_TEST=1 is set on a disposable test account.
# Decryption of vaults and backups is checked by hand; see tests/windows/README.md.
#requires -Version 5.1
param(
  [Parameter(Mandatory = $true)][string]$Installer
)
$ErrorActionPreference = "Stop"
if (-not $IsWindows -and $env:OS -ne "Windows_NT") { throw "This test runs on Windows only." }
if ($env:CI -ne "true" -and $env:ALLOW_LIFECYCLE_TEST -ne "1") {
  throw "Refusing to install and uninstall on this machine. Run it in CI, or set ALLOW_LIFECYCLE_TEST=1 on a disposable test account."
}

$dataRoot = Join-Path $env:LOCALAPPDATA "SecureVault"
$webRoot = Join-Path $env:LOCALAPPDATA "com.thomas.securevault"
$programDir = Join-Path $env:LOCALAPPDATA "Programs\SecureVault"
$marker = "SYNTHETIC-" + [guid]::NewGuid().ToString("N")
$failures = @()

function Write-Synthetic($path, $content) {
  New-Item -ItemType Directory -Force -Path (Split-Path $path) | Out-Null
  [IO.File]::WriteAllBytes($path, [Text.Encoding]::UTF8.GetBytes($content))
}
function Hashes($paths) { $paths | ForEach-Object { if (Test-Path $_) { "$($_)|$((Get-FileHash -Algorithm SHA256 $_).Hash)" } else { "$($_)|MISSING" } } }

$files = @(
  (Join-Path $dataRoot "profiles\user-svtest\vault.svlt"),
  (Join-Path $dataRoot "profiles\user-svtest\vault.svlt.bak"),
  (Join-Path $webRoot "EBWebView\Default\Local Storage\leveldb\synthetic.log")
)
Write-Synthetic $files[0] "$marker vault ciphertext placeholder"
Write-Synthetic $files[1] "$marker backup ciphertext placeholder"
Write-Synthetic $files[2] "$marker preferences placeholder"
$before = Hashes $files

function Check($name, $condition) {
  if ($condition) { "PASS  $name" } else { $script:failures += $name; "FAIL  $name" }
}

try {
  Start-Process -FilePath $Installer -ArgumentList "/S" -Wait
  Check "silent install creates the program folder" (Test-Path (Join-Path $programDir "SecureVault.exe"))
  Check "install keeps synthetic data unchanged" ((Hashes $files) -join "`n" -eq ($before -join "`n"))

  Start-Process -FilePath $Installer -ArgumentList "/P", "/UPDATE" -Wait
  Check "update-mode reinstall keeps synthetic data unchanged" ((Hashes $files) -join "`n" -eq ($before -join "`n"))

  $uninstall = Join-Path $programDir "uninstall.exe"
  Start-Process -FilePath $uninstall -ArgumentList "/S" -Wait
  Start-Sleep -Seconds 2
  Check "uninstall removes the program" (-not (Test-Path (Join-Path $programDir "SecureVault.exe")))
  Check "uninstall keeps synthetic data unchanged" ((Hashes $files) -join "`n" -eq ($before -join "`n"))

  Start-Process -FilePath $Installer -ArgumentList "/S" -Wait
  Check "reinstall keeps synthetic data unchanged" ((Hashes $files) -join "`n" -eq ($before -join "`n"))
} finally {
  if (Test-Path (Join-Path $programDir "uninstall.exe")) { Start-Process -FilePath (Join-Path $programDir "uninstall.exe") -ArgumentList "/S" -Wait }
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue (Join-Path $dataRoot "profiles\user-svtest")
  Remove-Item -Force -ErrorAction SilentlyContinue $files[2]
}
if ($failures.Count -gt 0) { throw "Lifecycle checks failed: $($failures -join '; ')" }
"All installer lifecycle checks passed."
