# Drop Room installer for Windows. Safe to run again: running it again updates the app.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$repo = 'PINCHsocials/drop-room'
$root = Join-Path $env:USERPROFILE 'Drop Room'
$app  = Join-Path $root 'app'

function Refresh-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User') }
function Has($c) { [bool](Get-Command $c -ErrorAction SilentlyContinue) }

Write-Host ''
Write-Host 'Installing Drop Room. This takes a few minutes. Please keep this window open.' -ForegroundColor Magenta
Write-Host ''

try {
  if (-not (Has 'winget')) {
    Write-Host 'This computer does not have winget. Open the Microsoft Store, search for App Installer, update it, then try again.' -ForegroundColor Yellow
    return
  }
  if (-not (Has 'node')) {
    Write-Host 'Step 1 of 4: installing Node.js. If Windows asks to make changes, click Yes.'
    winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
    Refresh-Path
  } else { Write-Host 'Step 1 of 4: Node.js is already installed.' }

  if (-not (Has 'ffmpeg')) {
    Write-Host 'Step 2 of 4: installing ffmpeg (the video editor part).'
    winget install -e --id Gyan.FFmpeg --accept-source-agreements --accept-package-agreements
    Refresh-Path
  } else { Write-Host 'Step 2 of 4: ffmpeg is already installed.' }

  Write-Host 'Step 3 of 4: downloading Drop Room.'
  New-Item -ItemType Directory -Force -Path $app | Out-Null
  $tmp = Join-Path $env:TEMP ('droproom-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  $zip = Join-Path $tmp 'drop-room.zip'
  Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/$repo/archive/refs/heads/main.zip" -OutFile $zip
  Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
  $src = Get-ChildItem -Path $tmp -Directory | Select-Object -First 1
  Copy-Item -Path (Join-Path $src.FullName '*') -Destination $app -Recurse -Force
  New-Item -ItemType File -Force -Path (Join-Path $app '.installed') | Out-Null
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue

  Write-Host 'Step 4 of 4: making the Desktop icon.'
  $node = (Get-Command node).Source
  & $node (Join-Path $app 'setup.js')

  Write-Host ''
  Write-Host 'All done! Opening Drop Room now. Next time, double click the Drop Room icon on your Desktop.' -ForegroundColor Green
  Write-Host 'Keep the black window open while you use it.'
  Start-Process -FilePath $node -ArgumentList ('"' + (Join-Path $app 'server.js') + '"') -WorkingDirectory $app
}
catch {
  Write-Host ''
  Write-Host 'Something went wrong. Take a screenshot of this window and send it to Dorsey.' -ForegroundColor Red
  Write-Host $_.Exception.Message
}
