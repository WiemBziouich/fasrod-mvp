$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$targetHost = "fasrod-db-wiembziouich.aws-eu-west-1.turso.io"
$databaseUrl = "https://$targetHost"
$clipboardText = $null
$clipboardToken = $null
$stage = "startup"
$exitCode = 1

Push-Location $repoRoot
try {
  $stage = "environment cleanup"
  Remove-Item Env:\MIGRATION_AUTH_TOKEN -ErrorAction SilentlyContinue
  Remove-Item Env:\MIGRATION_DATABASE_URL -ErrorAction SilentlyContinue

  $stage = "Node.js lookup"
  $nodeCommand = Get-Command node -ErrorAction Stop
  [Console]::WriteLine(
    "Copy a newly generated token to the clipboard. Press Enter below when ready; do not paste the token into the prompt. The clipboard will be overwritten with a blank."
  )
  $stage = "waiting for confirmation"
  [void](Read-Host -Prompt "Press Enter to continue")
  $stage = "reading clipboard"
  $clipboardText = Get-Clipboard -Raw
  if ([string]::IsNullOrEmpty($clipboardText)) {
    [Console]::Error.WriteLine("The clipboard is empty; no database request was made.")
    $exitCode = 2
  } else {
    $clipboardToken = [regex]::Replace($clipboardText, '\s', '')
    $removedWhitespace = $clipboardText.Length - $clipboardToken.Length
    if ($removedWhitespace -gt 0) {
      [Console]::WriteLine(
        "Removed $removedWhitespace whitespace characters from clipboard formatting."
      )
    }
    if ([string]::IsNullOrEmpty($clipboardToken)) {
      [Console]::Error.WriteLine("The clipboard contained no token; no database request was made.")
      $exitCode = 2
    } else {
      $env:MIGRATION_DATABASE_URL = $databaseUrl
      $env:MIGRATION_AUTH_TOKEN = $clipboardToken
      $stage = "overwriting clipboard"
      Set-Clipboard -Value " "
      $clipboardText = $null
      $clipboardToken = $null

      $stage = "checking token format locally"
      & $nodeCommand.Source .\scripts\migrate.mjs token-check
      $exitCode = $LASTEXITCODE
      if ($exitCode -eq 0) {
        $stage = "running the read-only remote check"
        & $nodeCommand.Source .\scripts\migrate.mjs check --remote --expect-host $targetHost
        $exitCode = $LASTEXITCODE
      }
    }
  }
} catch {
  $errorType = $_.Exception.GetType().Name
  [Console]::Error.WriteLine("Stopped during $stage ($errorType). No credential values are displayed.")
  $exitCode = 1
} finally {
  Remove-Item Env:\MIGRATION_AUTH_TOKEN -ErrorAction SilentlyContinue
  Remove-Item Env:\MIGRATION_DATABASE_URL -ErrorAction SilentlyContinue
  $clipboardText = $null
  $clipboardToken = $null
  Pop-Location
}

exit $exitCode
