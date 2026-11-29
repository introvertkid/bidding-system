
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet(
        "redis-stop",
        "redis-pause",
        "redis-restart",
        "backend-stop",
        "backend-restart",
        "backend-kill"
    )]
    [string]$Fault,

    [ValidateRange(0, 3600)]
    [int]$DelaySeconds = 0,

    [ValidateRange(1, 600)]
    [int]$DurationSeconds = 10,

    [ValidateRange(1, 100)]
    [int]$Run = 1,

    [ValidatePattern('^[a-zA-Z0-9_-]+$')]
    [string]$Scenario = "smoke"
)

$ErrorActionPreference = "Stop"

$Project = "bidding-eval"
$EvalDir = Split-Path -Parent $PSScriptRoot

$Compose = Join-Path `
    $EvalDir "docker-compose.eval.yml"

$RawDir = Join-Path `
    $EvalDir "results/raw"

$Timestamp = Get-Date -Format "yyyyMMdd-HHmmss"

$OutputFile = Join-Path $RawDir `
    "$Scenario-run$Run-$Fault-$Timestamp.jsonl"

New-Item -ItemType Directory `
    -Force `
    -Path $RawDir | Out-Null

function Write-Event {
    param(
        [string]$Event,
        [string]$Message
    )

    $Record = [ordered]@{
        timestamp = [DateTime]::UtcNow.ToString("o")
        scenario = $Scenario
        run = $Run
        fault = $Fault
        event = $Event
        message = $Message
    }

    $Record |
        ConvertTo-Json -Compress |
        Add-Content -Path $OutputFile -Encoding UTF8

    Write-Host "[$Event] $Message"
}

function Invoke-Compose {
    param([string[]]$Arguments)

    & docker compose `
        -p $Project `
        -f $Compose `
        @Arguments

    if ($LASTEXITCODE -ne 0) {
        throw (
            "Docker command failed: " +
            ($Arguments -join " ")
        )
    }
}

function Wait-Backend {
    param([int]$TimeoutSeconds = 60)

    $Watch = [System.Diagnostics.Stopwatch]::StartNew()

    while ($Watch.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
        try {
            $Response = Invoke-WebRequest `
                -Uri "http://127.0.0.1:13300/api/v1/auctions" `
                -UseBasicParsing `
                -TimeoutSec 3 `
                -ErrorAction Stop

            if ($Response.StatusCode -eq 200) {
                return [Math]::Round(
                    $Watch.Elapsed.TotalMilliseconds,
                    2
                )
            }
        }
        catch {
            # Backend is not ready yet.
        }

        Start-Sleep -Milliseconds 500
    }

    throw "Backend recovery timeout"
}

function Wait-Redis {
    param([int]$TimeoutSeconds = 30)

    $Watch = [System.Diagnostics.Stopwatch]::StartNew()

    while ($Watch.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
        $Result = & docker compose `
            -p $Project `
            -f $Compose `
            exec -T redis redis-cli ping 2>$null

        if (
            $LASTEXITCODE -eq 0 -and
            "$Result".Trim() -eq "PONG"
        ) {
            return [Math]::Round(
                $Watch.Elapsed.TotalMilliseconds,
                2
            )
        }

        Start-Sleep -Milliseconds 500
    }

    throw "Redis recovery timeout"
}

function Invoke-TimedFault {
    param(
        [string[]]$InjectArguments,
        [string[]]$RestoreArguments
    )

    $Injected = $false

    try {
        Write-Event `
            -Event "injection_started" `
            -Message ($InjectArguments -join " ")

        $Injected = $true

        Invoke-Compose `
            -Arguments $InjectArguments

        Write-Event `
            -Event "fault_active" `
            -Message "Fault is active"

        Start-Sleep -Seconds $DurationSeconds
    }
    finally {
        if ($Injected) {
            Write-Event `
                -Event "recovery_started" `
                -Message ($RestoreArguments -join " ")

            Invoke-Compose `
                -Arguments $RestoreArguments

            Write-Event `
                -Event "container_restored" `
                -Message "Restore command completed"
        }
    }
}

Write-Host "=== FAULT INJECTION ==="
Write-Host "Project: $Project"
Write-Host "Fault: $Fault"
Write-Host "Scenario: $Scenario"
Write-Host "Run: $Run"
Write-Host "Delay: $DelaySeconds seconds"
Write-Host "Duration: $DurationSeconds seconds"
Write-Host "Output: $OutputFile"
Write-Host ""

try {
    Write-Event `
        -Event "experiment_started" `
        -Message "Fault injection experiment started"

    Invoke-Compose -Arguments @("ps")

    $null = Wait-Redis
    $null = Wait-Backend

    Write-Event `
        -Event "baseline_ready" `
        -Message "Redis and backend are available"

    if ($DelaySeconds -gt 0) {
        Write-Event `
            -Event "waiting" `
            -Message "Waiting $DelaySeconds seconds"

        Start-Sleep -Seconds $DelaySeconds
    }

    switch ($Fault) {

        "redis-stop" {
            Invoke-TimedFault `
                -InjectArguments @(
                    "stop", "redis"
                ) `
                -RestoreArguments @(
                    "start", "redis"
                )
        }

        "redis-pause" {
            Invoke-TimedFault `
                -InjectArguments @(
                    "pause", "redis"
                ) `
                -RestoreArguments @(
                    "unpause", "redis"
                )
        }

        "redis-restart" {
            Write-Event `
                -Event "injection_started" `
                -Message "Restarting Redis"

            Invoke-Compose `
                -Arguments @("restart", "redis")

            Write-Event `
                -Event "container_restored" `
                -Message "Redis restart completed"
        }

        "backend-stop" {
            Invoke-TimedFault `
                -InjectArguments @(
                    "stop", "backend"
                ) `
                -RestoreArguments @(
                    "start", "backend"
                )
        }

        "backend-restart" {
            Write-Event `
                -Event "injection_started" `
                -Message "Restarting backend"

            Invoke-Compose `
                -Arguments @("restart", "backend")

            Write-Event `
                -Event "container_restored" `
                -Message "Backend restart completed"
        }

        "backend-kill" {
            Invoke-TimedFault `
                -InjectArguments @(
                    "kill", "-s", "SIGKILL", "backend"
                ) `
                -RestoreArguments @(
                    "start", "backend"
                )
        }
    }

    $RedisProbeMs = Wait-Redis
    $BackendProbeMs = Wait-Backend

    Write-Event `
        -Event "redis_ready" `
        -Message "Redis probe: $RedisProbeMs ms"

    Write-Event `
        -Event "backend_ready" `
        -Message "Backend probe: $BackendProbeMs ms"

    Write-Event `
        -Event "experiment_completed" `
        -Message "Fault injection completed"

    Write-Host ""
    Write-Host "=== FAULT TEST COMPLETED ===" `
        -ForegroundColor Green

    Write-Host "Saved to: $OutputFile"
}
catch {
    Write-Event `
        -Event "experiment_failed" `
        -Message $_.Exception.Message

    exit 1
}
