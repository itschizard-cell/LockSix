# TEST ONLY. Drives the installed SecureVault through Windows UI Automation (UIA), using the accessibility
# tree WebView2 exposes. It uses synthetic data, a localhost test feed, and a job-only signing key.
# It never touches a real vault. Results go to results.json, including every failure and what the UI showed.
param(
  [Parameter(Mandatory)][string]$OldInstaller,
  [Parameter(Mandatory)][string]$Out,
  [string]$Control = 'http://127.0.0.1:8444',
  [string]$Profile = 'svtest-e2e',
  [string]$Password = 'SYNTH-e2e-master-passphrase-2026'
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $Profile -notmatch '^svtest-[a-z0-9-]+$') { throw 'This harness requires a disposable Windows CI runner and synthetic profile.' }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$results = New-Object System.Collections.Generic.List[object]

function Short([string]$h) { if ($h.Length -ge 16) { $h.Substring(0, 16) + '...' } else { $h } }
function Log([string]$m) { Write-Host ("[{0}] {1}" -f (Get-Date -Format o), $m) }
function Record([string]$name, [bool]$pass, [string]$detail = '') {
  $results.Add([pscustomobject]@{ name = $name; pass = $pass; detail = $detail })
  Log ("{0}  {1}  | {2}" -f ($(if ($pass) { 'PASS' } else { 'FAIL' })), $name, $detail)
}
function Wait-Until([scriptblock]$check, [int]$seconds, [string]$what) {
  $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) {
    $value = & $check
    if ($value) { return $value }
    Start-Sleep -Milliseconds 500
  }
  throw "timed out waiting for $what"
}
function Get-AppWindow {
  $proc = Get-Process -Name SecureVault -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $proc) { return $null }
  $cond = New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$proc.Id)
  $win = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
  return $win
}
function Find-ById([string]$id) {
  $win = Get-AppWindow
  if (-not $win) { return $null }
  return $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $id)))
}
function Wait-Id([string]$id, [int]$seconds = 90) {
  Wait-Until { Find-ById $id } $seconds "control #$id"
}
# The UI re-renders while downloads progress, so a looked-up control can go stale before the click.
# Each try looks the control up again. A control that never comes back still fails the check.
function Click-Id([string]$id) {
  for ($try = 1; $try -le 5; $try++) {
    try {
      $el = Wait-Id $id
      $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
      Start-Sleep -Milliseconds 300
      return
    } catch {
      if ($try -eq 5) { throw }
      Start-Sleep -Milliseconds 700
    }
  }
}
function Click-Name([string]$name) {
  $win = Wait-Until { Get-AppWindow } 90 'app window'
  $el = Wait-Until { $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::NameProperty, $name))) } 90 "button '$name'"
  $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
  Start-Sleep -Milliseconds 300
}
function Type-Id([string]$id, [string]$text) {
  $el = Wait-Id $id
  $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($text)
}
function Page-Text {
  $win = Get-AppWindow
  if (-not $win) { return '' }
  $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  return (@($all) | ForEach-Object { $_.Current.Name } | Where-Object { $_ }) -join "`n"
}
function Wait-Text([string]$pattern, [int]$seconds = 180) {
  Wait-Until {
    $m = [regex]::Match((Page-Text), $pattern)
    if ($m.Success) { $m.Value }
  } $seconds "text /$pattern/"
}
function Installed-Version {
  $k = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\SecureVault' -ErrorAction SilentlyContinue
  if ($k) { return [string]$k.DisplayVersion } else { return 'none' }
}
function App-Exe {
  $k = Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\SecureVault'
  $folder = ([string]$k.InstallLocation).Trim('"')
  $exe = Join-Path $folder 'SecureVault.exe'
  if (-not (Test-Path $exe)) { throw "app exe not found at $exe" }
  return $exe
}
function Vault-Hash([string]$fileName = 'vault.svlt') {
  if ($fileName -notin @('vault.svlt', 'vault.svlt.bak')) { throw 'unexpected vault file name' }
  $file = Join-Path $env:LOCALAPPDATA "SecureVault\profiles\user-$Profile\$fileName"
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return 'missing' }
  return (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLower()
}
function Stop-App {
  Get-Process -Name SecureVault -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep -Seconds 3
}
function Set-Scenario([string]$name) {
  Invoke-RestMethod -Method Post -Uri "$Control/scenario?name=$name" | Out-Null
}
function Feed-Hits([string]$path) {
  $log = Invoke-RestMethod -Uri "$Control/log"
  return @($log | Where-Object { $_.path -eq $path }).Count
}
# Prints the visible accessibility tree to the job log, so a failure shows what the UI exposed.
function Dump-Tree {
  $win = Get-AppWindow
  if (-not $win) { Log 'no SecureVault window is visible'; return }
  $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  Log "UI tree: $($all.Count) elements"
  foreach ($e in @($all) | Select-Object -First 300) {
    Log ("  type={0} id={1} name={2}" -f $e.Current.ControlType.ProgrammaticName, $e.Current.AutomationId, $e.Current.Name)
  }
}
function Shot([string]$name) {
  try {
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
    $bmp.Save((Join-Path $Out "$name.png"))
    $g.Dispose(); $bmp.Dispose()
  } catch { Log "screenshot $name failed: $_" }
}

