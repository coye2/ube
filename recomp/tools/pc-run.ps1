# PC port, hands-free: gets the tools, builds Wind Waker from your own disc image, runs it for 30 seconds, and sends the
# text report to your Cloudflare database (ube-reports, kind recomp-pc), the same place the phone page reports to.
# Start it (Takumi or any PowerShell):
#   irm https://raw.githubusercontent.com/coye2/ube/recomp/recomp/tools/pc-run.ps1 | iex
# With options:  & ([scriptblock]::Create((irm <that address>))) -Disc 'D:\game.rvz' -Seconds 30 -Watch
#   -Disc     the disc image (.rvz/.iso/.ciso); otherwise common folders are searched for Wind Waker (USA, Europe, Japan)
#   -Watch    after the run, rebuild and rerun whenever a new version is pushed, for 4 hours (off by default)
# Everything goes in  <your user folder>\ww-port ; delete that folder to remove it. Nothing is installed system-wide.
# The disc image is only read. No game files leave the PC, only text: progress, errors and the run report.
param([string]$Disc = '', [int]$Seconds = 30, [switch]$Watch, [switch]$Worker, [string]$Work = '', [string]$Site = 'https://ube-recomp.pwr97pnmkn.workers.dev', [string]$Code = '')
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
if (-not $Work) { $Work = Join-Path $env:USERPROFILE 'ww-port' }
if (-not $Code) { $Code = 'https://codeload.github.com/coye2/ube/zip/refs/heads/recomp' }
$Self = 'https://raw.githubusercontent.com/coye2/ube/recomp/recomp/tools/pc-run.ps1'
$NodeUrl = 'https://nodejs.org/dist/v22.24.0/node-v22.24.0-win-x64.zip'; $NodeSha = '4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366'
$ZigUrl = 'https://files.pythonhosted.org/packages/c8/6c/2013114fa780f0cf490cdc98bdd5bf7dce706a5dbd86e50ec4132cf7d4b1/ziglang-0.17.1-py3-none-win_amd64.whl'; $ZigSha = '69c3dfc3aff6a297ec4017aa904782c0e450eb988982d7f675d83edce27526fb'
$Tww = 'a89a38d00ce9cd841190f34999e392663b97683b'
New-Item -ItemType Directory -Force $Work | Out-Null

if (-not $Worker) {                                          # launcher: returns at once, the work goes on in its own window
  $ps1 = Join-Path $Work 'pc-run.ps1'
  if ($PSCommandPath) { if ($PSCommandPath -ne $ps1) { Copy-Item $PSCommandPath $ps1 -Force } } else { Invoke-WebRequest -UseBasicParsing $Self -OutFile $ps1 }
  $a = "-NoProfile -ExecutionPolicy Bypass -File `"$ps1`" -Worker -Seconds $Seconds"
  if ($Disc) { $a += " -Disc `"$Disc`"" }
  if ($Watch) { $a += ' -Watch' }
  Start-Process powershell.exe -ArgumentList $a -WindowStyle Minimized
  Write-Host "Started in a minimized window. Progress is sent to ube-reports and saved in $Work/progress.log"
  return
}

