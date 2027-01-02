[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$TestAssemblyPath,
    [Parameter(Mandatory = $true)]
    [string]$OutputPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($env:GITHUB_ACTIONS -ne 'true' -or [string]::IsNullOrWhiteSpace($env:GITHUB_RUN_ID)) {
    throw 'AION_WINDOWS_SERVICE_SMOKE_REQUIRES_GITHUB_HOSTED_RUNNER'
}
if (-not [Environment]::OSVersion.Platform.Equals([PlatformID]::Win32NT)) {
    throw 'AION_WINDOWS_SERVICE_SMOKE_REQUIRES_WINDOWS'
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'AION_WINDOWS_SERVICE_SMOKE_ADMINISTRATOR_UNAVAILABLE'
}

$assembly = (Resolve-Path -LiteralPath $TestAssemblyPath -ErrorAction Stop).Path
$dotnet = (Get-Command dotnet.exe -CommandType Application -ErrorAction Stop).Source
$runnerSid = $identity.User.Value
$serviceSid = 'S-1-5-19'
$runAttempt = $env:GITHUB_RUN_ATTEMPT
if ([string]::IsNullOrWhiteSpace($runAttempt)) { $runAttempt = '1' }
$runId = ($env:GITHUB_RUN_ID + '-' + $runAttempt) -replace '[^A-Za-z0-9-]', ''
$serviceName = 'AIONQ-' + [Guid]::NewGuid().ToString('N').Substring(0, 16)
$pipeName = 'aion-q-' + $serviceName
$runnerTemp = [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\')
$runRoot = [IO.Path]::GetFullPath((Join-Path $runnerTemp ('aion-v02-q-' + $runId + '-' + [Guid]::NewGuid().ToString('N'))))
$testScopeDriveRoot = [IO.Path]::GetPathRoot($runRoot)
$testScopeFileSystem = [IO.DriveInfo]::new($testScopeDriveRoot).DriveFormat
$tempPrefix = $runnerTemp + [IO.Path]::DirectorySeparatorChar
if ((-not $runRoot.StartsWith($tempPrefix, [StringComparison]::OrdinalIgnoreCase)) -or (-not ([IO.Path]::GetFileName($runRoot).StartsWith('aion-v02-q-', [StringComparison]::Ordinal)))) {
    throw 'AION_WINDOWS_SERVICE_SMOKE_TEMP_SCOPE_INVALID'
}
$deniedRoot = Join-Path $runRoot 'runner-only'
$serviceWriteRoot = Join-Path $runRoot 'service-owned'
$deniedFile = Join-Path $deniedRoot 'private-probe.txt'
$serviceWriteFile = Join-Path $serviceWriteRoot 'service-probe.txt'
$serviceCreated = $false
$serviceDeleted = $false
$hardTerminated = $false
$stage = 'prepare'
$failureCode = $null

$report = [ordered]@{
    schemaVersion = 1
    qualificationClass = 'GENERIC_WINDOWS_SERVER_CAPABILITY_SMOKE'
    runnerImage = 'windows-2025'
    sourceCommit = $env:GITHUB_SHA
    serviceCreate = 'NOT_RUN'
    serviceStart = 'NOT_RUN'
    namedPipeRoundTrip = 'NOT_RUN'
    authenticatedClientIdentity = 'NOT_RUN'
    restrictedServiceToken = 'NOT_RUN'
    serviceSidType = 'NOT_RUN'
    testScopeFileSystem = $testScopeFileSystem
    filesystemAclDeniedRead = 'NOT_RUN'
    filesystemAclAuthorizedWrite = 'NOT_RUN'
    ntfsAclEnforcement = 'NOT_RUN'
    jobObjectContainment = 'NOT_RUN'
    ownedServiceHardTermination = 'NOT_RUN'
    serviceRestart = 'NOT_RUN'
    serviceStop = 'NOT_RUN'
    serviceDelete = 'NOT_RUN'
    nativeSqlite = 'NOT_RUN'
    cleanup = 'NOT_RUN'
    failureStage = $null
    failureCode = $null
}

function Invoke-Sc {
    param([Parameter(Mandatory = $true)][string[]]$Arguments)
    & sc.exe @Arguments | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw ('AION_SCM_COMMAND_FAILED_' + $Arguments[0].ToUpperInvariant() + '_' + $LASTEXITCODE)
    }
}

function Wait-ServiceState {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][string]$State,
        [int]$Seconds = 30
    )
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    do {
        $service = Get-CimInstance -ClassName Win32_Service -Filter ("Name='" + $Name.Replace("'", "''") + "'") -ErrorAction SilentlyContinue
        if ($null -eq $service) { return $null }
        if ($service.State -eq $State) { return $service }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    throw ('AION_SCM_STATE_TIMEOUT_' + $State.ToUpperInvariant())
}

