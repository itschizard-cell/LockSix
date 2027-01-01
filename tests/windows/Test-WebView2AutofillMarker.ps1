# Windows only. Synthetic marker test for WebView2 password autosave and general autofill (F-02).
#
# It looks only at a disposable profile named svtest-autofill that you create for this test.
# Your real vault, profiles and backups are not opened. The marker is a random string that
# appears only in the synthetic username and entry name.
#
# Run in two steps:
#   1. .\Test-WebView2AutofillMarker.ps1            (prints the UI steps, then waits)
#   2. Do the UI steps, close SecureVault, press Enter. The script then scans the files.
#
# Expected result: no marker in the WebView2 profile's password or autofill stores, and no
# plaintext marker in the vault file. If the app refuses to unlock with the message about
# password autofill, the setting could not be applied on this runtime. That is also a result.
#requires -Version 5.1
param(
  [string]$Marker = ("SVMARK" + [guid]::NewGuid().ToString("N").Substring(0, 12)),
  [string]$AppDataRoot = (Join-Path $env:LOCALAPPDATA "com.thomas.securevault"),
  [string]$VaultRoot = (Join-Path $env:LOCALAPPDATA "SecureVault")
)
$ErrorActionPreference = "Stop"
if (-not $IsWindows -and $env:OS -ne "Windows_NT") { throw "This test runs on Windows only." }

$profileName = "svtest-autofill"
$masterPassword = "SYNTH-$Marker-passphrase-0123456789"
$entryPassword = "SYNTH-$Marker-entry-pw"

Write-Host ""
Write-Host "Marker: $Marker   (synthetic, safe to print)"
Write-Host ""
Write-Host "UI steps, using only the synthetic profile:"
Write-Host "  1. Start SecureVault. Click 'Create local profile' with username '$profileName'"
Write-Host "     and master password '$masterPassword'."
Write-Host "  2. Click '+ Add Entry'. Name: 'Synthetic $Marker'. Username: '$Marker-user'."
Write-Host "     Password: '$entryPassword'. Save the entry."
Write-Host "  3. Click 'Lock vault'. Then close SecureVault completely."
Write-Host "  4. Optional: start SecureVault again, type the profile name, and click into the"
Write-Host "     master password field so any browser suggestion would appear. Close it again."
Write-Host ""
Read-Host "Press Enter after SecureVault is fully closed"

if (Get-Process -Name "securevault" -ErrorAction SilentlyContinue) {
  throw "SecureVault is still running. Close it and run the script again."
}

function Test-ContainsMarker([string]$Path) {
  foreach ($enc in @("ascii", "unicode")) {
    if (Select-String -LiteralPath $Path -Pattern $Marker -SimpleMatch -Encoding $enc -Quiet) { return $true }
  }
  return $false
}

$failures = @()

# 1. WebView2 profile stores that autofill and password saving would write to.
$webviewRoot = Join-Path $AppDataRoot "EBWebView"
$targets = @()
if (Test-Path $webviewRoot) {
  $targets = Get-ChildItem -LiteralPath $webviewRoot -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^(Login Data|Login Data For Account|Web Data|Web Data-journal|Login Data-journal)' -or $_.FullName -match 'Local Storage\\leveldb' }
  Write-Host "Scanned $($targets.Count) WebView2 autofill and storage files under $webviewRoot"
} else {
  Write-Host "No WebView2 profile at $webviewRoot. Nothing was stored there."
}
foreach ($file in $targets) {
  if (Test-ContainsMarker $file.FullName) {
    $failures += "Marker found in WebView2 store: $($file.FullName)"
    Write-Host "FAIL  marker found in $($file.Name)"
  }
}
if (-not ($failures | Where-Object { $_ -like "Marker found in WebView2*" })) {
  Write-Host "PASS  marker not found in WebView2 password or autofill stores"
}

# 2. The encrypted vault file must not hold the marker in plaintext.
$vaultFiles = Get-ChildItem -LiteralPath (Join-Path $VaultRoot "profiles\user-$profileName") -Filter "*.svlt*" -ErrorAction SilentlyContinue
if (-not $vaultFiles) { throw "No vault file found for the synthetic profile. Did step 1 complete?" }
foreach ($file in $vaultFiles) {
  if (Test-ContainsMarker $file.FullName) { $failures += "Plaintext marker in $($file.Name)"; Write-Host "FAIL  plaintext marker in $($file.Name)" }
  else { Write-Host "PASS  no plaintext marker in $($file.Name)" }
}

if ($failures.Count -gt 0) {
  Write-Host ""
  Write-Host "Result: FAIL. Record the file names above and attach them to the audit notes."
  exit 1
}
Write-Host ""
Write-Host "Result: PASS for this run. This does not prove the absence of every browser store."
