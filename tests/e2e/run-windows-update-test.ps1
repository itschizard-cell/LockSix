# TEST ONLY. Runs on a disposable Windows CI runner. It does this, in order:
#   1. generates a key pair for this job only (written under RUNNER_TEMP, never to the repo or an artifact)
#   2. builds the 0.1.2 installer and the 0.1.3 installer with the test-only config overlay
#   3. signs the 0.1.3 installer with the job key, bound to version 0.1.3
#   4. starts the local HTTPS test feed and runs the UI harness against the installed app
# Nothing here is a production build, and the key is discarded when the job ends.
param(
  [string]$Work = (Join-Path $env:RUNNER_TEMP 'e2e'),
  [string]$Old = '0.1.2',
  [string]$New = '0.1.3',
  [int]$HttpsPort = 8443,
  [int]$ControlPort = 8444
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:GITHUB_ACTIONS -ne 'true' -or -not $env:RUNNER_TEMP) { throw 'Run this certificate-trusting harness only on a disposable GitHub Actions Windows runner.' }
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$e2e = Join-Path $root 'tests\e2e'
$tauri = Join-Path $root 'node_modules\@tauri-apps\cli\tauri.js'
$out = Join-Path $e2e 'out'
New-Item -ItemType Directory -Force -Path $Work, $out | Out-Null

function Step([string]$m) { Write-Host "`n==== $m" }
# Command output goes to the log host, not the pipeline. Otherwise PowerShell returns it from any function
# that calls this, and the signer was handed build output instead of a file path in run 52367519339.
function Invoke-Checked([string]$file, [string[]]$arguments) {
  & $file @arguments | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "$file exited with $LASTEXITCODE" }
}

Step 'Parse the PowerShell test harness before building'
foreach ($scriptFile in @($PSCommandPath, (Join-Path $e2e 'uia-update-test.ps1'))) {
  $tokens = $null; $errors = $null
  [System.Management.Automation.Language.Parser]::ParseFile($scriptFile, [ref]$tokens, [ref]$errors) | Out-Null
  if ($errors.Count -gt 0) {
    $details = $errors | ForEach-Object { '{0}:{1}:{2}: {3}' -f $scriptFile, $_.Extent.StartLineNumber, $_.Extent.StartColumnNumber, $_.Message }
    throw ($details -join "`n")
  }
}
Step 'Run the native install-lock guard regression test (Windows)'
Invoke-Checked 'cargo' @('test', '--locked', '--manifest-path', (Join-Path $root 'src-tauri\Cargo.toml'), 'native_install_refuses_unlocked_session')

Step 'Generate the job-only test key pair'
$pw = -join ((48..57 + 65..90 + 97..122) | Get-Random -Count 32 | ForEach-Object { [char]$_ })
Write-Host "::add-mask::$pw"
$keyFile = Join-Path $Work 'job-only.key'
Invoke-Checked 'node' @($tauri, 'signer', 'generate', '-w', $keyFile, '-p', $pw, '--ci')
$pubFile = "$keyFile.pub"
if (-not (Test-Path $pubFile)) { throw 'public key was not written' }

Step 'Write the test-only config overlay (local feed and job public key)'
$overlay = Join-Path $Work 'overlay.json'
Invoke-Checked 'node' @((Join-Path $e2e 'make-test-overlay.mjs'), '--pubkey-file', $pubFile, '--https-port', "$HttpsPort", '--out', $overlay)

