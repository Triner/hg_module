[CmdletBinding()]
param(
    [string]$ApplicationPath = 'D:\soft\com.yingshib.xg\guoapp.exe',
    [string]$ModuleDirectory = (Join-Path $env:APPDATA 'com.yingshib.xg\modules\hongguo'),
    [string]$CatalogCachePath = (Join-Path $env:LOCALAPPDATA 'com.yingshib.xg\catalogs.json'),
    [string]$StateDirectory = (Join-Path $env:LOCALAPPDATA 'HongguoModuleUpdater'),
    [string]$Repository = 'Triner/hg_module',
    [string]$ShortcutPath,
    [switch]$NoShortcut,
    [switch]$NoSchedule
)

$ErrorActionPreference = 'Stop'
$ApplicationPath = [IO.Path]::GetFullPath($ApplicationPath)
$ModuleDirectory = [IO.Path]::GetFullPath($ModuleDirectory)
$StateDirectory = [IO.Path]::GetFullPath($StateDirectory)
if ($Repository -notmatch '^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$') { throw 'Invalid repository' }
if (-not (Test-Path -LiteralPath $ApplicationPath -PathType Leaf)) { throw 'Application not found' }
$manifest = Get-Content -LiteralPath (Join-Path $ModuleDirectory 'manifest.json') -Encoding UTF8 -Raw | ConvertFrom-Json
if ($manifest.id -ne 'hongguo') { throw 'Module directory is not hongguo' }
if ($StateDirectory.StartsWith($ModuleDirectory.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Updater state must be outside the module directory'
}
$null = New-Item -ItemType Directory -Path $StateDirectory -Force
$backupDirectory = Join-Path $StateDirectory ('install-backups\' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
$null = New-Item -ItemType Directory -Path $backupDirectory -Force
$configPath = Join-Path $StateDirectory 'config.json'
$scriptPath = Join-Path $StateDirectory 'update-module.ps1'
foreach ($name in @('config.json', 'update-module.ps1', 'uninstall-windows-updater.ps1', 'installation.json')) {
    $existing = Join-Path $StateDirectory $name
    if (Test-Path -LiteralPath $existing) { Copy-Item -LiteralPath $existing -Destination (Join-Path $backupDirectory $name) }
}
$taskName = 'HongguoModuleUpdate-' + $env:USERNAME
$oldTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($oldTask) {
    Export-ScheduledTask -TaskName $taskName | Set-Content -LiteralPath (Join-Path $backupDirectory 'scheduled-task.xml') -Encoding UTF8
}
$shortcutShell = New-Object -ComObject WScript.Shell
if (-not $NoShortcut -and -not $ShortcutPath) {
    $desktop = [Environment]::GetFolderPath('Desktop')
    foreach ($file in @(Get-ChildItem -LiteralPath $desktop -Filter '*.lnk' -File)) {
        $shortcut = $shortcutShell.CreateShortcut($file.FullName)
        if ([string]::Equals($shortcut.TargetPath, $ApplicationPath, [StringComparison]::OrdinalIgnoreCase)) {
            $ShortcutPath = $file.FullName
            break
        }
    }
    if (-not $ShortcutPath) { $ShortcutPath = Join-Path $desktop 'Hongguo Auto Update.lnk' }
}
$shortcutBackup = $null
if (-not $NoShortcut -and (Test-Path -LiteralPath $ShortcutPath)) {
    $shortcutBackup = Join-Path $backupDirectory 'original-shortcut.lnk'
    Copy-Item -LiteralPath $ShortcutPath -Destination $shortcutBackup
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'update-module.ps1') -Destination $scriptPath -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'uninstall-windows-updater.ps1') -Destination (Join-Path $StateDirectory 'uninstall-windows-updater.ps1') -Force
$settings = [ordered]@{format=1;repository=$Repository;applicationPath=$ApplicationPath;moduleDirectory=$ModuleDirectory;stateDirectory=$StateDirectory;catalogCachePath=$CatalogCachePath}
[IO.File]::WriteAllText($configPath, ($settings | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
$powershell = Join-Path $PSHOME 'powershell.exe'
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $scriptPath + '" -Config "' + $configPath + '"'
if (-not $NoSchedule) {
    $action = New-ScheduledTaskAction -Execute $powershell -Argument $arguments -WorkingDirectory $StateDirectory
    $triggers = @(
        (New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)),
        (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 30))
    )
    $taskSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    $null = Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggers -Settings $taskSettings -Principal $principal -Description 'Check verified hongguo module releases and install while the player is closed.' -Force
}
if (-not $NoShortcut) {
    $shortcut = $shortcutShell.CreateShortcut($ShortcutPath)
    $shortcut.TargetPath = $powershell
    $shortcut.Arguments = $arguments + ' -SkipNetwork -Launch'
    $shortcut.WorkingDirectory = [IO.Path]::GetDirectoryName($ApplicationPath)
    $shortcut.IconLocation = $ApplicationPath + ',0'
    $shortcut.Description = 'Apply a verified pending hongguo update before opening the player'
    $shortcut.Save()
}
$installation = [ordered]@{format=1;taskName=$taskName;scheduled=(-not $NoSchedule);shortcutPath=$ShortcutPath;shortcutBackup=$shortcutBackup;shortcutChanged=(-not $NoShortcut);backupDirectory=$backupDirectory;installedAt=(Get-Date -Format o)}
[IO.File]::WriteAllText((Join-Path $StateDirectory 'installation.json'), ($installation | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
Write-Output ('Updater installed: ' + $StateDirectory)
Write-Output ('Scheduled task: ' + $taskName + '; interval: 30 minutes')
Write-Output ('Configuration backup: ' + $backupDirectory)
