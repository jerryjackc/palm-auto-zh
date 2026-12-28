# Palm 自动汉化 - 卸载快捷方式脚本（不会删除官方 Palm，也不会删除翻译缓存）
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$desktop = [Environment]::GetFolderPath('Desktop')
$startMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'

foreach ($p in @((Join-Path $desktop 'Palm 自动汉化.lnk'), (Join-Path $startMenu 'Palm 自动汉化.lnk'))) {
    if (Test-Path -LiteralPath $p) {
        Remove-Item -LiteralPath $p -Force
        Write-Host ('已删除快捷方式：' + $p)
    }
}

$palmExe = ''
$cfg = Join-Path $scriptDir 'palm-path.txt'
if (Test-Path -LiteralPath $cfg) {
    $palmExe = (Get-Content -LiteralPath $cfg -Encoding UTF8 | Select-Object -First 1).Trim()
}
if (-not $palmExe -or -not (Test-Path -LiteralPath $palmExe)) { $palmExe = '' }

foreach ($lnk in @((Join-Path $desktop 'Palm.lnk'), (Join-Path $startMenu 'Palm.lnk'))) {
    if (Test-Path -LiteralPath $lnk) {
        try {
            $shell = New-Object -ComObject WScript.Shell
            $sc = $shell.CreateShortcut($lnk)
            if ($sc.Arguments -like '*launch-palm.vbs*') {
                if ($palmExe) {
                    $sc.TargetPath = $palmExe
                    $sc.Arguments = ''
                    $sc.WorkingDirectory = Split-Path -Parent $palmExe
                    $sc.IconLocation = ($palmExe + ',0')
                    $sc.Save()
                    Write-Host ('已恢复原版快捷方式：' + $lnk)
                } else {
                    Remove-Item -LiteralPath $lnk -Force
                }
            }
        } catch {}
    }
}

Write-Host '已卸载自动汉化快捷方式。官方 Palm 未受影响。'
Write-Host '翻译缓存保留在 %APPDATA%\app.palm.modmanager 中，可手动删除。'
Write-Host '确认不再需要后，可以直接删除本文件夹。'
