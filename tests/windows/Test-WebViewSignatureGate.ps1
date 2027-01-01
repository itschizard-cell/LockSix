# Windows only. Checks the same predicate that installer.nsi uses before it runs the
# WebView2 bootstrapper: Authenticode status Valid and subject O=Microsoft Corporation.
# Uses only Microsoft's own system binary and files generated here. Nothing is installed.
#requires -Version 5.1
param(
  # Optional: path to a downloaded MicrosoftEdgeWebview2Setup.exe to check as well.
  [string]$BootstrapperPath
)
$ErrorActionPreference = "Stop"
if (-not $IsWindows -and $env:OS -ne "Windows_NT") { throw "This test runs on Windows only." }

function Test-InstallerPredicate([string]$Path) {
  $s = Get-AuthenticodeSignature -LiteralPath $Path
  return ($s.Status -eq "Valid" -and $s.SignerCertificate.Subject -match "O=Microsoft Corporation")
}

$work = Join-Path $env:TEMP ("sv-sigtest-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $work | Out-Null
$failures = @()
try {
  $signed = Join-Path $env:WINDIR "System32\notepad.exe"
  if (Test-InstallerPredicate $signed) { "PASS  Microsoft-signed system binary is accepted" } else { $failures += "Microsoft-signed binary was rejected"; "FAIL  Microsoft-signed binary was rejected" }

  $unsigned = Join-Path $work "unsigned.exe"
  [IO.File]::WriteAllBytes($unsigned, [byte[]](0x4D, 0x5A, 0x90, 0x00, 0x03, 0x00))
  if (-not (Test-InstallerPredicate $unsigned)) { "PASS  Unsigned file is rejected" } else { $failures += "Unsigned file was accepted"; "FAIL  Unsigned file was accepted" }

  $tampered = Join-Path $work "tampered.exe"
  Copy-Item -LiteralPath $signed -Destination $tampered
  $stream = [IO.File]::Open($tampered, "Append", "Write")
  $stream.WriteByte(0x00)
  $stream.Close()
  if (-not (Test-InstallerPredicate $tampered)) { "PASS  Modified copy of a signed binary is rejected" } else { $failures += "Modified signed binary was accepted"; "FAIL  Modified signed binary was accepted" }

  if ($BootstrapperPath) {
    if (Test-InstallerPredicate $BootstrapperPath) { "PASS  Supplied bootstrapper passes the installer predicate" } else { $failures += "Supplied bootstrapper failed the predicate"; "FAIL  Supplied bootstrapper failed the predicate" }
  }
}
finally {
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
if ($failures.Count -gt 0) { exit 1 }
"All signature gate checks passed."