$Run = 'pc ' + (Get-Date -Format 'MM-dd HH:mm:ss'); $Log = Join-Path $Work 'progress.log'
function Clean([string]$t) { foreach ($s in @($env:USERPROFILE, $env:USERNAME)) { if ($s -and $s.Length -gt 2) { $t = $t -replace [regex]::Escape($s), '~' -replace [regex]::Escape($s.Replace('\', '/')), '~' } }; $t }
function Send([string]$stage, [string]$text) {
  $text = Clean $text; Add-Content -Encoding UTF8 $Log "[$(Get-Date -Format 'HH:mm:ss')] ${stage}: $text"; Write-Host "${stage}: $text"
  if ($text.Length -gt 40000) { $text = $text.Substring(0, 15000) + "`n...`n" + $text.Substring($text.Length - 25000) }
  $b = [Text.Encoding]::UTF8.GetBytes((@{ run = $script:Run; kind = 'pc'; stage = $stage; text = $text } | ConvertTo-Json -Compress))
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
  $node = Join-Path $tools 'node/node.exe'; $zig = Join-Path $tools 'zig/zig.exe'
  if (-not (Test-Path $node)) { Send 'tools' 'getting Node'; Get-File $NodeUrl "$dl/node.zip" $NodeSha; Unzip "$dl/node.zip" "$tools/node" }
  if (-not (Test-Path $zig)) { Send 'tools' 'getting the C compiler (zig)'; Get-File $ZigUrl "$dl/zig.zip" $ZigSha; Unzip "$dl/zig.zip" "$tools/zig" @('ziglang/*') }
  $img, $id = Find-Disc; Send 'disc' ("found a $([IO.Path]::GetExtension($img)) of Wind Waker ($($Games[$id]), $id), {0:N0} MB" -f ((Get-Item -LiteralPath $img).Length / 1MB))
  $cfg = Join-Path $tools "tww-$id/config/$id"
  if (-not (Test-Path "$cfg/symbols.txt")) { Send 'tools' "getting the function list for $id (zeldaret/tww)"; Get-File "https://codeload.github.com/zeldaret/tww/zip/$Tww" "$dl/tww.zip"; Unzip "$dl/tww.zip" "$tools/tww-$id" @("tww-$Tww/config/$id/*") }
  Get-File $Code "$dl/code.zip"; Unzip "$dl/code.zip" "$Work/code" @('ube-recomp/recomp/*')
  $rc = Join-Path $Work 'code/recomp'; $gen = Join-Path $Work 'gen'; $bld = Join-Path $Work 'build'; $env:ZIG_GLOBAL_CACHE_DIR = Join-Path $Work 'zig-cache'; $env:ZIG_LOCAL_CACHE_DIR = $env:ZIG_GLOBAL_CACHE_DIR
  $o = Join-Path $Work 'gen.log'; $r = Exec $node @("$rc/tools/native-gen.mjs", $img, $gen, '--config', $cfg) $o
  if ($r -ne 0) { throw "generating C failed (exit $r):`n$(Tail $o)`n$(Tail "$o.err")" }
  Send 'generate' ("{0:N0} s`n$(Tail $o)" -f ((Get-Date) - $t).TotalSeconds)
  $jobs = [Math]::Max(1, [int]([Environment]::ProcessorCount * 3 / 4)); $cc = ConvertTo-Json -Compress @($zig, 'cc', '-target', 'x86_64-windows-gnu')
  $t2 = Get-Date; $o = Join-Path $Work 'build.log'; $r = Exec $node @("$rc/tools/native-build.mjs", $gen, $bld, '--jobs', "$jobs", '--cc', $cc) $o
  if ($r -ne 0) { throw "building failed (exit $r):`n$(Tail $o 5)`n$(Tail "$o.err" 80)" }
  Send 'build' ("{0:N0} s`n$(Tail $o 2)" -f ((Get-Date) - $t2).TotalSeconds)
  $o = Join-Path $Work 'run.log'; $r = Exec "$bld/game.exe" @($img, '--seconds', "$Seconds") $o ($Seconds + 60)
  Send 'run' "exit $r`n--- report ---`n$(Tail "$o.err" 200)`n--- game text ---`n$(Tail $o 80)"
}
$mutex = New-Object Threading.Mutex($false, 'ww-port-pc-run')
if (-not $mutex.WaitOne(0)) { Write-Host 'Already running.'; return }
try {
  Send 'start' "Windows $([Environment]::OSVersion.Version), $([Environment]::ProcessorCount) threads, PowerShell $($PSVersionTable.PSVersion), $Seconds s run, watch $Watch"
  $until = (Get-Date).AddHours(4)
  while ($true) {
    $build = ''; try { $build = [string](Invoke-RestMethod "$Site/__recomp/build") } catch {}
    try { One-Run } catch { Send 'error' "$_`n$($_.InvocationInfo.PositionMessage)" }
    if (-not $Watch) { break }
    $new = $build; while ($new -eq $build -and (Get-Date) -lt $until) { Start-Sleep 30; try { $new = [string](Invoke-RestMethod "$Site/__recomp/build") } catch {} }
    if ($new -eq $build) { break }
    Send 'watch' "new version $new, running again"
  }
  Send 'end' 'finished'
} finally { $mutex.ReleaseMutex() }
