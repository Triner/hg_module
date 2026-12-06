[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = Split-Path -Parent $PSScriptRoot
$updater = Join-Path $root 'scripts\update-module.ps1'
$release = Get-Content -LiteralPath (Join-Path $root 'dist\latest.json') -Encoding UTF8 -Raw | ConvertFrom-Json
$package = Join-Path $root ('dist\hongguo-' + $release.version + '-module-only.zip')
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('hongguo-updater-test-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $testRoot

function Assert-True($Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}

function Write-Json([string]$Path, $Value) {
    [IO.File]::WriteAllText($Path, ($Value | ConvertTo-Json -Depth 12), (New-Object Text.UTF8Encoding($false)))
}

function New-Fixture([string]$Name) {
    $directory = Join-Path $testRoot $Name
    $module = Join-Path $directory 'modules\hongguo'
    $state = Join-Path $directory 'state'
    $null = New-Item -ItemType Directory -Path $module,(Join-Path $state 'pending') -Force
    $manifest = Get-Content -LiteralPath (Join-Path $root 'manifest.json') -Encoding UTF8 -Raw | ConvertFrom-Json
    $manifest.version = '1.0.0-DQ'
    Write-Json (Join-Path $module 'manifest.json') $manifest
    [IO.File]::WriteAllText((Join-Path $module 'main.js'), 'original-module')
    [IO.File]::WriteAllText((Join-Path $module 'user-file.txt'), 'keep-me')
    $application = Join-Path $directory 'test-player.exe'
    [IO.File]::WriteAllText($application, 'not-executed')
    $config = Join-Path $directory 'config.json'
    Write-Json $config @{repository='Triner/hg_module';moduleDirectory=$module;stateDirectory=$state;applicationPath=$application}
    Copy-Item -LiteralPath $package -Destination (Join-Path $state 'pending\package.zip')
    Copy-Item -LiteralPath (Join-Path $root 'dist\latest.json') -Destination (Join-Path $state 'pending\latest.json')
    return @{directory=$directory;module=$module;state=$state;config=$config}
}

function Invoke-Updater($Fixture, [switch]$CheckOnly) {
    $arguments = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $updater, '-Config', $Fixture.config, '-SkipNetwork')
    if ($CheckOnly) { $arguments += '-CheckOnly' }
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & (Join-Path $PSHOME 'powershell.exe') @arguments 2>&1
        return @{code=$LASTEXITCODE;output=$output}
    } finally { $ErrorActionPreference = $previous }
}

function Assert-Original($Fixture) {
    Assert-True ((Get-Content -LiteralPath (Join-Path $Fixture.module 'main.js') -Raw) -eq 'original-module') 'Original module changed unexpectedly'
}