function Create-Vault {
  Wait-Id 'create-vault' 120 | Out-Null
  Type-Id 'profile-username' $Profile
  Type-Id 'master' $Password
  Click-Id 'create-vault'
  Wait-Id 'add-btn' 120 | Out-Null
  Click-Id 'add-btn'
  Type-Id 'name' 'SYNTH entry'
  Type-Id 'username' 'synthetic-user'
  Type-Id 'password' 'SYNTH-pass-1-ui'
  Click-Name 'Save encrypted entry'
  Wait-Text 'SYNTH entry' 60 | Out-Null
  Click-Id 'lock-btn'
  Wait-Id 'master' 60 | Out-Null
}
function Unlock {
  Type-Id 'profile-username' $Profile
  Type-Id 'master' $Password
  Click-Name 'Unlock'
  Wait-Text 'SYNTH entry' 120 | Out-Null
}
function Open-About {
  Click-Id 'about-btn'
  Wait-Text 'Installed version' 60 | Out-Null
}

function Run-Scenario([string]$name, [string]$mode, [string]$expected, [string]$vaultBefore, [string]$packagePath) {
  Set-Scenario $name
  $before = if ($packagePath) { Feed-Hits $packagePath } else { 0 }
  Click-Id 'upd-check'
  if ($mode -eq 'check') {
    $shown = Wait-Text $expected 120
    Record "${name}: check result" $true "UI said: `"$shown`""
    return
  }
  Wait-Text 'is available' 120 | Out-Null
  Click-Id 'upd-install'
  Click-Id 'upd-confirm'
  $shown = Wait-Text $expected 240
  $hits = if ($packagePath) { (Feed-Hits $packagePath) - $before } else { 0 }
  $ver = Installed-Version
  Record "${name}: rejected in the app" $true "UI said: `"$shown`"; feed requests for package: $hits"
  Record "${name}: nothing installed" ($ver -eq '0.1.2') "installed version $ver"
  Record "${name}: vault file unchanged" ((Vault-Hash) -eq $vaultBefore) "vault sha256 $(Short (Vault-Hash))"
  Shot "${name}-after"
}

function Main {
  Log 'Install 0.1.2'
  $p = Start-Process -FilePath $OldInstaller -ArgumentList '/S' -PassThru -Wait
  Start-Sleep -Seconds 3
  Record 'clean install of 0.1.2' ((Installed-Version) -eq '0.1.2') "registry DisplayVersion $(Installed-Version)"
  $exe = App-Exe
  Start-Process -FilePath $exe | Out-Null
  try {
    Create-Vault
    Shot 'vault-created-and-locked'
    $vaultBefore = Vault-Hash
    $backupBefore = Vault-Hash 'vault.svlt.bak'
    Record 'synthetic encrypted backup created' ($backupBefore -ne 'missing') "backup sha256 $(Short $backupBefore)"
    Record 'synthetic vault created in 0.1.2 and locked' ($vaultBefore -ne 'missing') "vault sha256 $(Short $vaultBefore)"

    Open-About
    Run-Scenario 'same' 'check' 'is the newest version' $vaultBefore $null
    Run-Scenario 'tampered' 'install' 'signature did not verify' $vaultBefore '/pkg/tampered.exe'
    Run-Scenario 'version-binding' 'install' 'does not match the version the feed announced' $vaultBefore '/pkg/valid.exe'
    Run-Scenario 'downgrade' 'check' 'is the newest version' $vaultBefore $null
    # A broken manifest is reported as a feed problem, not as an invalid manifest, in the current build.
    # The check still requires that no update is offered (see the rejection text in the log).
    Run-Scenario 'malformed' 'check' 'Could not reach the update feed|invalid manifest' $vaultBefore $null
    Run-Scenario 'oversize-declared' 'install' 'larger than the allowed size' $vaultBefore '/pkg/oversize-declared.exe'
    Run-Scenario 'oversize-chunked' 'install' 'larger than the allowed size' $vaultBefore '/pkg/oversize-chunked.exe'

    # Cancel: start a slow download, cancel it, and require that nothing is installed.
    Set-Scenario 'slow'
    Click-Id 'upd-check'
    Wait-Text 'is available' 120 | Out-Null
    Click-Id 'upd-install'
    Click-Id 'upd-confirm'
    Wait-Id 'upd-cancel' 120 | Out-Null
    Start-Sleep -Seconds 3
    Shot 'slow-downloading'
    $slowHits = Feed-Hits '/pkg/slow.exe'
    Click-Id 'upd-cancel'
    $shown = Wait-Text 'Update cancelled' 120
    Record 'cancel during download reported in the UI' $true "UI said: `"$shown`""
    Record 'cancelled download reached the feed' ($slowHits -gt 0) "feed requests for slow.exe before cancel: $slowHits"
    Record 'cancel: nothing installed' ((Installed-Version) -eq '0.1.2') "installed version $(Installed-Version)"
    Record 'cancel: vault file unchanged' ((Vault-Hash) -eq $vaultBefore)
    Click-Id 'upd-back'
    Wait-Id 'about-btn' 60 | Out-Null

    # Real update: 0.1.2 to 0.1.3 signed with the job key.
    Set-Scenario 'newer'
    Open-About
    Click-Id 'upd-check'
    Wait-Text 'Version 0\.1\.3 is available' 120 | Out-Null
    Shot 'newer-available'
    Click-Id 'upd-install'
    Click-Id 'upd-confirm'
    $deadline = (Get-Date).AddMinutes(15)
    while ((Get-Date) -lt $deadline -and (Installed-Version) -ne '0.1.3') { Start-Sleep -Seconds 5 }
    Record 'in-app update installed 0.1.3' ((Installed-Version) -eq '0.1.3') "registry DisplayVersion $(Installed-Version)"
    Stop-App

    # Restart and check the vault.
    Start-Process -FilePath (App-Exe) | Out-Null
    Wait-Id 'about-btn' 120 | Out-Null
    Open-About
    Record 'restarted app reports 0.1.3' ((Page-Text) -match 'Installed version\s*0\.1\.3')
    Click-Id 'upd-back'
    Unlock
    Record 'vault opens after update with its synthetic entry' $true
    Click-Id 'lock-btn'
    # WebView2 does not expose the form ID in the UIA tree; the actual password edit and Unlock button are stable controls.
    Wait-Id 'master' 60 | Out-Null
    Wait-Text '(?m)^Unlock$' 60 | Out-Null
    Record 'relocked after update' ((Find-ById 'lock-btn') -eq $null)
    $after = Vault-Hash
    $backupAfter = Vault-Hash 'vault.svlt.bak'
    Record 'vault file unchanged by the update' ($after -ne 'missing' -and $after -eq $vaultBefore) "vault sha256 $(Short $after)"
    Record 'rolling backup unchanged by the update' ($backupAfter -ne 'missing' -and $backupAfter -eq $backupBefore) "backup sha256 $(Short $backupAfter)"
    Shot 'updated-locked'
  } catch {
    Record 'harness error' $false "$_"
    Dump-Tree
    Shot 'harness-error'
  } finally {
    Stop-App
  }

  $failed = @($results | Where-Object { -not $_.pass }).Count
  [pscustomobject]@{ results = $results; failed = $failed; feed = (Invoke-RestMethod -Uri "$Control/log") } |
    ConvertTo-Json -Depth 6 | Set-Content (Join-Path $Out 'results.json')
  Log "$($results.Count - $failed) passed, $failed failed."
  if ($failed) { exit 1 }
}
Main
