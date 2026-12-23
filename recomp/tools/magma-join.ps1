# Magma Join: the small launcher for a friend's PC. It plays a friend's Magma game over the internet as player 2: picture and sound come from
# their PC, this PC's controller goes back. It holds no game and needs no disc.
# Paste into PowerShell on the PC that joins:
#   irm https://raw.githubusercontent.com/coye2/ube/recomp/recomp/tools/magma-join.ps1 | iex
# Puts everything into  <your user folder>\Magma Join  and a shortcut on the desktop. Run it again to update; delete the folder to remove it.
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$To = Join-Path $env:USERPROFILE 'Magma Join'; $Tmp = Join-Path $env:TEMP ('magma-join-' + [Guid]::NewGuid().ToString('N')); $Exe = Join-Path $To 'Magma Join.exe'
$Libs = @(,@('https://github.com/encounter/dawn/releases/download/v20260807.225922/dawn-windows-amd64.tar.gz', '42a7a295c87b2e8a36312e2f84a5823aac63325e8e1d271bc7ced6f83bfb075f', 'webgpu_dawn.dll')) + @(,@('https://github.com/encounter/sdl3-build/releases/download/v3.4.20/SDL3-windows-amd64.tar.gz', '53fe83d1ed76a76873cd9e852ccfddb68aeef394650377de1de26741663031f9', 'SDL3.dll'))
try {
  Write-Host 'Getting Magma Join...'; New-Item -ItemType Directory -Force $To, $Tmp | Out-Null
  Get-Process 'Magma Join' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe } | Stop-Process -Force; Start-Sleep -Milliseconds 300
  $zip = Join-Path $Tmp 'code.zip'; (New-Object Net.WebClient).DownloadFile('https://codeload.github.com/coye2/ube/zip/refs/heads/recomp', $zip); Add-Type -AssemblyName System.IO.Compression.FileSystem
  $z = [IO.Compression.ZipFile]::OpenRead($zip)
  try { foreach ($e in $z.Entries) {
    $n = $e.FullName; $d = $null
    if ($n -match '/recomp/native/prebuilt/windows-x64/([^/]+\.dll)$') { $d = $Matches[1] } elseif ($n -match '/recomp/native/prebuilt/magma-join/([^/]+\.exe)$') { $d = $Matches[1] } elseif ($n -match '/recomp/native/icons/([^/]+\.png)$') { $d = 'icons\' + $Matches[1] } elseif ($n -match '/recomp/native/boot/coyelabs\.png$') { $d = 'boot.png' } elseif ($n -match '/recomp/native/third_party/online/LICENSES\.txt$') { $d = 'LICENSES.txt' }
    if ($d) { $f = Join-Path $To $d; New-Item -ItemType Directory -Force (Split-Path $f) | Out-Null; [IO.Compression.ZipFileExtensions]::ExtractToFile($e, $f, $true) }
  } } finally { $z.Dispose() }
  foreach ($l in $Libs) { if (-not (Test-Path (Join-Path $To $l[2]))) {
    Write-Host "Getting $($l[2])..."; $f = Join-Path $Tmp "$($l[2]).tar.gz"; (New-Object Net.WebClient).DownloadFile($l[0], $f); if ((Get-FileHash $f -Algorithm SHA256).Hash -ne $l[1]) { throw "the download of $($l[2]) is damaged, please try again" }
    & "$env:SystemRoot\System32\tar.exe" -xf $f -C $To --strip-components=2 './bin/*'; if ($LASTEXITCODE -ne 0) { throw "$($l[2]) could not be unpacked" } } }
  if (-not (Test-Path $Exe)) { throw 'the launcher is missing from the download' }
  $s = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath('Desktop')) 'Magma Join.lnk')); $s.TargetPath = $Exe; $s.WorkingDirectory = $To; $s.IconLocation = "$Exe,0"; $s.Description = "Join a friend's Magma game"; $s.Save()
  Write-Host 'Done. "Magma Join" is on the desktop, and opens now.' -ForegroundColor Green; Start-Process $Exe -WorkingDirectory $To
} catch { Write-Host "That did not work: $_" -ForegroundColor Red } finally { Remove-Item -Recurse -Force $Tmp -ErrorAction SilentlyContinue }
