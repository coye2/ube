# Nagi (PC port), hands-free: gets the tools, builds Wind Waker from your own disc image, runs it in a window for 60 seconds, and
# sends the report to your Cloudflare database (ube-reports, kind recomp-pc), the same place the phone page reports to.
# Start it (Takumi or any PowerShell):
#   irm https://raw.githubusercontent.com/coye2/ube/recomp/recomp/tools/pc-run.ps1 | iex
# With options:  & ([scriptblock]::Create((irm <that address>))) -Disc 'D:\game.rvz' -Seconds 180 -Watch
#   -Disc     the disc image (.rvz/.iso/.ciso); otherwise common folders are searched for Wind Waker (USA, Europe, Japan)
#   -Title    try out another GameCube game: finds the disc image whose title contains this word, builds it without a function list and
#             runs it for a first look, all in its own folder  port-test  (Nagi and its saves are not touched)
#   -Watch    after the run, rebuild and rerun whenever a new version is pushed, for 12 hours (off by default)
# Everything goes in  <your user folder>\Nagi  (ww-port before the rename); delete that folder to remove it. Nothing is installed system-wide.
# The disc image is only read. No game files leave the PC: only text (progress, errors, the run report) and a few small
# screenshots of the game window.
# To just play: double-click  Nagi.cmd  in that folder once a build has finished.
param([string]$Disc = '', [int]$Seconds = 180, [switch]$Watch, [switch]$Worker, [string]$Until = '', [string]$Work = '', [string]$Site = 'https://ube-recomp.pwr97pnmkn.workers.dev', [string]$Code = '', [string]$Title = '')
if ($Worker -and ($Seconds -eq 60 -or $Seconds -eq 120)) { $Seconds = 180 }   # older defaults, passed on by a watcher started then
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
if (-not $Work -and $Title) { $Work = Join-Path $env:USERPROFILE 'port-test' }
if (-not $Work) {
  $Work = Join-Path $env:USERPROFILE 'Nagi'; $old = Join-Path $env:USERPROFILE 'ww-port'
  if ((Test-Path $old) -and -not (Test-Path $Work)) {        # the folder's old name: renamed at a fresh start, used as it is until then
    if ($Worker -or "$PSCommandPath".StartsWith($old)) { $Work = $old }
    else {
      try { Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" | Where-Object { $_.CommandLine -like '*ww-port\pc-run.ps1*-Worker*' -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; Start-Sleep 1
        Rename-Item $old 'Nagi' } catch { $Work = $old }
    }
  }
}
if (-not $Code) { $Code = 'https://codeload.github.com/coye2/ube/zip/refs/heads/recomp' }
$Self = 'https://raw.githubusercontent.com/coye2/ube/recomp/recomp/tools/pc-run.ps1'
$NodeUrl = 'https://nodejs.org/dist/v22.24.0/node-v22.24.0-win-x64.zip'; $NodeSha = '4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366'
$ZigUrl = 'https://files.pythonhosted.org/packages/c8/6c/2013114fa780f0cf490cdc98bdd5bf7dce706a5dbd86e50ec4132cf7d4b1/ziglang-0.17.1-py3-none-win_amd64.whl'; $ZigSha = '69c3dfc3aff6a297ec4017aa904782c0e450eb988982d7f675d83edce27526fb'
$Libs = @(,@('https://github.com/encounter/dawn/releases/download/v20260807.225922/dawn-windows-amd64.tar.gz', '42a7a295c87b2e8a36312e2f84a5823aac63325e8e1d271bc7ced6f83bfb075f', 'webgpu_dawn.dll')) + @(,@('https://github.com/encounter/sdl3-build/releases/download/v3.4.20/SDL3-windows-amd64.tar.gz', '53fe83d1ed76a76873cd9e852ccfddb68aeef394650377de1de26741663031f9', 'SDL3.dll'))
$UpUrl = 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip'; $UpSha = 'abc02804e17982a3be33675e4d471e91ea374e65b70167abc09e31acb412802d'   # enlarges the game's textures (BSD-3-Clause)
$Tww = 'a89a38d00ce9cd841190f34999e392663b97683b'
New-Item -ItemType Directory -Force $Work | Out-Null