$fixture = New-Fixture 'install'
$result = Invoke-Updater $fixture
Assert-True ($result.code -eq 0) ('Valid update failed: ' + ($result.output | Out-String))
$installed = Get-Content -LiteralPath (Join-Path $fixture.module 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
Assert-True ($installed.version -eq $release.version) 'New version was not installed'
Assert-True ((Get-Content -LiteralPath (Join-Path $fixture.module 'user-file.txt') -Raw) -eq 'keep-me') 'Unrelated module file was not preserved'
$record = Get-Content -LiteralPath (Join-Path $fixture.state 'last-update.json') -Raw -Encoding UTF8 | ConvertFrom-Json
Assert-True ((Get-Content -LiteralPath (Join-Path $record.backup 'main.js') -Raw) -eq 'original-module') 'Previous module was not backed up'
Write-Output 'PASS: verified install preserves unrelated files and backs up the old module'

$fixture = New-Fixture 'corrupt'
[IO.File]::AppendAllText((Join-Path $fixture.state 'pending\package.zip'), 'corruption')
$result = Invoke-Updater $fixture
Assert-True ($result.code -ne 0) 'Corrupt package was accepted'
Assert-Original $fixture
Write-Output 'PASS: corrupt package rejected before mutation'

$fixture = New-Fixture 'file-digest'
$descriptor = Get-Content -LiteralPath (Join-Path $fixture.state 'pending\latest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$descriptor.files.'main.js' = '0' * 64
Write-Json (Join-Path $fixture.state 'pending\latest.json') $descriptor
$result = Invoke-Updater $fixture
Assert-True ($result.code -ne 0) 'Wrong file digest was accepted'
Assert-Original $fixture
Write-Output 'PASS: per-file digest mismatch rejected'

$fixture = New-Fixture 'identity'
$descriptor = Get-Content -LiteralPath (Join-Path $fixture.state 'pending\latest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$descriptor.id = 'other-module'
Write-Json (Join-Path $fixture.state 'pending\latest.json') $descriptor
$result = Invoke-Updater $fixture
Assert-True ($result.code -ne 0) 'Wrong module ID was accepted'
Assert-Original $fixture
Write-Output 'PASS: wrong module identity rejected'

$fixture = New-Fixture 'unexpected-url'
$descriptor = Get-Content -LiteralPath (Join-Path $fixture.state 'pending\latest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$descriptor.url = 'https://example.invalid/module.zip'
Write-Json (Join-Path $fixture.state 'pending\latest.json') $descriptor
$result = Invoke-Updater $fixture
Assert-True ($result.code -ne 0) 'Untrusted package URL was accepted'
Assert-Original $fixture
Write-Output 'PASS: unexpected download origin rejected'

$fixture = New-Fixture 'check-only'
$result = Invoke-Updater $fixture -CheckOnly
Assert-True ($result.code -eq 0) 'Check-only run failed'
Assert-Original $fixture
Write-Output 'PASS: check-only mode leaves the installed module untouched'

$fixture = New-Fixture 'running'
$settings = Get-Content -LiteralPath $fixture.config -Raw -Encoding UTF8 | ConvertFrom-Json
$settings.applicationPath = Join-Path $PSHOME 'powershell.exe'
Write-Json $fixture.config $settings
$result = Invoke-Updater $fixture
Assert-True ($result.code -eq 0) 'Running application detection failed'
Assert-Original $fixture
Assert-True ((Get-Content -LiteralPath (Join-Path $fixture.state 'updater.log') -Raw) -match 'waiting for the application') 'Update was not deferred while application was running'
Write-Output 'PASS: running application defers installation'

$fixture = New-Fixture 'downgrade'
$manifest = Get-Content -LiteralPath (Join-Path $fixture.module 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$manifest.version = '99.0.0-DQ'
Write-Json (Join-Path $fixture.module 'manifest.json') $manifest
$result = Invoke-Updater $fixture
Assert-True ($result.code -eq 0) 'Newer installed version check failed'
Assert-Original $fixture
Write-Output 'PASS: older releases cannot downgrade the module'

$fixture = New-Fixture 'zip-traversal'
$zipPath = Join-Path $fixture.state 'pending\package.zip'
Remove-Item -LiteralPath $zipPath
$archive = [IO.Compression.ZipFile]::Open($zipPath, [IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($name in @('manifest.json', 'main.js', 'LICENSE', '../escaped.txt')) {
        $entry = $archive.CreateEntry($name)
        $writer = New-Object IO.StreamWriter($entry.Open())
        try { $writer.Write('invalid-member') } finally { $writer.Dispose() }
    }
} finally { $archive.Dispose() }
$descriptor = Get-Content -LiteralPath (Join-Path $fixture.state 'pending\latest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$descriptor.size = (Get-Item -LiteralPath $zipPath).Length
$descriptor.sha256 = (Get-FileHash -LiteralPath $zipPath).Hash.ToLowerInvariant()
Write-Json (Join-Path $fixture.state 'pending\latest.json') $descriptor
$result = Invoke-Updater $fixture
Assert-True ($result.code -ne 0) 'Invalid ZIP was accepted'
Assert-Original $fixture
Assert-True (-not (Test-Path -LiteralPath (Join-Path $fixture.directory 'escaped.txt'))) 'ZIP escaped the module directory'
Write-Output 'PASS: invalid archive cannot write outside the module'

$fixture = New-Fixture 'interrupted'
$backup = Join-Path (Split-Path -Parent $fixture.module) '.hongguo-backup-interrupted'
[IO.Directory]::Move($fixture.module, $backup)
Write-Json (Join-Path $fixture.state 'transaction.json') @{module=$fixture.module;stage=(Join-Path (Split-Path -Parent $fixture.module) '.hongguo-stage-interrupted');backup=$backup}
$result = Invoke-Updater $fixture
Assert-True ($result.code -eq 0) 'Interrupted installation recovery failed'
Assert-True ((Get-Content -LiteralPath (Join-Path $fixture.state 'updater.log') -Raw) -match 'Recovered the previous module') 'Previous module was not recovered'
$installed = Get-Content -LiteralPath (Join-Path $fixture.module 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
Assert-True ($installed.version -eq $release.version) 'Update did not continue after recovery'
Write-Output 'PASS: interrupted directory swap restores the previous module before retrying'

function Add-StaleRecommendationCache($Fixture) {
    $settings = Get-Content -LiteralPath $Fixture.config -Raw -Encoding UTF8 | ConvertFrom-Json
    $cachePath = Join-Path $Fixture.directory 'catalogs.json'
    $settings | Add-Member -NotePropertyName 'catalogCachePath' -NotePropertyValue $cachePath
    Write-Json $Fixture.config $settings
    Write-Json $cachePath @{
        version=3
        catalogs=@{
            'hongguo'=@(@{id='hongguo:1';title='Keep source library'})
            'hongguo|recommendation:find_drama'=@(@{id='hongguo:1';title='Cached old card'})
            'hongguo|recommendation:comic_series'=@(@{id='hongguo:2';badge='Known season badge'})
            'another|recommendation:feed'=@(@{id='another:1';title='Keep another source'})
        }
        states=@{'hongguo|recommendation:find_drama'=@{page=4};'another|recommendation:feed'=@{page=2}}
        recommendations=@{'hongguo|recommendation:find_drama'=@{page=4;seen=@('hongguo:1')};'another|recommendation:feed'=@{page=2}}
        categories=@{hongguo=@(@{id='comic_series';name='Keep categories'})}
    }
    return $cachePath
}

$fixture = New-Fixture 'recommendation-cache'
$cachePath = Add-StaleRecommendationCache $fixture
$before = (Get-FileHash -LiteralPath $cachePath).Hash
$result = Invoke-Updater $fixture
Assert-True ($result.code -eq 0) ('Cache migration failed: ' + ($result.output | Out-String))
$cache = Get-Content -LiteralPath $cachePath -Raw -Encoding UTF8 | ConvertFrom-Json
Assert-True (-not $cache.catalogs.PSObject.Properties['hongguo|recommendation:find_drama']) 'Stale recommendation records were kept'
Assert-True (-not $cache.states.PSObject.Properties['hongguo|recommendation:find_drama']) 'Stale recommendation cursor state was kept'
Assert-True (-not $cache.recommendations.PSObject.Properties['hongguo|recommendation:find_drama']) 'Stale recommendation paging state was kept'
Assert-True ($cache.catalogs.hongguo[0].title -eq 'Keep source library') 'Source library was changed'
Assert-True ($cache.catalogs.'another|recommendation:feed'[0].title -eq 'Keep another source') 'Another source was changed'
Assert-True ($cache.catalogs.'hongguo|recommendation:comic_series'[0].badge -eq 'Known season badge') 'Fresh season-aware cards were removed'
Assert-True ($cache.categories.hongguo.Count -eq 1) 'Categories were changed'
$backup = @(Get-ChildItem -LiteralPath (Join-Path $fixture.state 'catalog-backups') -File)
Assert-True ($backup.Count -eq 1 -and (Get-FileHash -LiteralPath $backup[0].FullName).Hash -eq $before) 'Cache was not backed up byte-for-byte'
$after = (Get-FileHash -LiteralPath $cachePath).Hash
$result = Invoke-Updater $fixture
Assert-True ($result.code -eq 0 -and (Get-FileHash -LiteralPath $cachePath).Hash -eq $after) 'Cache migration was not idempotent'
Write-Output 'PASS: old recommendation cache is backed up and invalidated without touching other records'

$fixture = New-Fixture 'running-recommendation-cache'
$cachePath = Add-StaleRecommendationCache $fixture
$settings = Get-Content -LiteralPath $fixture.config -Raw -Encoding UTF8 | ConvertFrom-Json
$settings.applicationPath = Join-Path $PSHOME 'powershell.exe'
Write-Json $fixture.config $settings
$before = (Get-FileHash -LiteralPath $cachePath).Hash
$result = Invoke-Updater $fixture
Assert-True ($result.code -eq 0 -and (Get-FileHash -LiteralPath $cachePath).Hash -eq $before) 'Running application cache was changed'
Write-Output 'PASS: recommendation cache is never migrated while the player is running'
$fixture = New-Fixture 'wide-recommendation-cache'
$cachePath = Add-StaleRecommendationCache $fixture
$cache = Get-Content -LiteralPath $cachePath -Raw -Encoding UTF8 | ConvertFrom-Json
$wideLabel = [string][char]0x7b2c + '1' + [char]0x5b63 + ' ' + [char]0x00b7 + ' 3'
$cache.catalogs.'hongguo|recommendation:find_drama'[0] | Add-Member -NotePropertyName badge -NotePropertyValue $wideLabel -Force
Write-Json $cachePath $cache
$result = Invoke-Updater $fixture
Assert-True ($result.code -eq 0) 'Compact cover cache migration failed'
$cache = Get-Content -LiteralPath $cachePath -Raw -Encoding UTF8 | ConvertFrom-Json
Assert-True (-not $cache.catalogs.PSObject.Properties['hongguo|recommendation:find_drama']) 'Old wide season labels were kept'
Write-Output 'PASS: compact-label updates invalidate old combined season lines'
Write-Output ('All 13 updater checks passed. Fixtures: ' + $testRoot)
