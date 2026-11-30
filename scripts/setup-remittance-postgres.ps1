$ErrorActionPreference = 'Stop'
$project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$local = Join-Path $project '.local'
$profilePath = Join-Path $local 'remittance-postgres.clixml'
$receiptPath = Join-Path $local 'remittance-postgres-result.json'
$setupKeys = 'NUKHBAPAY_REMITTANCE_SETUP_ADMIN', 'NUKHBAPAY_REMITTANCE_SETUP_RUNTIME', 'NUKHBAPAY_REMITTANCE_SETUP_CLUSTER'

function Unlock-SetupSecret([Security.SecureString]$Value) {
  $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Value)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
}

function Write-SetupReceipt($Value) {
  $Value | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $receiptPath -Encoding ascii
}

$failed = $false
try {
  $Host.UI.RawUI.WindowTitle = 'NukhbaPay | Local PostgreSQL remittance schema'
  $node = (Get-Command node.exe -CommandType Application).Source
  $inspection = Get-Content -LiteralPath (Join-Path $local 'windows-staff-inspection.json') -Raw | ConvertFrom-Json
  if ($inspection.targetVerified -ne $true -or $inspection.systemIdentifier -notmatch '^[1-9][0-9]{15,19}$' -or
      (Get-Service -Name 'postgresql-x64-18').Status -ne 'Running') {
    throw 'The previously verified local PostgreSQL 18 service is unavailable.'
  }
  Write-SetupReceipt @{status = 'awaiting-private-postgres-login'}
  Write-Host 'Target database nukhbapay_remittance_sandbox on 127.0.0.1:5432.'
  $admin = Read-Host 'Enter the local PostgreSQL postgres password' -AsSecureString
  if (!$admin.Length) { throw 'No administrator password was supplied.' }

  if (!(Test-Path -LiteralPath $profilePath)) {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
      $rng.GetBytes($bytes)
      $secret = ConvertTo-SecureString ([BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()) -AsPlainText -Force
      @{cluster = $inspection.systemIdentifier; runtimePassword = $secret} | Export-Clixml -LiteralPath $profilePath -NoClobber
    } finally {
      [Array]::Clear($bytes, 0, $bytes.Length)
      $rng.Dispose()
      if ($secret) { $secret.Dispose() }
    }
  }
  if ((Get-Item -LiteralPath $profilePath).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'Unexpected remittance PostgreSQL credential path.'
  }
  $profile = Import-Clixml -LiteralPath $profilePath
  if ($profile.cluster -cne $inspection.systemIdentifier -or $profile.runtimePassword -isnot [Security.SecureString] -or
      $profile.runtimePassword.Length -ne 64) { throw 'The protected remittance role credential is invalid.' }

  $env:NUKHBAPAY_REMITTANCE_SETUP_ADMIN = Unlock-SetupSecret $admin
  $env:NUKHBAPAY_REMITTANCE_SETUP_RUNTIME = Unlock-SetupSecret $profile.runtimePassword
  $env:NUKHBAPAY_REMITTANCE_SETUP_CLUSTER = $inspection.systemIdentifier
  Write-SetupReceipt @{status = 'applying-migrations'}
  $raw = & $node (Join-Path $PSScriptRoot 'setup-remittance-postgres.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'The remittance schema setup stopped. See the message above.' }
  $result = $raw | ConvertFrom-Json
  if ($result.database -cne 'nukhbapay_remittance_sandbox' -or $result.runtimeVerified -ne $true) {
    throw 'The remittance schema verification response was invalid.'
  }
  Write-SetupReceipt $result
  Write-Host ('PostgreSQL migration {0} {1}. Verified {2} business tables and the runtime login.' -f `
    $result.migration.version, $result.status, $result.tables.Count)
} catch {
  $failed = $true
  Write-SetupReceipt @{status = 'failed'}
  Write-Host $_.Exception.Message
} finally {
  foreach ($key in $setupKeys) { [Environment]::SetEnvironmentVariable($key, $null, 'Process') }
  if ($admin) { $admin.Dispose() }
  if ($profile.runtimePassword -is [Security.SecureString]) { $profile.runtimePassword.Dispose() }
}
[void](Read-Host 'Press Enter to close')
if ($failed) { exit 1 }
