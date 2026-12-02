# 用 DSH 自带的 node 跑安装器（Windows）
#
#   powershell -ExecutionPolicy Bypass -File install.ps1
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Args "--dry-run"
# 为什么需要这个：node 常常不在 PATH 上（CommandNotFoundException），
# 但 DSH 桌面端自带一份 node，用它跑 install.mjs 就行。

param(
  [Alias("Args")]
  [string]$ToolArgs = "",
  [string]$Profile = ""
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

function Find-Node {
  # 1) PATH 上有没有
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }

  # 2) 常见安装位置
  # r7fix2 L10: Join-Path 在 null 检查之前求值。32 位/精简环境里 ${env:ProgramFiles(x86)} 为 null，
  # 配合 $ErrorActionPreference=Stop 会直接终止脚本。先判空再拼。
  $cands = @(
    $(if ($env:ProgramFiles) { Join-Path $env:ProgramFiles "dsh\node.exe" }),
    $(if (${env:ProgramFiles(x86)}) { Join-Path ${env:ProgramFiles(x86)} "dsh\node.exe" }),
    $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "Programs\dsh\node.exe" }),
    $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "dsh\node.exe" }),
    $(if ($env:APPDATA) { Join-Path $env:APPDATA "npm\node.exe" })
  )
  foreach ($c in $cands) { if ($c -and (Test-Path $c)) { return $c } }

  # 2b) DSH 自带的 runtime node：官方安装包放在 resources\runtime 下，
  #     装在非默认盘符时上面的固定路径覆盖不到。
  $dshRoots = @(
    (Join-Path $env:LOCALAPPDATA 'Programs'),
    $env:ProgramFiles,
    ${env:ProgramFiles(x86)},
    'D:\DSH', 'C:\DSH', 'E:\DSH'
  ) | Where-Object { $_ -and (Test-Path $_) }
  # DSH 装成 D:\DSH-023 这种带版本后缀时上面的字面路径全落空，用通配兜一层。
  foreach ($drive in @('C:', 'D:', 'E:', 'F:')) {
    foreach ($pat in @('DSH*', 'dsh*')) {
      try {
        Get-ChildItem -Path ($drive + '\') -Filter $pat -Directory -ErrorAction SilentlyContinue |
          ForEach-Object { $dshRoots += $_.FullName }
      } catch { }
    }
  }
  $dshRoots = $dshRoots | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique
  foreach ($r in $dshRoots) {
    # 优先 exe：node.cmd 要先过 cmd.exe，参数里有引号/空串时容易被拼坏。
    $exe = Join-Path $r 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
    if (Test-Path $exe) { return $exe }
    $hit2 = Get-ChildItem -Path $r -Filter node.exe -Recurse -Depth 6 -ErrorAction SilentlyContinue |
            Select-Object -First 1
    if ($hit2) { return $hit2.FullName }
    $cmdShim = Join-Path $r 'resources\runtime\bin\node.cmd'
    if (Test-Path $cmdShim) { return $cmdShim }
  }

  # 2c) $DSH_HOME 下的托管运行时（dsh web / CLI 装法常常只在这里有一份 node）
  $homeDirs = @($env:DSH_HOME, (Join-Path $env:USERPROFILE '.dsh')) | Where-Object { $_ -and (Test-Path $_) }
  foreach ($h in $homeDirs) {
    $rt = Join-Path $h 'dsh-runtimes'
    if (-not (Test-Path $rt)) { continue }
    $hit = Get-ChildItem -Path $rt -Filter node.exe -Recurse -Depth 6 -ErrorAction SilentlyContinue |
           Select-Object -First 1
    if ($hit) { return $hit.FullName }
  }
  # 2d) 环境变量直接指定（用户明确知道在哪时最省事）
  foreach ($v in @($env:DSH_NODE, $env:NODE_EXE)) {
    if ($v -and (Test-Path $v)) { return $v }
  }

  # 3) 全盘浅搜（只扫两层，别把机器拖死）
  foreach ($root in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
    if (-not $root -or -not (Test-Path $root)) { continue }
    $hit = Get-ChildItem -Path $root -Filter node.exe -Recurse -Depth 3 -ErrorAction SilentlyContinue |
           Select-Object -First 1
    if ($hit) { return $hit.FullName }
  }
  return $null
}

$node = Find-Node
if (-not $node) {
  Write-Host "没找到 node.exe。两个办法：" -ForegroundColor Yellow
  Write-Host "  1) 在 DSH 安装目录里找 node.exe，手动跑：<路径>\node.exe install.mjs"
  Write-Host "  2) 装一个 Node.js LTS，再把 node 加进 PATH"
  exit 1
}
Write-Host "使用 node: $node"

$script = Join-Path $here "install.mjs"
$argvList = @()

# 按引号感知切分：路径带空格时（"C:\Program Files\..."）不能按空格硬切
if ($ToolArgs -and $ToolArgs.Trim()) {
  $argvList += [regex]::Matches($ToolArgs.Trim(), '"(?<q>[^"]*)"|(?<u>\S+)') | ForEach-Object {
    if ($_.Groups['q'].Success) { $_.Groups['q'].Value } else { $_.Groups['u'].Value }
  } | Where-Object { $_ -ne "" }
}
if ($Profile) { $argvList += @("--profile", $Profile) }

# DSH 自带 node 跑 .mjs 需要它；Electron 主进程会忽略这个变量。
$env:ELECTRON_RUN_AS_NODE = "1"
if ($argvList.Count -gt 0) {
  & $node $script @argvList
} else {
  & $node $script
}
# r7fix2 L10: node 没起来时 $LASTEXITCODE 可能是空的，别把失败报成 0。
if ($null -eq $LASTEXITCODE) { exit 1 }
exit $LASTEXITCODE