function Invoke-AuthenticatedPipeProbe {
    param([Parameter(Mandatory = $true)][string]$Name)
    $challenge = [Guid]::NewGuid().ToString('N')
    $output = (& $dotnet $assembly 'qualification-client' $pipeName $Name $challenge 2>&1 | Out-String).Trim()
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) { throw 'AION_QUALIFICATION_PIPE_CLIENT_FAILED' }
    $result = $output | ConvertFrom-Json -ErrorAction Stop
    if ((-not $result.serviceIdMatches) -or (-not $result.challengeMatches) -or (-not $result.callerIdentityMatches) -or (-not $result.serviceIdentityMatches) -or (-not $result.tokenRestricted) -or (-not $result.aclProbeRejected) -or (-not $result.serviceWriteProbeCreated) -or ($result.processId -le 0)) {
        throw 'AION_QUALIFICATION_PIPE_EVIDENCE_MISMATCH'
    }
    return $result
}

try {
    $stage = 'verify-job-object-capability'
    if ($env:AION_JOB_OBJECT_CONTAINMENT -ne 'PASS') {
        throw 'AION_QUALIFICATION_JOB_OBJECT_EVIDENCE_MISSING'
    }
    $report.jobObjectContainment = 'PASS'

    $stage = 'prepare-synthetic-scopes'
    New-Item -ItemType Directory -Path $deniedRoot, $serviceWriteRoot -Force | Out-Null
    $runnerAce = '*' + $runnerSid + ':(OI)(CI)F'
    $systemAce = '*S-1-5-18:(OI)(CI)F'
    $administratorsAce = '*S-1-5-32-544:(OI)(CI)F'
    $localServiceAce = '*S-1-5-19:(OI)(CI)M'
    & icacls.exe $deniedRoot '/inheritance:r' '/grant:r' $runnerAce $systemAce $administratorsAce | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'AION_NTFS_DENY_SCOPE_ACL_SETUP_FAILED' }
    & icacls.exe $serviceWriteRoot '/inheritance:r' '/grant:r' $runnerAce $systemAce $administratorsAce $localServiceAce | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'AION_NTFS_SERVICE_SCOPE_ACL_SETUP_FAILED' }
    Set-Content -LiteralPath $deniedFile -Value 'synthetic-access-control-probe' -NoNewline -Encoding ascii
    if (-not (Test-Path -LiteralPath $assembly -PathType Leaf)) { throw 'AION_QUALIFICATION_TEST_ASSEMBLY_MISSING' }

    $stage = 'grant-test-runtime-read'
    $runtimeDirectory = Split-Path -Parent $assembly
    & icacls.exe $runtimeDirectory '/grant' '*S-1-5-19:(OI)(CI)RX' '/T' '/C' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'AION_QUALIFICATION_RUNTIME_READ_ACL_FAILED' }

    $stage = 'create-isolated-service'
    $binPath = '"' + $dotnet + '" "' + $assembly + '" qualification-service "' + $serviceName + '" "' + $pipeName + '" "' + $deniedFile + '" "' + $serviceWriteFile + '"'
    Invoke-Sc @('create', $serviceName, 'binPath=', $binPath, 'start=', 'demand', 'obj=', 'NT AUTHORITY\LocalService')
    $serviceCreated = $true
    $report.serviceCreate = 'PASS'

    $stage = 'configure-restricted-service-sid'
    Invoke-Sc @('sidtype', $serviceName, 'restricted')
    $serviceSidTypeText = (& sc.exe qsidtype $serviceName 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0 -or $serviceSidTypeText -notmatch 'SERVICE_SID_TYPE:\s*RESTRICTED') {
        throw 'AION_QUALIFICATION_SERVICE_SID_TYPE_MISMATCH'
    }
    $serviceAccount = [Security.Principal.NTAccount]::new(('NT SERVICE\' + $serviceName))
    $serviceSid = $serviceAccount.Translate([Security.Principal.SecurityIdentifier]).Value
    if ($serviceSid -notmatch '^S-1-5-80-(\d+-){4}\d+$') {
        throw 'AION_QUALIFICATION_SERVICE_SID_INVALID'
    }
    & icacls.exe $runtimeDirectory '/grant' ('*' + $serviceSid + ':(OI)(CI)RX') '/T' '/C' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'AION_QUALIFICATION_SERVICE_RUNTIME_SID_ACL_FAILED' }
    & icacls.exe $serviceWriteRoot '/grant:r' ('*' + $serviceSid + ':(OI)(CI)M') | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'AION_QUALIFICATION_SERVICE_SID_ACL_FAILED' }
    $report.serviceSidType = 'PASS'

    $created = Get-CimInstance -ClassName Win32_Service -Filter ("Name='" + $serviceName + "'") -ErrorAction Stop
    if ($created.StartName -notmatch 'LocalService$' -or $created.PathName -notlike ('*' + $assembly + '*')) {
        throw 'AION_QUALIFICATION_SERVICE_CONFIGURATION_MISMATCH'
    }

    $stage = 'start-service'
    Invoke-Sc @('start', $serviceName)
    $service = Wait-ServiceState -Name $serviceName -State 'Running'
    if ($null -eq $service -or $service.ProcessId -le 0) { throw 'AION_QUALIFICATION_SERVICE_PROCESS_UNAVAILABLE' }
    $report.serviceStart = 'PASS'

    $stage = 'authenticate-service-pipe'
    $firstProbe = Invoke-AuthenticatedPipeProbe -Name $serviceName
    $report.namedPipeRoundTrip = 'PASS'
    $report.authenticatedClientIdentity = 'PASS'
    $report.restrictedServiceToken = if ($firstProbe.tokenRestricted) { 'PASS' } else { 'FAIL' }
    $report.filesystemAclDeniedRead = if ($firstProbe.aclProbeRejected) { 'PASS' } else { 'FAIL' }
    $report.filesystemAclAuthorizedWrite = if ($firstProbe.serviceWriteProbeCreated) { 'PASS' } else { 'FAIL' }
    $report.ntfsAclEnforcement = if ($testScopeFileSystem -eq 'NTFS') { if ($firstProbe.aclProbeRejected -and $firstProbe.serviceWriteProbeCreated) { 'PASS' } else { 'FAIL' } } else { 'UNSUPPORTED' }
    $report.servicePid = $service.ProcessId

    $stage = 'hard-terminate-owned-service'
    $process = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId=' + [uint32]$service.ProcessId) -ErrorAction Stop
    if (($process.CommandLine -notlike ('*' + $assembly + '*')) -or ($process.CommandLine -notlike ('*' + $serviceName + '*'))) {
        throw 'AION_QUALIFICATION_SERVICE_PROCESS_OWNERSHIP_MISMATCH'
    }
    Stop-Process -Id $service.ProcessId -Force -ErrorAction Stop
    $hardTerminated = $true
    $null = Wait-ServiceState -Name $serviceName -State 'Stopped'
    $report.ownedServiceHardTermination = 'PASS'

    $stage = 'restart-service'
    Invoke-Sc @('start', $serviceName)
    $restarted = Wait-ServiceState -Name $serviceName -State 'Running'
    if ($null -eq $restarted -or $restarted.ProcessId -le 0 -or $restarted.ProcessId -eq $service.ProcessId) {
        throw 'AION_QUALIFICATION_SERVICE_RESTART_IDENTITY_INVALID'
    }
    $secondProbe = Invoke-AuthenticatedPipeProbe -Name $serviceName
    if (-not $secondProbe.callerIdentityMatches -or -not $secondProbe.challengeMatches) {
        throw 'AION_QUALIFICATION_SERVICE_RESTART_PIPE_INVALID'
    }
    $report.serviceRestart = 'PASS'
    $report.restartedServicePid = $restarted.ProcessId

    $stage = 'stop-service'
    Invoke-Sc @('stop', $serviceName)
    $null = Wait-ServiceState -Name $serviceName -State 'Stopped'
    $report.serviceStop = 'PASS'

    $stage = 'delete-service'
    Invoke-Sc @('delete', $serviceName)
    $serviceDeleted = $true
    $report.serviceDelete = 'PASS'
}
catch {
    $failureCode = if ($_.Exception.Message -match '^AION_[A-Z0-9_-]+$') { $_.Exception.Message } else { 'AION_WINDOWS_QUALIFICATION_SMOKE_UNEXPECTED_FAILURE' }
    $report.failureStage = $stage
    $report.failureCode = $failureCode
}
finally {
    if ($serviceCreated -and -not $serviceDeleted) {
        try {
            $service = Get-CimInstance -ClassName Win32_Service -Filter ("Name='" + $serviceName + "'") -ErrorAction SilentlyContinue
            if (($null -ne $service) -and ($service.PathName -like ('*' + $assembly + '*')) -and ($service.PathName -like ('*' + $serviceName + '*'))) {
                if ($service.State -ne 'Stopped') {
                    & sc.exe stop $serviceName | Out-Null
                    $null = Wait-ServiceState -Name $serviceName -State 'Stopped' -Seconds 30
                }
                & sc.exe delete $serviceName | Out-Null
                $serviceDeleted = ($LASTEXITCODE -eq 0)
            }
        }
        catch {
            $report.cleanup = 'FAIL'
        }
    }

    if ($serviceDeleted -and $report.cleanup -ne 'FAIL') { $report.cleanup = 'PASS' }
    if (-not $serviceCreated -and $report.cleanup -ne 'FAIL') { $report.cleanup = 'NOT_REQUIRED' }
    $report.serviceDelete = if ($serviceDeleted) { 'PASS' } else { $report.serviceDelete }

    try {
        $resolvedRunRoot = [IO.Path]::GetFullPath($runRoot)
        if (($resolvedRunRoot.StartsWith($tempPrefix, [StringComparison]::OrdinalIgnoreCase)) -and ([IO.Path]::GetFileName($resolvedRunRoot).StartsWith('aion-v02-q-', [StringComparison]::Ordinal))) {
            Remove-Item -LiteralPath $resolvedRunRoot -Recurse -Force -ErrorAction Stop
        }
    }
    catch { $report.cleanup = 'FAIL' }

    $report.hardTerminationWasOwned = $hardTerminated
    $json = $report | ConvertTo-Json -Depth 8
    $outputDirectory = Split-Path -Parent $OutputPath
    if (-not (Test-Path -LiteralPath $outputDirectory -PathType Container)) {
        New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null
    }
    Set-Content -LiteralPath $OutputPath -Value $json -Encoding utf8
    Write-Output $json
}

if ($null -ne $failureCode) {
    throw $failureCode
}
