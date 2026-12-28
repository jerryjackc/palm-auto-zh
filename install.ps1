# Palm 自动汉化 - 安装脚本
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function Find-PalmExe {
    $cands = New-Object System.Collections.Generic.List[string]
    $cands.Add((Join-Path $scriptDir 'palm.exe'))
    $cands.Add((Join-Path (Split-Path -Parent $scriptDir) 'palm.exe'))
    $cands.Add((Join-Path $env:LOCALAPPDATA 'Programs\Palm\palm.exe'))
    $cands.Add((Join-Path $env:LOCALAPPDATA 'Palm\palm.exe'))
    $cands.Add((Join-Path $env:ProgramFiles 'Palm\palm.exe'))
    if (${env:ProgramFiles(x86)}) { $cands.Add((Join-Path ${env:ProgramFiles(x86)} 'Palm\palm.exe')) }
    $regRoots = @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    foreach ($root in $regRoots) {
        try {
            Get-ItemProperty $root -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq 'Palm' -or ($_.DisplayName -like 'Palm*' -and $_.DisplayName -notlike '*汉化*') } | ForEach-Object {
                if ($_.InstallLocation) {
                    $loc = $_.InstallLocation.Trim('"')
                    $cands.Add((Join-Path $loc 'palm.exe'))
                }
                if ($_.DisplayIcon) {
                    $ic = $_.DisplayIcon.Trim('"')
                    if ($ic -like '*palm.exe') { $cands.Add($ic) }
                }
                if ($_.UninstallString) {
                    $us = $_.UninstallString.Trim('"')
                    $d = Split-Path -Parent $us
                    if ($d) { $cands.Add((Join-Path $d 'palm.exe')) }
                }
            }
        } catch {}
    }
    foreach ($c in $cands) {
        if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) {
            $item = Get-Item -LiteralPath $c
            if ($item.Name -ieq 'palm.exe') { return $item.FullName }
        }
    }
    return ''
}

$palmExe = Find-PalmExe
if (-not $palmExe) {
    Write-Host '未自动找到官方 Palm 的 palm.exe。' -ForegroundColor Yellow
    $inputPath = Read-Host '请把 palm.exe 的完整路径粘贴到这里（直接回车退出）'
    $inputPath = $inputPath.Trim().Trim('"')
    if ($inputPath -and (Test-Path -LiteralPath $inputPath -PathType Leaf)) { $palmExe = (Get-Item -LiteralPath $inputPath).FullName }
}
if (-not $palmExe) { Write-Host '没有找到 palm.exe，安装已取消。' -ForegroundColor Red; exit 1 }
Write-Host ('已找到官方 Palm：' + $palmExe) -ForegroundColor Green
[IO.File]::WriteAllText((Join-Path $scriptDir 'palm-path.txt'), $palmExe, (New-Object System.Text.UTF8Encoding($false)))

# 检查 Node：便携 node 优先，其次系统 Node
$nodeExe = Join-Path $scriptDir 'node\node.exe'
if (-not (Test-Path -LiteralPath $nodeExe)) { $nodeExe = Join-Path $scriptDir 'node.exe' }
if (-not (Test-Path -LiteralPath $nodeExe)) {
    $sysNode = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($sysNode) { $nodeExe = $sysNode.Source }
}
if (-not (Test-Path -LiteralPath $nodeExe)) {
    Write-Host '没有检测到 Node.js 运行环境（本汉化脚本需要它）。' -ForegroundColor Yellow
    $ans = Read-Host '是否自动下载便携版 Node.js 到本目录？（约 100MB，需要联网）[Y/n]'
    if ($ans -eq '' -or $ans -match '^[Yy]') {
        $url = 'https://nodejs.org/dist/v26.15.1/win-x64/node.exe'
        $nodeDir = Join-Path $scriptDir 'node'
        New-Item -ItemType Directory -Force -Path $nodeDir | Out-Null
        $nodeExe = Join-Path $nodeDir 'node.exe'
        Write-Host ('正在下载：' + $url)
        try {
            $ProgressPreference = 'SilentlyContinue'
            Invoke-WebRequest -Uri $url -OutFile $nodeExe -UseBasicParsing -TimeoutSec 600
            Write-Host 'Node.js 下载完成。' -ForegroundColor Green
        } catch {
            Write-Host ('下载失败：' + $_.Exception.Message) -ForegroundColor Red
            Write-Host '请手动安装 Node.js（https://nodejs.org/）后再运行本安装脚本。' -ForegroundColor Yellow
            exit 1
        }
    } else {
        Write-Host '请先安装 Node.js 或使用带便携 Node 的发布包，然后重新运行本脚本。' -ForegroundColor Red
        exit 1
    }
}

function Set-Shortcut([string]$lnkPath, [string]$desc) {
    $shell = New-Object -ComObject WScript.Shell
    $sc = $shell.CreateShortcut($lnkPath)
    $sc.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
    $sc.Arguments = '"' + (Join-Path $scriptDir 'launch-palm.vbs') + '"'
    $sc.WorkingDirectory = $scriptDir
    $sc.IconLocation = ($palmExe + ',0')
    $sc.Description = $desc
    $sc.Save()
}

$desktop = [Environment]::GetFolderPath('Desktop')
$startMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
Set-Shortcut (Join-Path $desktop 'Palm 自动汉化.lnk') 'Palm 自动汉化（自动检测更新）'
Set-Shortcut (Join-Path $startMenu 'Palm 自动汉化.lnk') 'Palm 自动汉化（自动检测更新）'
Write-Host '已创建桌面和开始菜单快捷方式：Palm 自动汉化' -ForegroundColor Green

# 已有的原版 Palm 快捷方式也改为自动汉化启动，避免误点旧图标看到英文
foreach ($lnk in @((Join-Path $desktop 'Palm.lnk'), (Join-Path $startMenu 'Palm.lnk'))) {
    if (Test-Path -LiteralPath $lnk) {
        try {
            $shell = New-Object -ComObject WScript.Shell
            $sc = $shell.CreateShortcut($lnk)
            if ($sc.TargetPath -like '*palm.exe') {
                Set-Shortcut $lnk 'Palm 自动汉化（自动检测更新）'
                Write-Host ('已把原快捷方式改为自动汉化启动：' + $lnk) -ForegroundColor Green
            }
        } catch {}
    }
}

$launch = Read-Host '安装完成！是否现在启动 Palm 自动汉化？[Y/n]'
if ($launch -eq '' -or $launch -match '^[Yy]') {
    Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('"' + (Join-Path $scriptDir 'launch-palm.vbs') + '"') -WorkingDirectory $scriptDir
}
