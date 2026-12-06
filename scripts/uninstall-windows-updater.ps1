[CmdletBinding()]
param([string]$StateDirectory = (Join-Path $env:LOCALAPPDATA 'HongguoModuleUpdater'))

$ErrorActionPreference = 'Stop'
$statePath = [IO.Path]::GetFullPath($StateDirectory)
$record = Get-Content -LiteralPath (Join-Path $statePath 'installation.json') -Encoding UTF8 -Raw | ConvertFrom-Json
if ($record.scheduled) {
    Unregister-ScheduledTask -TaskName $record.taskName -Confirm:$false -ErrorAction SilentlyContinue
    $oldTask = Join-Path $record.backupDirectory 'scheduled-task.xml'
    if (Test-Path -LiteralPath $oldTask) {
        $null = Register-ScheduledTask -TaskName $record.taskName -Xml (Get-Content -LiteralPath $oldTask -Raw) -Force
    }
}
if ($record.shortcutChanged -and $record.shortcutPath) {
    if ($record.shortcutBackup -and (Test-Path -LiteralPath $record.shortcutBackup)) {
        Copy-Item -LiteralPath $record.shortcutBackup -Destination $record.shortcutPath -Force
    } elseif (Test-Path -LiteralPath $record.shortcutPath) {
        $shell = New-Object -ComObject WScript.Shell
        $shortcut = $shell.CreateShortcut($record.shortcutPath)
        if ($shortcut.Arguments.Contains((Join-Path $statePath 'update-module.ps1'))) {
            Remove-Item -LiteralPath $record.shortcutPath
        }
    }
}
Write-Output 'Automatic checks disabled and the previous shortcut restored. Module files and update backups were kept.'
