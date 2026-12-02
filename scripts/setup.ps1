<#
红队工具一键补装（Windows）—— purge-ultra 包配套

    pwsh -File setup.ps1            # 交互：缺什么装什么，装完体检
    pwsh -File setup.ps1 -Yes       # 全自动，不提问
    pwsh -File setup.ps1 -Check     # 只体检，不下载
    pwsh -File setup.ps1 -Force     # 已装的也重下
    pwsh -File setup.ps1 -Token xxx # 带 GitHub token（匿名 API 有 60 次/时限流）

设计原则（和包里 scripts/redteam-setup.sh 一致）：
  1. 幂等：已装的跳过，可反复跑
  2. 零依赖：只用 PowerShell 自带（Invoke-RestMethod / Expand-Archive）
  3. 不猜 URL：一律走 GitHub releases/latest API 拿真实资产名
  4. 不静默失败：每个工具都打印结论，最后给体检表

装在：$DSH_HOME\redteam\toolkit\<工具>\<工具>.exe
技能正文引用的就是这些路径；面板的技能可用性也会据此变绿。
#>
[CmdletBinding()]
param(
  [switch]$Yes,
  [switch]$Check,
  [switch]$Force,
  [string]$Token = $env:GH_TOKEN,
  [string]$DshHome = $env:DSH_HOME,
  [switch]$AddToPath
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if (-not $DshHome) { $DshHome = Join-Path $env:USERPROFILE '.dsh' }
$Toolkit = Join-Path $DshHome 'redteam\toolkit'
$EnvFile = Join-Path $DshHome '.env'
$LogDir = Join-Path $DshHome 'redteam'
$BinDir = Join-Path $Toolkit 'bin'
New-Item -ItemType Directory -Force -Path $Toolkit, $BinDir, $LogDir | Out-Null

function Say($msg, $kind = 'info') {
  $color = switch ($kind) { 'ok' { 'Green' } 'warn' { 'Yellow' } 'err' { 'Red' } 'dim' { 'DarkGray' } default { 'White' } }
  Write-Host $msg -ForegroundColor $color
}
function Ok($m) { Say "  [ok]   $m" 'ok' }
function Warn($m) { Say "  [warn] $m" 'warn' }
function Bad($m) { Say "  [fail] $m" 'err' }
function Dim($m) { Say "         $m" 'dim' }

# ── 工具表：name / repo / 资产匹配 / 包里要找的可执行名 ─────────────────────────
# GitHub 匿名 API 有 60 次/时限流；限流或断网时用这份内置资产兜底（可能过期，会打警告）
$PINNED = @{
  fscan  = @{ tag = 'v2.2.2'; name = 'fscan_2.2.2_windows_x64.exe'; url = 'https://github.com/shadow1ng/fscan/releases/download/v2.2.2/fscan_2.2.2_windows_x64.exe' }
  nuclei = @{ tag = 'v3.11.1'; name = 'nuclei_3.11.1_windows_amd64.zip'; url = 'https://github.com/projectdiscovery/nuclei/releases/download/v3.11.1/nuclei_3.11.1_windows_amd64.zip' }
  frpc   = @{ tag = 'v0.72.0'; name = 'frp_0.72.0_windows_amd64.zip'; url = 'https://github.com/fatedier/frp/releases/download/v0.72.0/frp_0.72.0_windows_amd64.zip' }
}

$Tools = @(
  [pscustomobject]@{ Name = 'fscan';  Repo = 'shadow1ng/fscan';        Pattern = 'windows_x64\.exe$';          Exe = 'fscan.exe';  Note = '内网综合扫描' }
  [pscustomobject]@{ Name = 'nuclei'; Repo = 'projectdiscovery/nuclei';Pattern = 'windows_amd64\.zip$';        Exe = 'nuclei.exe'; Note = 'POC/模板扫描' }
  [pscustomobject]@{ Name = 'frpc';   Repo = 'fatedier/frp';           Pattern = 'windows_amd64\.zip$';        Exe = 'frpc.exe';   Note = '内网穿透客户端' }
  [pscustomobject]@{ Name = 'chisel'; Repo = 'jpillora/chisel';        Pattern = 'windows_amd64\.(zip|gz)$';   Exe = 'chisel.exe'; Note = '隧道（HTTP/WS）' }
  [pscustomobject]@{ Name = 'ffuf';   Repo = 'ffuf/ffuf';              Pattern = 'windows_amd64\.zip$';        Exe = 'ffuf.exe';   Note = '目录/参数爆破' }
)

# 这些不走自动下载，给出手动指引（依赖系统驱动 / Python / 无标准资产）
$Manual = @(
  [pscustomobject]@{ Name = 'nmap';      Hint = 'winget install Insecure.Nmap   或 https://nmap.org/download.html' }
  [pscustomobject]@{ Name = 'masscan';   Hint = 'winget install Insecure.Masscan（需要 Npcap 驱动）' }
  [pscustomobject]@{ Name = 'sqlmap';    Hint = 'pip install sqlmap   或 git clone https://github.com/sqlmapproject/sqlmap' }
  [pscustomobject]@{ Name = 'dirsearch'; Hint = 'pip install dirsearch' }
  [pscustomobject]@{ Name = 'gogo';      Hint = 'https://github.com/chainreactors/gogo/releases（无标准资产名，手动取 windows_amd64）' }
)

function Find-ToolkitExe($exeName) {
  $bin = Join-Path $Toolkit 'bin'
  $direct = Join-Path $bin $exeName
  if (Test-Path $direct) { return $direct }
  $hit = Get-ChildItem -Path $Toolkit -Recurse -Depth 2 -Filter $exeName -File -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($hit) { return $hit.FullName }
  return $null
}

function Test-ToolReady($name) {
  $hit = Find-ToolkitExe ($name + '.exe')
  if ($hit) { return $hit }
  $cmd = Get-Command $name -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}


function Get-ToolPath($tool) {
  $hit = Find-ToolkitExe $tool.Exe
  if ($hit) { return $hit }
  return (Join-Path (Join-Path $Toolkit 'bin') $tool.Exe)
}
function Test-Installed($tool) {
  $p = Get-ToolPath $tool
  if (Test-Path $p) { return $true }
  $cmd = Get-Command ($tool.Name) -ErrorAction SilentlyContinue
  return [bool]$cmd
}

function Get-PinnedAsset($tool) {
  if (-not $PINNED.ContainsKey($tool.Name)) { return $null }
  $p = $PINNED[$tool.Name]
  Warn "$($tool.Name): GitHub API 不可用，改用内置已知资产 $($p.tag)/$($p.name)（版本可能不是最新）"
  return [pscustomobject]@{ name = $p.name; browser_download_url = $p.url }
}

function Get-ReleaseAsset($tool) {
  $headers = @{ 'user-agent' = 'purge-ultra-setup.ps1'; 'accept' = 'application/vnd.github+json' }
  if ($Token) { $headers['authorization'] = "Bearer $Token" }
  $url = "https://api.github.com/repos/$($tool.Repo)/releases/latest"
  try {
    $rel = Invoke-RestMethod -Uri $url -Headers $headers -TimeoutSec 30
  } catch {
    $code = $null
    try { $code = $_.Exception.Response.StatusCode.value__ } catch { }
    if ($code -eq 403) {
      Bad "$($tool.Name): GitHub API 403（匿名额度用完或需要 token）"
      return Get-PinnedAsset $tool
    } else {
      Bad "$($tool.Name): 取 release 失败（$($_.Exception.Message)）"
      return Get-PinnedAsset $tool
    }
    return $null
  }
  $asset = $rel.assets | Where-Object { $_.name -match $tool.Pattern } | Sort-Object { $_.name } -Descending | Select-Object -First 1
  if (-not $asset) {
    Bad "$($tool.Name): release $($rel.tag_name) 里没有匹配 $($tool.Pattern) 的资产"
    Dim (($rel.assets | ForEach-Object { $_.name } | Select-Object -First 6) -join ', ')
    return $null
  }
  return $asset
}

function Save-Asset($asset, $tool) {
  # 第 4 轮 P2：目录变量改名 $tmpDir（以前叫 $tmp，gz 分支里被 $out.part 覆盖，没法统一清理）。
  $tmpDir = Join-Path $env:TEMP ("purge-ultra-" + $tool.Name + "-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
  $file = Join-Path $tmpDir $asset.name
  try {
    try {
      Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $file -UseBasicParsing -TimeoutSec 600
    } catch {
      Bad "$($tool.Name): 下载失败（$($_.Exception.Message)）"
      return $null
    }
    $dest = $BinDir
    New-Item -ItemType Directory -Force -Path $dest | Out-Null

    if ($file -match '\.exe$') {
      Copy-Item $file (Join-Path $dest $tool.Exe) -Force
      return (Join-Path $dest $tool.Exe)
    }
    if ($file -match '\.zip$') {
      $ex = Join-Path $tmpDir 'x'
      try { Expand-Archive -LiteralPath $file -DestinationPath $ex -Force } catch { Bad "$($tool.Name): 解压失败 $($_.Exception.Message)"; return $null }
      $found = Get-ChildItem -Path $ex -Recurse -Filter $tool.Exe | Select-Object -First 1
      if (-not $found) { Bad "$($tool.Name): 压缩包里没找到 $($tool.Exe)"; return $null }
      Copy-Item $found.FullName (Join-Path $dest $tool.Exe) -Force
      return (Join-Path $dest $tool.Exe)
    }
    if ($file -match '\.gz$') {
      $out = Join-Path $dest $tool.Exe
      # 先写 .part 再改名：以前直接 Create($out)，网络中断/磁盘满会留下半截 exe，
      # 而 Test-Installed 只看 Test-Path —— 之后每次跑 setup 都报「已装，跳过」，
      # 工具一运行就崩，且没有任何校验。失败时删掉 .part，最终路径永不见半成品。
      $partFile = "$out.part"
      try {
        $in = [System.IO.File]::OpenRead($file)
        $gz = New-Object System.IO.Compression.GZipStream($in, [System.IO.Compression.CompressionMode]::Decompress)
        $outFs = [System.IO.File]::Create($partFile)
        $gz.CopyTo($outFs)
        $outFs.Close()
        $gz.Close()
        $in.Close()
        Move-Item -LiteralPath $partFile -Destination $out -Force
      } catch {
        foreach ($h in @($outFs, $gz, $in)) { try { if ($h) { $h.Dispose() } } catch { } }
        Remove-Item -LiteralPath $partFile -Force -ErrorAction SilentlyContinue
        Bad "$($tool.Name): gz 解压失败 $($_.Exception.Message)"; return $null
      }
      return $out
    }
    Bad "$($tool.Name): 不认识的资产类型 $($asset.name)"
    return $null
  } finally {
    # 第 4 轮 P2：无论成功失败都清掉 %TEMP% 下载目录，以前从头到尾没人清。
    Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# ── 0. 体检 ───────────────────────────────────────────────────────────────
Say ""
Say "purge-ultra 红队工具补装（Windows）" 
Say "toolkit: $Toolkit"
if ($Token) { Dim "使用 GitHub token（前 4 位: $($Token.Substring(0,[Math]::Min(4,$Token.Length)))…）" }
Say ""

$report = @()

if ($Check) {
  Say "== 体检模式（不下载）=="
  foreach ($t in $Tools) {
    $ready = Test-ToolReady $t.Name
    if ($ready) { Ok ("{0,-8} {1}" -f $t.Name, $ready); $report += [pscustomobject]@{ 工具 = $t.Name; 状态 = '已装'; 路径 = $ready } }
    else { Warn ("{0,-8} 缺（可自动装）" -f $t.Name); $report += [pscustomobject]@{ 工具 = $t.Name; 状态 = '缺'; 路径 = '' } }
  }
  foreach ($m in $Manual) {
    $ready = Test-ToolReady $m.Name
    if ($ready) { Ok ("{0,-8} {1}" -f $m.Name, $ready); $report += [pscustomobject]@{ 工具 = $m.Name; 状态 = '已装'; 路径 = $ready } }
    else { Warn ("{0,-8} 缺（需手动）" -f $m.Name); $report += [pscustomobject]@{ 工具 = $m.Name; 状态 = '缺(手动)'; 路径 = $m.Hint } }
  }
  Say ""
  $report | Format-Table -AutoSize | Out-String | Write-Host
  exit 0
}

# ── 1. 自动装 ─────────────────────────────────────────────────────────────
Say "== 1/3 自动补装 =="
foreach ($t in $Tools) {
  $existing = Get-ToolPath $t
  if ((Test-Path $existing) -and -not $Force) { Ok ("{0,-8} 已装，跳过" -f $t.Name); continue }
  Dim "$($t.Name)（$($t.Note)）…"
  $asset = Get-ReleaseAsset $t
  if (-not $asset) { continue }
  Dim "  资产: $($asset.name)"
  $saved = Save-Asset $asset $t
  if ($saved) { Ok ("{0,-8} → {1}" -f $t.Name, $saved) }
}

# ── 1.5 python 工具（dirsearch / sqlmap）：用 toolkit 自带的 python ──
Say ""
Say "== 1.5/3 python 工具 =="
$py = Join-Path $Toolkit 'python\python.exe'
if (-not (Test-Path $py)) {
  Warn "没有 toolkit\python\python.exe，跳过 dirsearch/sqlmap（可自己 pip install）"
} else {
  $pipEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    foreach ($pkg in @('dirsearch', 'sqlmap')) {
      $target = Join-Path $BinDir ($pkg + '.exe')
      $modDir = Join-Path $Toolkit ("python\Lib\site-packages\" + $pkg)
      if ((Test-Path $target) -and -not $Force) { Ok "$pkg 已装，跳过"; continue }
      if (-not (Test-Path $modDir) -or $Force) {
        Dim "pip install $pkg（首次会拉依赖）…"
        & $py -m pip install --disable-pip-version-check --no-input --no-warn-script-location $pkg 2>&1 |
          Where-Object { $_ -match 'Successfully installed|ERROR' } | ForEach-Object { Dim "    $_" }
      }
      $script = Join-Path $Toolkit ("python\Scripts\" + $pkg + ".exe")
      if (Test-Path $script) {
        Copy-Item $script (Join-Path $BinDir ($pkg + '.exe')) -Force
        Ok "$pkg → toolkit\bin\$pkg.exe"
      } else {
        $cmdPath = Join-Path $BinDir ($pkg + '.cmd')
        "@echo off`r`n`"%~dp0..\python\python.exe`" -m $pkg %*" | Set-Content -Path $cmdPath -Encoding ASCII
        Ok "$pkg → toolkit\bin\$pkg.cmd（包装 python -m $pkg）"
      }
    }
  } finally { $ErrorActionPreference = $pipEap }
}

# ── 2. 配置 FOFA_KEY（可选） ───────────────────────────────────────────────
Say ""
Say "== 2/3 可选配置 =="
$fofaLine = $null
if (Test-Path $EnvFile) { $fofaLine = (Get-Content $EnvFile | Where-Object { $_ -match '^\s*FOFA_KEY\s*=' } | Select-Object -First 1) }
if ($fofaLine) {
  Ok "FOFA_KEY 已配置（$EnvFile）"
} elseif ($Yes) {
  Warn "FOFA_KEY 未配置：fofa-recon 技能会不可用；需要时手动加一行 FOFA_KEY=xxx 到 $EnvFile"
} else {
  $ans = Read-Host "有 FOFA API key 吗？直接粘贴（回车跳过）"
  if ($ans) {
    $lines = @()
    if (Test-Path $EnvFile) { $lines = Get-Content $EnvFile | Where-Object { $_ -notmatch '^\s*FOFA_KEY\s*=' } }
    $lines += "FOFA_KEY=$ans"
    Set-Content -Path $EnvFile -Value $lines -Encoding UTF8
    Ok "已写入 $EnvFile（重启 DSH 后生效）"
  } else {
    Warn "跳过 FOFA_KEY（fofa-recon 技能会显示缺环境变量）"
  }
}

# ── 3. 体检表 + PATH 提示 ─────────────────────────────────────────────────
Say ""
Say "== 3/3 体检 =="
$rows = @()
foreach ($t in ($Tools + $Manual)) {
  $ready = Test-ToolReady $t.Name
  if ($ready) { $rows += [pscustomobject]@{ 工具 = $t.Name; 状态 = 'ok'; 来源 = $ready }; continue }
  $hint = '跑本脚本 -Force 重试'
  if ($t.PSObject.Properties.Name -contains 'Hint') { $hint = $t.Hint }
  $rows += [pscustomobject]@{ 工具 = $t.Name; 状态 = '缺'; 来源 = $hint }
}

$rows | Format-Table -AutoSize | Out-String | Write-Host

$toolDirs = Get-ChildItem $Toolkit -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }
if ($toolDirs.Count -gt 0) {
  $envPs1 = Join-Path $Toolkit 'env.ps1'
  $content = "# 由 purge-ultra setup.ps1 生成：把 toolkit 下的工具加进当前会话 PATH`n" +
             "`$env:PATH = '" + ($toolDirs -join ';') + ";' + `$env:PATH`n"
  Set-Content -Path $envPs1 -Value $content -Encoding UTF8
  Say ""
  Ok "已写 $envPs1（在会话里执行它即可用这些工具）"
  Dim "  . `"$envPs1`""
  if ($AddToPath) {
    $userPath = [Environment]::GetEnvironmentVariable('PATH', 'User')
    $missing = $toolDirs | Where-Object { $userPath -notlike "*$_*" }
    if ($missing) {
      [Environment]::SetEnvironmentVariable('PATH', ($userPath.TrimEnd(';') + ';' + ($missing -join ';')), 'User')
      Ok "已加入用户 PATH（新开终端生效）：$($missing.Count) 个目录"
    } else { Ok "用户 PATH 里已经有这些目录" }
  } else {
    Dim "  想让所有终端都能用：加 -AddToPath 重跑一次"
  }
}

$okCount = ($rows | Where-Object { $_.状态 -eq 'ok' }).Count
Say ""
$tone = 'warn'; if ($okCount -eq $rows.Count) { $tone = 'ok' }
Say "完成：$okCount / $($rows.Count) 个工具可用" $tone
$hasFofa = (Test-Path $EnvFile) -and ((Get-Content $EnvFile -ErrorAction SilentlyContinue) -match '^\s*FOFA_KEY\s*=')
if ($hasFofa) { Say "FOFA_KEY: 已配置" } else { Say "FOFA_KEY: 未配置（fofa-recon 会报缺环境变量）" }
Say ""
Dim "回到 DSH：清洗页 →「重新应用」刷新技能可用性，或重启 DSH。"
