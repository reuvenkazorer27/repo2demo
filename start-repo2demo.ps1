# Starts the repo2demo UI (if it is not running yet) and opens it in the default browser.
# Used by the desktop shortcut; safe to run any number of times.
$ErrorActionPreference = 'SilentlyContinue'
$app  = Split-Path -Parent $MyInvocation.MyCommand.Path
$url  = 'http://127.0.0.1:4180/'
$port = 4180

function Test-Up { try { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 "$($url)api/status").StatusCode -eq 200 } catch { $false } }

if (-not (Test-Up)) {
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) {
    Add-Type -AssemblyName PresentationFramework
    [System.Windows.MessageBox]::Show('Node.js was not found. Install Node 24+ and try again.', 'repo2demo') | Out-Null
    exit 1
  }
  New-Item -ItemType Directory -Force (Join-Path $app 'logs') | Out-Null
  Start-Process -FilePath $node -ArgumentList 'server.mjs' -WorkingDirectory $app -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $app 'logs\server.log') -RedirectStandardError (Join-Path $app 'logs\server.err.log')
  for ($i = 0; $i -lt 40 -and -not (Test-Up); $i++) { Start-Sleep -Milliseconds 250 }
}
Start-Process $url
