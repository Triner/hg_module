[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Config,
    [switch]$SkipNetwork,
    [switch]$CheckOnly,
    [switch]$Launch
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http
Add-Type -AssemblyName System.IO.Compression.FileSystem
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$script:Settings = $null
$script:LogFile = $null
$script:Mutex = $null
$script:OwnsMutex = $false
$script:ExitCode = 0

function Write-UpdateLog([string]$Message) {
    if (-not $script:LogFile) { return }
    if ((Test-Path -LiteralPath $script:LogFile) -and (Get-Item -LiteralPath $script:LogFile).Length -gt 262144) {
        Move-Item -LiteralPath $script:LogFile -Destination ($script:LogFile + '.1') -Force
    }
    [IO.File]::AppendAllText($script:LogFile, (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $Message + [Environment]::NewLine)
}

function Write-JsonFile([string]$Path, $Value) {
    $temporary = $Path + '.new'
    [IO.File]::WriteAllText($temporary, ($Value | ConvertTo-Json -Depth 100), (New-Object Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $Path) {
        [IO.File]::Replace($temporary, $Path, [NullString]::Value)
    } else {
        [IO.File]::Move($temporary, $Path)
    }
}

function Get-ModuleVersion([string]$Value) {
    if ($Value -notmatch '^([0-9]+\.[0-9]+\.[0-9]+)(?:-[A-Za-z0-9.]+)?$') {
        throw 'Invalid module version'
    }
    return [version]$Matches[1]
}

function Get-InstalledManifest {
    $manifest = Get-Content -LiteralPath (Join-Path $script:Settings.moduleDirectory 'manifest.json') -Encoding UTF8 -Raw | ConvertFrom-Json
    if ($manifest.id -ne 'hongguo') { throw 'The configured directory does not contain the hongguo module' }
    $null = Get-ModuleVersion $manifest.version
    return $manifest
}

function Test-ApplicationRunning {
    $expected = [IO.Path]::GetFullPath($script:Settings.applicationPath)
    $name = [IO.Path]::GetFileNameWithoutExtension($expected)
    foreach ($process in @(Get-Process -Name $name -ErrorAction SilentlyContinue)) {
        try { $actual = $process.Path } catch { return $true }
        if (-not $actual -or [string]::Equals($actual, $expected, [StringComparison]::OrdinalIgnoreCase)) {
            return $true
        }
    }
    return $false
}

function Get-PublicFile([string]$Address, [string]$Destination, [long]$MaximumBytes) {
    $uri = [uri]$Address
    if ($uri.Scheme -ne 'https' -or $uri.Host -notin @('github.com', 'api.github.com') -or $uri.UserInfo) {
        throw 'Unexpected update download origin'
    }
    $client = New-Object Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromSeconds(30)
    $client.DefaultRequestHeaders.UserAgent.ParseAdd('HongguoModuleUpdater/1.0')
    $timeout = New-Object Threading.CancellationTokenSource
    $timeout.CancelAfter(30000)
    $response = $null
    $source = $null
    $destinationStream = $null
    try {
        $response = $client.GetAsync($Address, [Net.Http.HttpCompletionOption]::ResponseHeadersRead, $timeout.Token).GetAwaiter().GetResult()
        $null = $response.EnsureSuccessStatusCode()
        $final = $response.RequestMessage.RequestUri
        if ($final.Scheme -ne 'https' -or ($final.Host -notin @('github.com', 'api.github.com') -and -not $final.Host.EndsWith('.githubusercontent.com'))) {
            throw 'Unexpected update redirect origin'
        }
        if ($response.Content.Headers.ContentLength -gt $MaximumBytes) { throw 'Update response is too large' }
        $source = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
        $destinationStream = [IO.File]::Create($Destination)
        $buffer = New-Object byte[] 16384
        $total = 0L
        while (($count = $source.ReadAsync($buffer, 0, $buffer.Length, $timeout.Token).GetAwaiter().GetResult()) -gt 0) {
            $total += $count
            if ($total -gt $MaximumBytes) { throw 'Update response is too large' }
            $destinationStream.Write($buffer, 0, $count)
        }
    } finally {
        if ($destinationStream) { $destinationStream.Dispose() }
        if ($source) { $source.Dispose() }
        if ($response) { $response.Dispose() }
        $timeout.Dispose()
        $client.Dispose()
    }
}

function Assert-Descriptor($Descriptor) {
    if ($Descriptor.format -ne 1 -or $Descriptor.id -ne 'hongguo' -or $Descriptor.api -ne 1 -or $Descriptor.repository -ne $script:Settings.repository) {
        throw 'Invalid module update identity'
    }
    $null = Get-ModuleVersion $Descriptor.version
    $tag = 'v' + $Descriptor.version
    $filename = 'hongguo-' + $Descriptor.version + '-module-only.zip'
    $expected = 'https://github.com/' + $script:Settings.repository + '/releases/download/' + $tag + '/' + $filename
    if ($Descriptor.tag -ne $tag -or $Descriptor.url -cne $expected) { throw 'Unexpected module update URL' }
    if ($Descriptor.sha256 -cnotmatch '^[0-9a-f]{64}$' -or [long]$Descriptor.size -le 0 -or [long]$Descriptor.size -gt 2097152) {
        throw 'Invalid module package digest or size'
    }
    $expectedFiles = @('manifest.json', 'main.js', 'LICENSE', ([string][char]0x4f7f + [char]0x7528 + [char]0x8bf4 + [char]0x660e + '.md'))
    $actualFiles = @($Descriptor.files.PSObject.Properties.Name)
    if ($actualFiles.Count -ne $expectedFiles.Count) { throw 'Unexpected files in update descriptor' }
    foreach ($name in $expectedFiles) {
        if ($actualFiles -cnotcontains $name -or $Descriptor.files.PSObject.Properties[$name].Value -cnotmatch '^[0-9a-f]{64}$') {
            throw 'Invalid module file digest'
        }
    }
}

function Read-ModulePackage([string]$Path, $Descriptor) {
    Assert-Descriptor $Descriptor
    if ((Get-Item -LiteralPath $Path).Length -ne [long]$Descriptor.size) { throw 'Module package size mismatch' }
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Descriptor.sha256) {
        throw 'Module package SHA-256 mismatch'
    }
    $archive = [IO.Compression.ZipFile]::OpenRead($Path)
    $contents = @{}
    try {
        if ($archive.Entries.Count -ne 4) { throw 'Unexpected ZIP members' }
        foreach ($entry in $archive.Entries) {
            if ($contents.ContainsKey($entry.FullName) -or $entry.FullName -cne $entry.Name -or $entry.Length -gt 2097152) {
                throw 'Invalid module ZIP member'
            }
            $property = $Descriptor.files.PSObject.Properties[$entry.FullName]
            if (-not $property -or $property.Name -cne $entry.FullName) { throw 'Unexpected module ZIP member' }
            $stream = $entry.Open()
            $memory = New-Object IO.MemoryStream
            try {
                $buffer = New-Object byte[] 16384
                while (($count = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
                    if ($memory.Length + $count -gt 2097152) { throw 'Uncompressed module file is too large' }
                    $memory.Write($buffer, 0, $count)
                }
                $bytes = $memory.ToArray()
            } finally {
                $memory.Dispose()
                $stream.Dispose()
            }
            $sha = [Security.Cryptography.SHA256]::Create()
            try { $digest = ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
            if ($digest -cne $property.Value) { throw 'Module file SHA-256 mismatch' }
            $contents[$entry.FullName] = $bytes
        }
    } finally { $archive.Dispose() }
    $decoder = New-Object Text.UTF8Encoding($false, $true)
    $manifest = $decoder.GetString($contents['manifest.json']) | ConvertFrom-Json
    if ($manifest.id -ne 'hongguo' -or $manifest.version -ne $Descriptor.version -or $manifest.api -ne 1) {
        throw 'Module manifest does not match update descriptor'
    }
    return $contents
}

function Get-PendingUpdate {
    $descriptorPath = Join-Path $script:Settings.stateDirectory 'pending\latest.json'
    $packagePath = Join-Path $script:Settings.stateDirectory 'pending\package.zip'
    if (-not (Test-Path -LiteralPath $descriptorPath) -or -not (Test-Path -LiteralPath $packagePath)) { return $null }
    $descriptor = Get-Content -LiteralPath $descriptorPath -Encoding UTF8 -Raw | ConvertFrom-Json
    Assert-Descriptor $descriptor
    return $descriptor
}

function Receive-Update {
    $pendingDirectory = Join-Path $script:Settings.stateDirectory 'pending'
    $null = New-Item -ItemType Directory -Path $pendingDirectory -Force
    $downloadInfo = Join-Path $pendingDirectory 'download.json'
    $repository = $script:Settings.repository
    try {
        Get-PublicFile ('https://github.com/' + $repository + '/releases/latest/download/latest.json') $downloadInfo 131072
    } catch {
        Write-UpdateLog 'Primary release endpoint unavailable; checking the GitHub API.'
        $apiPath = Join-Path $pendingDirectory 'release.json'
        Get-PublicFile ('https://api.github.com/repos/' + $repository + '/releases/latest') $apiPath 262144
        $release = Get-Content -LiteralPath $apiPath -Encoding UTF8 -Raw | ConvertFrom-Json
        $asset = @($release.assets | Where-Object { $_.name -eq 'latest.json' })
        if ($asset.Count -ne 1 -or -not $asset[0].browser_download_url.StartsWith('https://github.com/' + $repository + '/releases/download/')) {
            throw 'Release has no valid update descriptor'
        }
        Get-PublicFile $asset[0].browser_download_url $downloadInfo 131072
    }
    $descriptor = Get-Content -LiteralPath $downloadInfo -Encoding UTF8 -Raw | ConvertFrom-Json
    Assert-Descriptor $descriptor
    $installed = Get-InstalledManifest
    if ((Get-ModuleVersion $descriptor.version) -le (Get-ModuleVersion $installed.version)) {
        Write-UpdateLog ('Up to date: ' + $installed.version)
        return
    }
    $pending = Get-PendingUpdate
    $packagePath = Join-Path $pendingDirectory 'package.zip'
    if ($pending -and $pending.sha256 -eq $descriptor.sha256) {
        $null = Read-ModulePackage $packagePath $descriptor
        return
    }
    $downloadPackage = Join-Path $pendingDirectory 'download.zip'
    Get-PublicFile $descriptor.url $downloadPackage 2097152
    $null = Read-ModulePackage $downloadPackage $descriptor
    Move-Item -LiteralPath $downloadPackage -Destination $packagePath -Force
    Write-JsonFile (Join-Path $pendingDirectory 'latest.json') $descriptor
    Write-UpdateLog ('Verified update downloaded: ' + $descriptor.version)
}

function Assert-ModuleSibling([string]$Path, [string]$Prefix) {
    $parent = [IO.Path]::GetDirectoryName($script:Settings.moduleDirectory)
    $resolved = [IO.Path]::GetFullPath($Path)
    if (-not [string]::Equals([IO.Path]::GetDirectoryName($resolved), $parent, [StringComparison]::OrdinalIgnoreCase) -or -not [IO.Path]::GetFileName($resolved).StartsWith($Prefix)) {
        throw 'Module transaction path is outside the configured directory'
    }
}

function Install-PendingUpdate {
    $pending = Get-PendingUpdate
    if (-not $pending) { return }
    $current = Get-InstalledManifest
    if ((Get-ModuleVersion $pending.version) -le (Get-ModuleVersion $current.version)) { return }
    if ($CheckOnly) {
        Write-UpdateLog ('Update ready: ' + $pending.version + '; check-only mode.')
        return
    }
    if (Test-ApplicationRunning) {
        Write-UpdateLog ('Update ready: ' + $pending.version + '; waiting for the application to exit.')
        return
    }
    $contents = Read-ModulePackage (Join-Path $script:Settings.stateDirectory 'pending\package.zip') $pending
    $parent = [IO.Path]::GetDirectoryName($script:Settings.moduleDirectory)
    $stage = Join-Path $parent ('.hongguo-stage-' + [guid]::NewGuid().ToString('N'))
    $backup = Join-Path $parent ('.hongguo-backup-' + $current.version + '-' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
    Assert-ModuleSibling $stage '.hongguo-stage-'
    Assert-ModuleSibling $backup '.hongguo-backup-'
    $null = New-Item -ItemType Directory -Path $stage
    try {
        foreach ($item in @(Get-ChildItem -LiteralPath $script:Settings.moduleDirectory -Force)) {
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Module contains a reparse point; update was not applied' }
            Copy-Item -LiteralPath $item.FullName -Destination $stage -Recurse -Force
        }
        foreach ($name in $contents.Keys) { [IO.File]::WriteAllBytes((Join-Path $stage $name), $contents[$name]) }
        if (Test-ApplicationRunning) {
            Write-UpdateLog 'Application started during preparation; update deferred.'
            return
        }
        Write-JsonFile (Join-Path $script:Settings.stateDirectory 'transaction.json') @{module=$script:Settings.moduleDirectory;stage=$stage;backup=$backup;version=$pending.version}
        [IO.Directory]::Move($script:Settings.moduleDirectory, $backup)
        try {
            [IO.Directory]::Move($stage, $script:Settings.moduleDirectory)
        } catch {
            [IO.Directory]::Move($backup, $script:Settings.moduleDirectory)
            throw
        }
        Write-JsonFile (Join-Path $script:Settings.stateDirectory 'last-update.json') @{version=$pending.version;previousVersion=$current.version;backup=$backup;installedAt=(Get-Date -Format o)}
        Write-UpdateLog ('Installed ' + $pending.version + '; previous module saved at ' + $backup)
    } finally {
        if (Test-Path -LiteralPath $stage) {
            Assert-ModuleSibling $stage '.hongguo-stage-'
            Remove-Item -LiteralPath $stage -Recurse -Force
        }
    }
}

function Repair-RecommendationCache {
    if ($CheckOnly -or (Test-ApplicationRunning)) { return }
    $installed = Get-InstalledManifest
    if ((Get-ModuleVersion $installed.version) -lt [version]'1.0.16') { return }
    $cachePath = $script:Settings.catalogCachePath
    if (-not $cachePath) {
        $standardModule = Join-Path $env:APPDATA 'com.yingshib.xg\modules\hongguo'
        if (-not [string]::Equals($script:Settings.moduleDirectory, $standardModule, [StringComparison]::OrdinalIgnoreCase)) { return }
        $cachePath = Join-Path $env:LOCALAPPDATA 'com.yingshib.xg\catalogs.json'
    }
    if (-not (Test-Path -LiteralPath $cachePath -PathType Leaf)) { return }
    if ((Get-Item -LiteralPath $cachePath).Length -gt 33554432) { throw 'Recommendation cache is too large to migrate' }
    $before = (Get-FileHash -LiteralPath $cachePath -Algorithm SHA256).Hash
    $cache = Get-Content -LiteralPath $cachePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cache.version -notin @(2, 3) -or -not $cache.catalogs) { return }
    $keys = @()
    foreach ($property in @($cache.catalogs.PSObject.Properties)) {
        if (-not $property.Name.StartsWith('hongguo|recommendation:')) { continue }
        $missingBadge = @($property.Value | Where-Object { -not $_.badge })
        $wideSeasonBadge = @()
        if ((Get-ModuleVersion $installed.version) -ge [version]'1.0.17') {
            $wideSeasonBadge = @($property.Value | Where-Object { $_.badge -match '^\u7b2c[0-9]+[\u5b63\u90e8]\s*\u00b7' })
        }
        if ($missingBadge.Count -gt 0 -or $wideSeasonBadge.Count -gt 0) { $keys += $property.Name }
    }
    if ($keys.Count -eq 0) { return }
    foreach ($key in $keys) {
        $cache.catalogs.PSObject.Properties.Remove($key)
        if ($cache.states) { $cache.states.PSObject.Properties.Remove($key) }
        if ($cache.recommendations) { $cache.recommendations.PSObject.Properties.Remove($key) }
    }
    if ((Test-ApplicationRunning) -or (Get-FileHash -LiteralPath $cachePath -Algorithm SHA256).Hash -ne $before) {
        Write-UpdateLog 'Recommendation cache changed during preparation; refresh deferred.'
        return
    }
    $backups = Join-Path $script:Settings.stateDirectory 'catalog-backups'
    $null = New-Item -ItemType Directory -Path $backups -Force
    $backup = Join-Path $backups ('catalogs-' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '.json')
    Copy-Item -LiteralPath $cachePath -Destination $backup
    Write-JsonFile $cachePath $cache
    Write-UpdateLog ('Refreshed ' + $keys.Count + ' stale hongguo recommendation list(s); cache backup: ' + $backup)
}

try {
    $script:Settings = Get-Content -LiteralPath $Config -Encoding UTF8 -Raw | ConvertFrom-Json
    if ($script:Settings.repository -notmatch '^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$') { throw 'Invalid GitHub repository configuration' }
    $script:Settings.moduleDirectory = [IO.Path]::GetFullPath($script:Settings.moduleDirectory).TrimEnd('\')
    $script:Settings.stateDirectory = [IO.Path]::GetFullPath($script:Settings.stateDirectory).TrimEnd('\')
    if ([IO.Path]::GetFileName($script:Settings.moduleDirectory) -ne 'hongguo') { throw 'Unexpected module directory name' }
    if (-not (Test-Path -LiteralPath $script:Settings.applicationPath -PathType Leaf)) { throw 'Configured application does not exist' }
    $null = New-Item -ItemType Directory -Path $script:Settings.stateDirectory -Force
    $script:LogFile = Join-Path $script:Settings.stateDirectory 'updater.log'
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $identity = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($script:Settings.moduleDirectory.ToLowerInvariant())))).Replace('-', '').Substring(0, 16) } finally { $sha.Dispose() }
    $script:Mutex = New-Object Threading.Mutex($false, ('Local\HongguoModuleUpdate-' + $identity))
    try { $script:OwnsMutex = $script:Mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $script:OwnsMutex = $true }
    if ($script:OwnsMutex) {
        $transactionPath = Join-Path $script:Settings.stateDirectory 'transaction.json'
        if (-not (Test-Path -LiteralPath $script:Settings.moduleDirectory) -and (Test-Path -LiteralPath $transactionPath)) {
            $transaction = Get-Content -LiteralPath $transactionPath -Encoding UTF8 -Raw | ConvertFrom-Json
            Assert-ModuleSibling $transaction.backup '.hongguo-backup-'
            if ($transaction.module -eq $script:Settings.moduleDirectory -and (Test-Path -LiteralPath $transaction.backup)) {
                [IO.Directory]::Move($transaction.backup, $script:Settings.moduleDirectory)
                Write-UpdateLog 'Recovered the previous module after an interrupted installation.'
            }
        }
        $null = Get-InstalledManifest
        Repair-RecommendationCache
        if (-not $SkipNetwork) { Receive-Update }
        Install-PendingUpdate
        Repair-RecommendationCache
    }
} catch {
    $script:ExitCode = 1
    Write-UpdateLog ('Update deferred: ' + $_.Exception.Message)
    if (-not $Launch) { Write-Error $_ -ErrorAction Continue }
} finally {
    if ($script:OwnsMutex) { $script:Mutex.ReleaseMutex() }
    if ($script:Mutex) { $script:Mutex.Dispose() }
    if ($Launch -and $script:Settings -and (Test-Path -LiteralPath $script:Settings.applicationPath -PathType Leaf)) {
        Start-Process -FilePath $script:Settings.applicationPath -WorkingDirectory ([IO.Path]::GetDirectoryName($script:Settings.applicationPath))
    }
}
exit $script:ExitCode