if (-not $Worker) {                                          # launcher: returns at once, the work goes on in its own window
  $ps1 = Join-Path $Work 'pc-run.ps1'
  if ($PSCommandPath) { if ($PSCommandPath -ne $ps1) { Copy-Item $PSCommandPath $ps1 -Force } } else { Invoke-WebRequest -UseBasicParsing $Self -OutFile $ps1 }
  $a = "-NoProfile -ExecutionPolicy Bypass -File `"$ps1`" -Worker -Seconds $Seconds"
  if ($Disc) { $a += " -Disc `"$Disc`"" }
  if ($Watch) { $a += ' -Watch' }
  if ($Title) { $a += " -Title `"$Title`"" }
  try { Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" | Where-Object { $_.CommandLine -like "*$ps1*-Worker*" -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }   # an earlier run of this script
    Get-Process game -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq (Join-Path $Work 'build\game.exe') } | Stop-Process -Force } catch { Write-Host "Could not stop the earlier run: $_" }
  Start-Process powershell.exe -ArgumentList $a -WindowStyle Minimized
  Write-Host "Started in a minimized window. Progress is sent to ube-reports and saved in $Work/progress.log"
  return
}

$Run = $(if ($Title) { 'test ' } else { 'pc ' }) + (Get-Date -Format 'MM-dd HH:mm:ss'); $Log = Join-Path $Work 'progress.log'
function Clean([string]$t) { foreach ($s in @($env:USERPROFILE, $env:USERNAME)) { if ($s -and $s.Length -gt 2) { $t = $t -replace [regex]::Escape($s), '~' -replace [regex]::Escape($s.Replace('\', '/')), '~' } }; $t }
function Send([string]$stage, [string]$text, [string]$image = '') {
  $text = Clean $text; Add-Content -Encoding UTF8 $Log "[$(Get-Date -Format 'HH:mm:ss')] ${stage}: $text"; Write-Host "${stage}: $text"
  if ($text.Length -gt 40000) { $text = $text.Substring(0, 15000) + "`n...`n" + $text.Substring($text.Length - 25000) }
  $b = [Text.Encoding]::UTF8.GetBytes((@{ run = $script:Run; kind = 'pc'; stage = $stage; text = $text; image = $image } | ConvertTo-Json -Compress))
  for ($k = 0; $k -lt 3; $k++) { try { Invoke-RestMethod -Method Post -Uri "$Site/__recomp/report" -ContentType 'application/json' -Body $b | Out-Null; return } catch { Start-Sleep 3 } }
}
function Tail([string]$f, [int]$n = 40) { if (Test-Path $f) { (Get-Content $f -Tail $n) -join "`n" } else { '(no output)' } }
# run a program with its output in a file; returns the exit code
function Exec([string]$exe, [string[]]$argv, [string]$out, [int]$timeout = 7200) {
  $q = ($argv | ForEach-Object { '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"' }) -join ' '
  $p = Start-Process -FilePath $exe -ArgumentList $q -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError "$out.err"
  $null = $p.Handle; try { $p.PriorityClass = 'BelowNormal' } catch {}
  if (-not $p.WaitForExit($timeout * 1000)) { $p.Kill(); return 'timeout' }
  $p.WaitForExit(); return $p.ExitCode
}
function Get-File([string]$url, [string]$to, [string]$sha = '') {
  if ($sha -and (Test-Path $to) -and (Get-FileHash $to -Algorithm SHA256).Hash -eq $sha) { return }
  (New-Object Net.WebClient).DownloadFile($url, $to)
  if ($sha -and (Get-FileHash $to -Algorithm SHA256).Hash -ne $sha) { Remove-Item $to; throw "download of $url is damaged (checksum differs)" }
}
$Tar = 'tar'; if ($env:SystemRoot -and (Test-Path "$env:SystemRoot\System32\tar.exe")) { $Tar = "$env:SystemRoot\System32\tar.exe" }
function Send-Shot([string]$bmp, [string]$text, [bool]$close = $false) {                             # 640 wide, JPEG small enough for one report row
  if (-not (Test-Path $bmp)) { return }
  Add-Type -AssemblyName System.Drawing
  $src = [Drawing.Image]::FromFile($bmp); $hh = [int](640 * $src.Height / $src.Width); $dst = New-Object Drawing.Bitmap 640, $hh; $g = [Drawing.Graphics]::FromImage($dst); $g.InterpolationMode = 'HighQualityBicubic'; if ($close) { $g.DrawImage($src, (New-Object Drawing.Rectangle 0, 0, 640, $hh), (New-Object Drawing.Rectangle ([int]($src.Width / 4)), ([int]($src.Height * 0.45)), ([int]($src.Width / 2)), ([int]($src.Height / 2))), [Drawing.GraphicsUnit]::Pixel) } else { $g.DrawImage($src, 0, 0, 640, $hh) }; $g.Dispose(); $src.Dispose()
  $enc = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
  foreach ($q in 85, 70, 55, 40, 25) {
    $p = New-Object Drawing.Imaging.EncoderParameters 1; $p.Param[0] = New-Object Drawing.Imaging.EncoderParameter ([Drawing.Imaging.Encoder]::Quality), ([long]$q)
    $m = New-Object IO.MemoryStream; $dst.Save($m, $enc, $p); if ($m.Length -lt 45000) { break }
  }
  $dst.Dispose(); Send 'shot' $text ([Convert]::ToBase64String($m.ToArray()))
}
function Unzip([string]$zip, [string]$to, [string[]]$only = @()) {      # into a fresh folder, without the archive's top folder
  if (Test-Path $to) { Remove-Item -Recurse -Force $to }
  New-Item -ItemType Directory -Force $to | Out-Null
  $r = Exec $Tar (@('-xf', $zip, '-C', $to, '--strip-components=1') + $only) (Join-Path $Work 'tar.log')
  if ($r -ne 0) { throw "unpacking $(Split-Path -Leaf $zip) failed: $(Tail (Join-Path $Work 'tar.log.err'))" }
}
function Game-Id([string]$f) {                                            # six characters of the disc header, whatever the container
  $s = [IO.File]::Open($f, 'Open', 'Read', 'ReadWrite')
  try { $b = New-Object byte[] 6; $null = $s.Read($b, 0, 4); $m = [Text.Encoding]::ASCII.GetString($b, 0, 4)
    $at = 0; if ($m.StartsWith('RVZ')) { $at = 0x58 } elseif ($m -eq 'CISO') { $at = 0x8000 }
    $null = $s.Seek($at, 'Begin'); $null = $s.Read($b, 0, 6); return [Text.Encoding]::ASCII.GetString($b) } finally { $s.Close() }
}
$Games = @{ GZLE01 = 'USA'; GZLP01 = 'Europe'; GZLJ01 = 'Japan'; D44J01 = 'Japan, demo' }      # versions the function lists cover
function Disc-Title([string]$f) {                                         # the name in the disc header
  $s = [IO.File]::Open($f, 'Open', 'Read', 'ReadWrite')
  try { $b = New-Object byte[] 64; $null = $s.Read($b, 0, 4); $m = [Text.Encoding]::ASCII.GetString($b, 0, 4); $at = 0; if ($m.StartsWith('RVZ')) { $at = 0x58 } elseif ($m -eq 'CISO') { $at = 0x8000 }
    $null = $s.Seek($at + 0x1c, 'Begin'); $null = $s.Read($b, 0, 4); if (-not ($b[0] -eq 0xc2 -and $b[1] -eq 0x33 -and $b[2] -eq 0x9f -and $b[3] -eq 0x3d)) { return '' }   # not a GameCube disc
    $n = $s.Read($b, 0, 64); return ([Text.Encoding]::ASCII.GetString($b, 0, $n) -split "`0")[0] } finally { $s.Close() }
}
function Find-Title {                                                      # returns path, game ID, title
  $seen = @(); $files = if ($Disc) { @(Get-Item -LiteralPath $Disc) } else { foreach ($d in 'Downloads', 'Desktop', 'Documents', 'dev', 'Games' | ForEach-Object { Join-Path $env:USERPROFILE $_ }) { if (Test-Path $d) { Get-ChildItem $d -Recurse -Depth 4 -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -in '.rvz', '.iso', '.gcm', '.ciso' } } } }
  foreach ($f in $files) { try { $t = Disc-Title $f.FullName; if ($t -and ($Disc -or $t -like "*$Title*" -or $f.Name -like "*$Title*")) { return @($f.FullName, (Game-Id $f.FullName), $t) }; $seen += "$($f.Extension) '$t'" } catch { $seen += "$($f.Extension) that could not be read: $($_.Exception.Message)" } }
  throw "no GameCube disc image with '$Title' in its title or file name. Others found: $(if ($seen) { $seen -join '; ' } else { 'none' })."
}
function Find-Disc {                                                       # returns path, game ID
  if ($Disc) { if (-not (Test-Path -LiteralPath $Disc)) { throw 'the file given with -Disc does not exist' }; $f = (Resolve-Path -LiteralPath $Disc).Path; $id = Game-Id $f; if (-not $Games.ContainsKey($id)) { throw "the file given with -Disc has game ID '$id', which is not a supported version of Wind Waker" }; return @($f, $id) }
  $seen = @()
  foreach ($d in @('Downloads', 'Desktop', 'Documents', 'dev', 'Games' | ForEach-Object { Join-Path $env:USERPROFILE $_ }) + @('C:\games')) {
    if (-not (Test-Path $d)) { continue }
    foreach ($f in Get-ChildItem $d -Recurse -Depth 4 -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -in '.rvz', '.iso', '.gcm', '.ciso' }) {
      try { $id = Game-Id $f.FullName; if ($Games.ContainsKey($id)) { return @($f.FullName, $id) }; $seen += "$($f.Extension) with game ID '$($id -replace '[^ -~]', '?')', $($f.Length) bytes" } catch { $seen += "$($f.Extension) that could not be read: $($_.Exception.Message)" } }
  }
  throw "no Wind Waker disc image found in Downloads, Desktop, Documents, dev, Games or C:\games. Other disc images there: $(if ($seen) { $seen -join '; ' } else { 'none' }). Start again with -Disc and its location."
}
function One-Run {
  $t = Get-Date; $dl = Join-Path $Work 'downloads'; $tools = Join-Path $Work 'tools'; New-Item -ItemType Directory -Force $dl, $tools | Out-Null
  if ($Title) { foreach ($o in 'Nagi', 'ww-port') { $p = Join-Path $env:USERPROFILE "$o\tools"; if ((Test-Path "$p/node/node.exe") -and (Test-Path "$p/zig/zig.exe")) { $tools = $p; break } } }   # already there
  $node = Join-Path $tools 'node/node.exe'; $zig = Join-Path $tools 'zig/zig.exe'
  if (-not (Test-Path $node)) { Send 'tools' 'getting Node'; Get-File $NodeUrl "$dl/node.zip" $NodeSha; Unzip "$dl/node.zip" "$tools/node" }
  if (-not (Test-Path $zig)) { Send 'tools' 'getting the C compiler (zig)'; Get-File $ZigUrl "$dl/zig.zip" $ZigSha; Unzip "$dl/zig.zip" "$tools/zig" @('ziglang/*') }
  if ($Title) { $img, $id, $name = Find-Title; $cfg = ''; Send 'disc' ("found '$name' ($id), a $([IO.Path]::GetExtension($img)), {0:N0} MB" -f ((Get-Item -LiteralPath $img).Length / 1MB)) } else {
  $img, $id = Find-Disc; Send 'disc' ("found a $([IO.Path]::GetExtension($img)) of Wind Waker ($($Games[$id]), $id), {0:N0} MB" -f ((Get-Item -LiteralPath $img).Length / 1MB))
  $cfg = Join-Path $tools "tww-$id/config/$id"
  if (-not (Test-Path "$cfg/symbols.txt")) { Send 'tools' "getting the function list for $id (zeldaret/tww)"; Get-File "https://codeload.github.com/zeldaret/tww/zip/$Tww" "$dl/tww.zip"; Unzip "$dl/tww.zip" "$tools/tww-$id" @("tww-$Tww/config/$id/*") }
  }
  Get-File $Code "$dl/code.zip"; Unzip "$dl/code.zip" "$Work/code" @('ube-recomp/recomp/*')
  $rc = Join-Path $Work 'code/recomp'; $gen = Join-Path $Work 'gen'; $bld = Join-Path $Work 'build'; $env:ZIG_GLOBAL_CACHE_DIR = Join-Path $Work 'zig-cache'; $env:ZIG_LOCAL_CACHE_DIR = $env:ZIG_GLOBAL_CACHE_DIR
  $o = Join-Path $Work 'gen.log'; $r = Exec $node (@("$rc/tools/native-gen.mjs", $img, $gen) + $(if ($cfg) { @('--config', $cfg) } else { @() })) $o
  if ($r -ne 0) { throw "generating C failed (exit $r):`n$(Tail $o)`n$(Tail "$o.err")" }
  if (-not $Title) { $o2 = Join-Path $Work 'icons.log'; $r2 = Exec $node @("$rc/tools/icons.mjs", $img, "$Work/icons") $o2; Send 'icons' "exit $r2`n$(Tail $o2 60)`n$(Tail "$o2.err" 10)" }
  Send 'generate' ("{0:N0} s`n$(Tail $o)" -f ((Get-Date) - $t).TotalSeconds)
  if ($Title -and (Test-Path "$rc/tools/probe.txt")) {       # questions about the game's code, answered here; "only" = answer them and wait, without playing
    $o = Join-Path $Work 'probe.log'; $r = Exec $node @("$rc/tools/probe.mjs", $img, "$rc/tools/probe.txt") $o 600; $all = "exit $r`n" + $(if (Test-Path $o) { [IO.File]::ReadAllText($o) }) + "`n$(Tail "$o.err" 10)"
    for ($i = 0; $i -lt $all.Length -and $i -lt 500000; $i += 38000) { Send 'probe' $all.Substring($i, [Math]::Min(38000, $all.Length - $i)) }
    if ((Get-Content "$rc/tools/probe.txt" -TotalCount 1) -eq 'only') { return }
  }
  # picture and input: view.dll from the repo, the graphics and window libraries from their releases
  New-Item -ItemType Directory -Force $bld | Out-Null; Copy-Item "$rc/native/prebuilt/windows-x64/*.dll" $bld -Force
  foreach ($l in $Libs) { if (-not (Test-Path "$bld/$($l[2])")) {
    $f = "$dl/$($l[2]).tar.gz"; Send 'tools' "getting $($l[2])"; Get-File $l[0] $f $l[1]
    $r = Exec $Tar @('-xf', $f, '-C', $bld, '--strip-components=2', './bin/*') (Join-Path $Work 'tar.log'); if ($r -ne 0) { throw "unpacking $($l[2]) failed: $(Tail (Join-Path $Work 'tar.log.err'))" } } }
  $jobs = [Math]::Max(1, [int]([Environment]::ProcessorCount * 3 / 4)); $cc = ConvertTo-Json -Compress @($zig, 'cc', '-target', 'x86_64-windows-gnu')
  $t2 = Get-Date; $o = Join-Path $Work 'build.log'; $r = Exec $node @("$rc/tools/native-build.mjs", $gen, $bld, '--jobs', "$jobs", '--cc', $cc) $o
  if ($r -ne 0) { throw "building failed (exit $r):`n$(Tail $o 5)`n$(Tail "$o.err" 80)" }
  Send 'build' ("{0:N0} s`n$(Tail $o 2)" -f ((Get-Date) - $t2).TotalSeconds)
  if (Test-Path "$Work/play.cmd") { Remove-Item "$Work/play.cmd" }
  New-Item -ItemType Directory -Force "$Work/textures", "$Work/saves" | Out-Null; if ($Title) { Copy-Item "$rc/native/boot/coyelabs.png" "$Work/boot.png" -Force }
  if (-not $Title) { try {                                   # the built-in HD textures: made once from your disc, on your graphics card
    if (-not (Test-Path "$Work/textures-made/done.txt")) { Send 'textures' 'making HD textures from your disc (once, a few minutes)' }
    $up = "$tools/upscale/realesrgan-ncnn-vulkan.exe"; if (-not (Test-Path $up)) { Get-File $UpUrl "$dl/upscale.zip" $UpSha; New-Item -ItemType Directory -Force "$tools/upscale" | Out-Null; Expand-Archive -Force "$dl/upscale.zip" "$tools/upscale" }
    $o3 = Join-Path $Work 'textures.log'; $r3 = Exec $node @("$rc/tools/hd-pack.mjs", $img, "$Work/textures-made", $up) $o3 2400; Send 'textures' "exit $r3`n$(Tail $o3 20)`n$(Tail "$o3.err" 20)"
  } catch { Send 'error' "HD textures: $_" } }
  if ($Title) { Set-Content -Encoding Default "$Work/Magma.cmd" "@echo off`r`ncd /d `"$Work\build`"`r`ngame.exe `"$img`" --window --menu --settings `"$Work\magma.ini`" --seen `"$Work\textures-seen.bin`" --people `"$Work\icons\people.txt`" --folder `"$Work`" --card `"$Work\saves\card-a.raw`"`r`nif errorlevel 1 pause" }
  if ($Title) { New-Item -ItemType Directory -Force "$Work/icons" | Out-Null; Copy-Item "$rc/native/icons/*.png" "$Work/icons" -Force; $o5 = Join-Path $Work 'people.log'; $r5 = Exec $node @("$rc/tools/ttl-people.mjs", $img, "$Work/icons/people.txt") $o5 300; Send 'people' "exit $r5`n$(Tail $o5 5)`n$(Tail "$o5.err" 5)" }
  if ($Title) { try {                                       # a shortcut with Magma's icon, on the desktop and in the folder
    $sh = New-Object -ComObject WScript.Shell; $places = @($Work); $own = Join-Path $env:USERPROFILE 'Magma\build\game.exe'; if (-not (Test-Path $own)) { $places += [Environment]::GetFolderPath('Desktop') }    # the published Magma, once set up, keeps the desktop icon
    foreach ($at in $places) { $l = $sh.CreateShortcut((Join-Path $at 'Magma.lnk')); $l.TargetPath = (Join-Path $bld 'game.exe'); $l.WorkingDirectory = $bld; $l.IconLocation = (Join-Path $bld 'game.exe') + ',0'; $l.Description = 'Magma'
      $l.Arguments = "`"$img`" --window --menu --settings `"$Work\magma.ini`" --seen `"$Work\textures-seen.bin`" --people `"$Work\icons\people.txt`" --folder `"$Work`" --card `"$Work\saves\card-a.raw`""; $l.Save() } } catch { Send 'error' "shortcut: $_" } }
  if ($Title) { try {                                       # streaming: does this graphics card pack the picture, does Windows unpack it (a second or two, no window)
    if (-not ('MagmaOnline' -as [type])) { Add-Type -TypeDefinition 'using System; using System.Text; using System.Runtime.InteropServices; public static class MagmaOnline { [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr LoadLibrary(string f); [DllImport("online.dll", CallingConvention = CallingConvention.Cdecl, CharSet = CharSet.Ansi)] public static extern int online_check(StringBuilder t, int n); }' }
    $copy = Join-Path $env:TEMP "magma-check-$PID"; New-Item -ItemType Directory -Force $copy | Out-Null; Copy-Item "$bld/online.dll" $copy -Force; if ([MagmaOnline]::LoadLibrary("$copy\online.dll") -eq [IntPtr]::Zero) { throw "online.dll does not load ($([Runtime.InteropServices.Marshal]::GetLastWin32Error()))" }
    $sb = New-Object Text.StringBuilder 2000; $ok = [MagmaOnline]::online_check($sb, 2000); Send 'stream-check' "result $ok`n$sb" } catch { Send 'error' "stream check: $_" } }
  if ($Title -and (Test-Path "$rc/tools/stable.txt")) { $script:Watch = $false; Send 'stable' "ready to play: $((Get-Content "$rc/tools/stable.txt" -TotalCount 1).Trim()); testing is off"; return }   # build and shortcut only, nothing is started, and the watching ends
  if (-not $Title) { Set-Content -Encoding Default "$Work/Nagi.cmd" "@echo off`r`ncd /d `"$Work\build`"`r`ngame.exe `"$img`" --window --menu --settings `"$Work\nagi.ini`" --folder `"$Work`" --card `"$Work\saves\card-a.raw`"`r`nif errorlevel 1 pause" }
  if ($Title) { $shots = 5, 10, 15, 20, 30, 40, 50, 60, 75, 90, 105, 120, 140, 160 } else { $shots = 20, 45, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 170 }; $shots = $shots | Where-Object { $_ -lt $Seconds }; $sa = @(); foreach ($s in $shots) { $f = Join-Path $Work "shot$s.bmp"; if (Test-Path $f) { Remove-Item $f }; $sa += '--shot', "$s", $f }
  $tm = "$Work/textures-made"; $flag = "$tm/running.txt"; $off = "$tm/off.txt"             # the PC went off or froze during a run with HD textures: no more of them until this is understood
  if ($Title -and (Test-Path $flag)) { Remove-Item $flag; if (Test-Path "$tm/done.txt") { Move-Item "$tm/done.txt" $off -Force }; $ev = try { (Get-WinEvent -FilterHashtable @{ LogName = 'System'; Level = 1, 2; StartTime = (Get-Date).AddHours(-3) } -MaxEvents 12 -ErrorAction Stop | ForEach-Object { "$($_.TimeCreated) $($_.ProviderName) $($_.Id)" }) -join "`n" } catch { 'none' }; Send 'stopped' "the last run with HD textures never finished; they are off now`nboot: $((Get-CimInstance Win32_OperatingSystem).LastBootUpTime)`n$ev" }
  $quick = $Title -and (Test-Path "$rc/tools/heroes.txt"); if ($quick) { $Seconds = 135 }        # trying out heroes: shorter, stops when the picture freezes, without the other checks
  $hd = $Title -and -not (Test-Path $off) -and -not $quick
  if ($hd) { try {                                       # HD textures: all of the disc's, plus what the game has shown besides those
    $up = "$tools/upscale/realesrgan-ncnn-vulkan.exe"; if (-not (Test-Path $up)) { Get-File $UpUrl "$dl/upscale.zip" $UpSha; New-Item -ItemType Directory -Force "$tools/upscale" | Out-Null; Expand-Archive -Force "$dl/upscale.zip" "$tools/upscale" }
    $o3 = Join-Path $Work 'textures.log'; $r3 = Exec $node @("$rc/tools/hd-pack.mjs", $img, "$Work/textures-made", $up, '--seen', "$Work/textures-seen.bin") $o3 2400; Send 'textures' "exit $r3`n$(Tail $o3 20)`n$(Tail "$o3.err" 20)"
  } catch { Send 'error' "HD textures: $_" } }
  if ($Title -and (Test-Path "$Work/saves/test-card.raw")) { Remove-Item "$Work/saves/test-card.raw" }       # the test starts a new game every time; your own card is card-a.raw
  if ($hd -and (Test-Path "$tm/done.txt")) { Set-Content $flag "$(Get-Date)"; Send 'start' 'playing with HD textures' }
  $o = Join-Path $Work 'run.log'; $r = Exec "$bld/game.exe" (@($img, '--window', '--folder', $Work) + $(if ($Title) { Set-Content -Encoding ASCII "$Work/port.ini" "shape=0`nname=Player One`nname2=Player Two"; @('--settings', "$Work/port.ini") } else { @() }) + @('--skip', '10', '--card', "$Work/saves/test-card.raw", '--autoplay', '24', '--seconds', "$Seconds") + $sa + $(if ($Title) { @('--seen', "$Work/textures-seen.bin", '--people', "$Work/icons/people.txt", '--two', '90') + $(if (Test-Path "$rc/tools/heroes.txt") { @('--heroes', (Get-Content "$rc/tools/heroes.txt" -TotalCount 1).Trim(), '--stall', '14') } else { @() }) } else { @() })) $o ($Seconds + 60)
  if ($Title -and (Test-Path $flag)) { Remove-Item $flag }
  Send 'run' "exit $r`n--- report ---`n$(Tail "$o.err" 200)`n--- names ---`n$((Select-String -Path "$o.err" -Pattern '^names at|discord|^heroes' -ErrorAction SilentlyContinue | ForEach-Object { $_.Line }) -join "`n")`n--- game text ---`n$(Tail $o 80)"
  foreach ($s in $shots) { try { Send-Shot (Join-Path $Work "shot$s.bmp") "$s s"; if ($Title -and $s -in 60, 90, 140) { Send-Shot (Join-Path $Work "shot$s.bmp") "$s s close" $true } } catch { Send 'error' "screenshot at $s s: $_" } }
  # playing online, on this PC alone: the game hosts, Edge joins it without a window and reports what it receives
  if ($Title -and -not $quick) { try {
    $sum = (Get-FileHash "$bld/online.dll").Hash + (Get-FileHash "$bld/view.dll").Hash; $seen = "$Work/online-checked.txt"; $edge = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Google\Chrome\Application\chrome.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
    if ($edge -and -not ((Test-Path $seen) -and (Get-Content $seen -Raw).Trim() -eq $sum)) {
      if (Test-Path "$Work/saves/test-card.raw") { Remove-Item "$Work/saves/test-card.raw" }
      $env:MAGMA_HOST = '1'; $o = Join-Path $Work 'online.log'; $q = (@($img, '--window', '--folder', $Work, '--settings', "$Work/port.ini", '--card', "$Work/saves/test-card.raw", '--autoplay', '24', '--seconds', '135') | ForEach-Object { '"' + $_ + '"' }) -join ' '
      $g = Start-Process -FilePath "$bld/game.exe" -ArgumentList $q -NoNewWindow -PassThru -RedirectStandardOutput $o -RedirectStandardError "$o.err"; $env:MAGMA_HOST = $null; $null = $g.Handle; $code = ''
      for ($i = 0; $i -lt 40 -and -not $code; $i++) { Start-Sleep 1; $m = Select-String -Path "$o.err" -Pattern 'online: state 2 code ([A-Z0-9]{6})' -ErrorAction SilentlyContinue | Select-Object -First 1; if ($m) { $code = $m.Matches[0].Groups[1].Value } }
      if ($code) { $e = Start-Process -FilePath $edge -PassThru -ArgumentList @('--headless=new', '--mute-audio', '--no-first-run', '--autoplay-policy=no-user-gesture-required', "`"--user-data-dir=$Work\online-browser`"", "`"$Site/magma/?c=$code&auto=1&run=$([uri]::EscapeDataString($Run))`"") }
      if (-not $g.WaitForExit(170000)) { $g.Kill() }; if ($code) { try { Stop-Process -Id $e.Id -Force -ErrorAction SilentlyContinue } catch {} }
      Send 'online-host' "code found: $([bool]$code), exit $($g.ExitCode)`n$((Select-String -Path "$o.err" -Pattern 'online:' -ErrorAction SilentlyContinue | ForEach-Object { $_.Line }) -join "`n")`n$(Tail "$o.err" 6)"; Set-Content $seen $sum
    } } catch { $env:MAGMA_HOST = $null; Send 'error' "online check: $_" } }
}
$mutex = New-Object Threading.Mutex($false, $(if ($Title) { 'port-test-run' } else { 'ww-port-pc-run' }))
$have = $false; try { $have = $mutex.WaitOne(20000) } catch [Threading.AbandonedMutexException] { $have = $true }
if (-not $have) { Write-Host 'Already running.'; return }
try {
  Send 'start' "Windows $([Environment]::OSVersion.Version), $([Environment]::ProcessorCount) threads, PowerShell $($PSVersionTable.PSVersion), $Seconds s run, watch $Watch"
  $end = (Get-Date).AddHours(12); if ($Until) { $end = [DateTime]::FromFileTimeUtc([long]$Until).ToLocalTime() }
  while ($true) {
    $build = ''; try { $build = [string](Invoke-RestMethod "$Site/__recomp/build") } catch {}
    while (Get-Process game -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq (Join-Path $Work 'build\game.exe') }) { Start-Sleep 15 }   # someone is playing: wait until the game is closed
    try { One-Run } catch { Send 'error' "$_`n$($_.InvocationInfo.PositionMessage)" }
    if (-not $Watch) { break }
    $new = $build; while ($new -eq $build -and (Get-Date) -lt $end) { Start-Sleep 6; try { $new = [string](Invoke-RestMethod "$Site/__recomp/build") } catch {} }
    if ($new -eq $build) { break }
    Send 'watch' "new version $new, running again"
    try {                                                    # go on with the new version of this script too
      $z = Join-Path $Work 'downloads/code.zip'; Get-File $Code $z; Unzip $z (Join-Path $Work 'code') @('ube-recomp/recomp/*'); $n = Join-Path $Work 'code/recomp/tools/pc-run.ps1'; $me = Join-Path $Work 'pc-run.ps1'
      if ((Get-FileHash $n).Hash -ne (Get-FileHash $me).Hash) {
        Copy-Item $n $me -Force; $a = "-NoProfile -ExecutionPolicy Bypass -File `"$me`" -Worker -Watch -Seconds $Seconds -Until $($end.ToFileTimeUtc())"; if ($Disc) { $a += " -Disc `"$Disc`"" }; if ($Title) { $a += " -Title `"$Title`"" }
        Start-Process powershell.exe -ArgumentList $a -WindowStyle Minimized; return
      }
    } catch { Send 'error' "updating the script: $_" }
  }
  Send 'end' 'finished'
} finally { $mutex.ReleaseMutex() }
