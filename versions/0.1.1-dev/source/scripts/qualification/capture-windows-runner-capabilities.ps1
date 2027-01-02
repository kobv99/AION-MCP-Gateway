[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$OutputPath
)

$ErrorActionPreference = 'Stop'

if (-not $env:GITHUB_ACTIONS -or $env:GITHUB_ACTIONS -ne 'true') {
    throw 'AION_QUALIFICATION_RUNNER_CONTEXT_REQUIRED'
}

$workspace = $env:GITHUB_WORKSPACE
$runnerTemp = $env:RUNNER_TEMP
if ([string]::IsNullOrWhiteSpace($workspace) -or [string]::IsNullOrWhiteSpace($runnerTemp)) {
    throw 'AION_QUALIFICATION_RUNNER_PATHS_UNAVAILABLE'
}

$workspacePath = [System.IO.Path]::GetFullPath($workspace)
$runnerTempPath = [System.IO.Path]::GetFullPath($runnerTemp)
$outputFullPath = [System.IO.Path]::GetFullPath($OutputPath)
$tempPrefix = $runnerTempPath.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
if (-not $outputFullPath.StartsWith($tempPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'AION_QUALIFICATION_EVIDENCE_PATH_OUTSIDE_RUNNER_TEMP'
}

$computer = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction Stop
$operatingSystem = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [System.Security.Principal.WindowsPrincipal]::new($identity)
$isAdministrator = $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
$driveRoot = [System.IO.Path]::GetPathRoot($workspacePath)
$drive = [System.IO.DriveInfo]::new($driveRoot)

$uacEnabled = $null
try {
    $uacEnabled = [int](Get-ItemPropertyValue -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -Name 'EnableLUA' -ErrorAction Stop)
} catch {
    $uacEnabled = $null
}

$scmQuery = 'UNVERIFIED'
$scExe = Join-Path $env:SystemRoot 'System32\sc.exe'
if (Test-Path -LiteralPath $scExe -PathType Leaf) {
    & $scExe query EventLog *> $null
    if ($LASTEXITCODE -eq 0) {
        $scmQuery = 'VERIFIED'
    } elseif ($LASTEXITCODE -eq 5) {
        $scmQuery = 'UNSUPPORTED'
    }
}

$namedPipeApi = if ([System.IO.Pipes.NamedPipeServerStream]) { 'VERIFIED' } else { 'UNSUPPORTED' }
$aclApi = if ([System.Security.AccessControl.FileSystemAccessRule]) { 'VERIFIED' } else { 'UNSUPPORTED' }
$processApi = if ([System.Diagnostics.Process]) { 'VERIFIED' } else { 'UNSUPPORTED' }

$report = [ordered]@{
    schemaVersion = 1
    capturedAtUtc = [DateTime]::UtcNow.ToString('O')
    sourceCommit = if ($env:GITHUB_SHA -match '^[a-f0-9]{40}$') { $env:GITHUB_SHA } else { 'UNBOUND' }
    runner = [ordered]@{
        requestedImage = 'windows-2025'
        osCaption = [string]$operatingSystem.Caption
        osVersion = [string]$operatingSystem.Version
        osBuild = [string]$operatingSystem.BuildNumber
        architecture = [string]$operatingSystem.OSArchitecture
        processorCount = [int]$computer.NumberOfLogicalProcessors
        physicalMemoryBytes = [long]$computer.TotalPhysicalMemory
        workspaceFileSystem = [string]$drive.DriveFormat
        workspaceTotalBytes = [long]$drive.TotalSize
        workspaceAvailableBytes = [long]$drive.AvailableFreeSpace
        administratorToken = if ($isAdministrator) { 'VERIFIED' } else { 'UNSUPPORTED' }
        uacEnableLua = $uacEnabled
        serviceControlManagerQuery = $scmQuery
        serviceCreateStartStop = 'UNVERIFIED'
        authenticatedAionServicePipe = 'UNVERIFIED'
        namedPipeApi = $namedPipeApi
        restrictedProcessToken = 'UNVERIFIED'
        serviceIdentityIsolation = 'UNVERIFIED'
        filesystemAclEnforcement = 'UNVERIFIED'
        jobObjectApi = 'UNVERIFIED'
        processContainment = 'UNVERIFIED'
        hardTerminationAndServiceRestart = 'UNVERIFIED'
        sqliteNativeExecution = 'UNVERIFIED'
        networkIsolation = 'UNSUPPORTED'
        interactiveWindows11Desktop = 'UNSUPPORTED'
        freshJobVmLifecycle = 'DOCUMENTED_VERIFIED'
    }
    qualification = [ordered]@{
        jobTimeoutMinutes = 240
        artifactRetentionDays = 14
        executionClassification = 'EVIDENCE_ONLY'
        releaseQualification = 'NOT_QUALIFIED'
        productionExecutionAllowed = $false
    }
}

$parent = Split-Path -Parent $outputFullPath
[System.IO.Directory]::CreateDirectory($parent) | Out-Null
$report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $outputFullPath -Encoding utf8
Write-Output 'AION_WINDOWS_RUNNER_CAPABILITY_REPORT=WRITTEN'
Write-Output ('AION_WINDOWS_RUNNER_ADMINISTRATOR=' + $report.runner.administratorToken)
Write-Output ('AION_WINDOWS_RUNNER_FS=' + $report.runner.workspaceFileSystem)
Write-Output ('AION_WINDOWS_RUNNER_ARCH=' + $report.runner.architecture)