Step 'Create the local HTTPS certificate'
$openssl = 'C:\Program Files\Git\usr\bin\openssl.exe'
if (-not (Test-Path $openssl)) { throw 'Git for Windows openssl not found' }
$crt = Join-Path $Work 'feed.crt'
$keyPem = Join-Path $Work 'feed.key'
Invoke-Checked $openssl @('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', $keyPem, '-out', $crt, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,digitalSignature,keyCertSign', '-addext', 'extendedKeyUsage=serverAuth')
Write-Host 'certificate written'

Step 'Trust the test CA on this disposable runner only'
$der = Join-Path $Work 'feed.der'
Invoke-Checked $openssl @('x509', '-in', $crt, '-outform', 'DER', '-out', $der)
Write-Host 'DER written'
# The runner is elevated and disposable, so the test CA goes in the machine Root store. The per-user store
# add blocked on a Windows prompt in run 52351966433 and could not be answered. The add runs in a child job
# with a time limit, so a hang fails in one minute with a clear message instead of at the 90 minute limit.
$job = Start-Job -ScriptBlock {
  param($path)
  $cert = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($path)
  $store = [System.Security.Cryptography.X509Certificates.X509Store]::new('Root', 'LocalMachine')
  $store.Open('ReadWrite')
  $store.Add($cert)
  $store.Close()
  $cert.Thumbprint
} -ArgumentList $der
if (-not (Wait-Job $job -Timeout 60)) {
  Stop-Job $job
  throw 'Adding the test CA to the machine Root store did not finish within 60 seconds. This usually means a Windows trust prompt or the runner is not elevated.'
}
$thumb = Receive-Job $job
Remove-Job $job -Force
if (-not (Get-ChildItem Cert:\LocalMachine\Root | Where-Object { $_.Thumbprint -eq $thumb })) { throw 'test CA was not found in the machine Root store' }
Write-Host "test CA trusted on this runner: $thumb"

function Build-Installer([string]$version) {
  Invoke-Checked 'node' @((Join-Path $e2e 'set-version.mjs'), $version)
  Invoke-Checked 'npx' @('tauri', 'build', '--bundles', 'nsis', '--config', $overlay)
  $exe = Get-ChildItem (Join-Path $root 'src-tauri\target\release\bundle\nsis') -Filter "SecureVault_${version}_x64-setup.exe" | Select-Object -First 1
  if (-not $exe) { throw "installer for $version was not produced" }
  $copy = Join-Path $Work "$version-setup.exe"
  Copy-Item $exe.FullName $copy -Force
  return $copy
}

Step "Build the $Old test installer (the version under test starts here)"
$oldSetup = Build-Installer $Old
Step "Build the $New test installer"
$newSetup = Build-Installer $New

Step "Sign the $New installer with the job key, bound to version $New"
$env:TAURI_SIGNING_PRIVATE_KEY_PATH = $keyFile
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = $pw
Invoke-Checked 'npx' @('tauri', 'signer', 'sign', '--app-version', $New, $newSetup)
Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY_PATH, Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD
$newSig = "$newSetup.sig"
if (-not (Test-Path $newSig)) { throw 'signature was not written' }

Step 'Create the feed packages (valid, slow, tampered)'
$feed = Join-Path $Work 'feed'
Invoke-Checked 'node' @((Join-Path $e2e 'make-feed.mjs'), '--installer', $newSetup, '--sig', $newSig, '--out', $feed)

Step 'Start the local test feed'
$feedLog = Join-Path $out 'feed-server.log'
$feedProc = Start-Process -FilePath 'node' -ArgumentList @((Join-Path $e2e 'feed-server.mjs'), '--feed', $feed, '--https-port', "$HttpsPort", '--control-port', "$ControlPort", '--key', $keyPem, '--cert', $crt) -PassThru -WindowStyle Hidden -RedirectStandardOutput $feedLog -RedirectStandardError "$feedLog.err"
Start-Sleep -Seconds 3

Step 'Run the UI Automation test against the installed app'
$harnessExit = 0
try {
  & (Join-Path $e2e 'uia-update-test.ps1') -OldInstaller $oldSetup -Out $out -Control "http://127.0.0.1:$ControlPort"
  if ($LASTEXITCODE -ne 0) { throw "UI test reported failures (exit $LASTEXITCODE)" }
} catch {
  $harnessExit = 1
  Write-Host "UI test failed: $_"
} finally {
  Stop-Process -Id $feedProc.Id -Force -ErrorAction SilentlyContinue
  Write-Host '---- feed server output ----'
  foreach ($f in @($feedLog, "$feedLog.err")) { if (Test-Path $f) { Get-Content $f | Select-Object -Last 60 } }
}

Step 'Write the evidence files (hashes and the signing log, no key material)'
$evidence = Join-Path $out 'evidence'
New-Item -ItemType Directory -Force -Path $evidence | Out-Null
Copy-Item $oldSetup, $newSetup, $newSig -Destination $evidence
Get-FileHash -Algorithm SHA256 (Join-Path $evidence (Split-Path $oldSetup -Leaf)), (Join-Path $evidence (Split-Path $newSetup -Leaf)) | ForEach-Object { "$($_.Hash.ToLower())  $(Split-Path $_.Path -Leaf)" } | Set-Content (Join-Path $evidence 'SHA256SUMS.txt')
Get-Content (Join-Path $evidence 'SHA256SUMS.txt')
exit $harnessExit
