
param(
    [ValidatePattern('^[a-zA-Z0-9_-]+$')]
    [string]$Scenario = "smoke",

    [ValidateRange(1, 86400)]
    [int]$DurationSeconds = 60,

    [ValidateRange(1, 3600)]
    [int]$IntervalSeconds = 5,

    [ValidateRange(1, 100)]
    [int]$Run = 1
)

$ErrorActionPreference = "Stop"

$Project = "bidding-eval"
$EvalDir = Split-Path -Parent $PSScriptRoot
$Compose = Join-Path $EvalDir "docker-compose.eval.yml"
$RawDir = Join-Path $EvalDir "results/raw"

$Timestamp = Get-Date -Format "yyyyMMdd-HHmmss"

$OutputFile = Join-Path $RawDir `
    "$Scenario-run$Run-metrics-$Timestamp.jsonl"

New-Item -ItemType Directory `
    -Force `
    -Path $RawDir | Out-Null

function Invoke-DockerCommand {
    param([string[]]$Arguments)

    $Result = & docker @Arguments 2>&1
    $ExitCode = $LASTEXITCODE

    return [ordered]@{
        success = ($ExitCode -eq 0)
        exitCode = $ExitCode
        output = (($Result | ForEach-Object {
            $_.ToString()
        }) -join "`n")
    }
}

function Get-ContainerMetrics {
    $Ids = & docker compose `
        -p $Project `
        -f $Compose `
        ps -q

    if ($LASTEXITCODE -ne 0) {
        throw "Cannot retrieve container IDs"
    }

    if (-not $Ids) {
        throw "No running evaluation containers"
    }

    $Arguments = @(
        "stats",
        "--no-stream",
        "--format",
        "{{json .}}"
    ) + @($Ids)

    $Result = Invoke-DockerCommand `
        -Arguments $Arguments

    if (-not $Result.success) {
        return $Result
    }

    return @(
        $Result.output -split "`n" |
        Where-Object { $_.Trim() } |
        ForEach-Object {
            $_ | ConvertFrom-Json
        }
    )
}

function Get-PostgresMetrics {
    $Query = @"
SELECT json_build_object(
    'database', datname,
    'connections', numbackends,
    'transactions_committed', xact_commit,
    'transactions_rolled_back', xact_rollback,
    'blocks_read', blks_read,
    'blocks_hit', blks_hit,
    'tuples_returned', tup_returned,
    'tuples_fetched', tup_fetched,
    'tuples_inserted', tup_inserted,
    'tuples_updated', tup_updated,
    'tuples_deleted', tup_deleted,
    'deadlocks', deadlocks,
    'temp_files', temp_files,
    'temp_bytes', temp_bytes,
    'cache_hit_percent',
        ROUND(
            100.0 * blks_hit /
            NULLIF(blks_hit + blks_read, 0),
            2
        )
)
FROM pg_stat_database
WHERE datname = current_database();
"@

    $Result = Invoke-DockerCommand `
        -Arguments @(
            "compose",
            "-p", $Project,
            "-f", $Compose,
            "exec", "-T", "postgres",
            "psql",
            "-U", "admin",
            "-d", "bidding_db",
            "-t", "-A",
            "-c", $Query
        )

    if ($Result.success) {
        return ($Result.output | ConvertFrom-Json)
    }

    return $Result
}

function Get-PostgresQueryMetrics {
    $Query = @"
SELECT COALESCE(
    json_agg(row_to_json(q)),
    '[]'::json
)
FROM (
    SELECT
        queryid,
        calls,
        ROUND(total_exec_time::numeric, 2)
            AS total_exec_ms,
        ROUND(mean_exec_time::numeric, 2)
            AS mean_exec_ms,
        rows,
        shared_blks_hit,
        shared_blks_read
    FROM pg_stat_statements
    ORDER BY total_exec_time DESC
    LIMIT 10
) q;
"@

    $Result = Invoke-DockerCommand `
        -Arguments @(
            "compose",
            "-p", $Project,
            "-f", $Compose,
            "exec", "-T", "postgres",
            "psql",
            "-U", "admin",
            "-d", "bidding_db",
            "-t", "-A",
            "-c", $Query
        )

    if ($Result.success) {
        return ($Result.output | ConvertFrom-Json)
    }

    return $Result
}

function Get-RedisMetrics {
    $Result = Invoke-DockerCommand `
        -Arguments @(
            "compose",
            "-p", $Project,
            "-f", $Compose,
            "exec", "-T", "redis",
            "redis-cli", "INFO"
        )

    if (-not $Result.success) {
        return $Result
    }

    $Fields = @(
        "connected_clients",
        "blocked_clients",
        "used_memory",
        "used_memory_peak",
        "used_memory_rss",
        "total_connections_received",
        "total_commands_processed",
        "instantaneous_ops_per_sec",
        "keyspace_hits",
        "keyspace_misses",
        "expired_keys",
        "evicted_keys",
        "rejected_connections"
    )

    $Metrics = [ordered]@{}

    foreach ($Line in ($Result.output -split "`n")) {
        $Parts = $Line.Trim() -split ":", 2

        if (
            $Parts.Count -eq 2 -and
            $Fields -contains $Parts[0]
        ) {
            $Metrics[$Parts[0]] = [long]$Parts[1]
        }
    }

    if (
        $Metrics.Contains("keyspace_hits") -and
        $Metrics.Contains("keyspace_misses")
    ) {
        $Total = $Metrics.keyspace_hits +
            $Metrics.keyspace_misses

        if ($Total -gt 0) {
            $Metrics["cache_hit_percent"] =
                [Math]::Round(
                    100.0 * $Metrics.keyspace_hits / $Total,
                    2
                )
        }
        else {
            $Metrics["cache_hit_percent"] = $null
        }
    }

    return $Metrics
}

function Get-ContainerStatus {
    $Result = Invoke-DockerCommand `
        -Arguments @(
            "compose",
            "-p", $Project,
            "-f", $Compose,
            "ps", "-a",
            "--format", "json"
        )

    return $Result
}

function Get-BackendRuntimeMetrics {
    $Uri = "http://127.0.0.1:13300/api/v1/health/metrics?reset=1"
    $Response = Invoke-RestMethod `
        -Uri $Uri `
        -Method Get `
        -TimeoutSec 3
    return $Response
}

function Save-Sample {
    param($Data)

    $Json = $Data | ConvertTo-Json `
        -Depth 12 -Compress

    Add-Content `
        -Path $OutputFile `
        -Value $Json `
        -Encoding UTF8
}

Write-Host "=== RESOURCE METRICS COLLECTION ==="
Write-Host "Scenario: $Scenario"
Write-Host "Run: $Run"
Write-Host "Duration: $DurationSeconds seconds"
Write-Host "Interval: $IntervalSeconds seconds"
Write-Host "Output: $OutputFile"
Write-Host ""

$Watch = [System.Diagnostics.Stopwatch]::StartNew()
$SampleCount = 0

while ($Watch.Elapsed.TotalSeconds -lt $DurationSeconds) {
    $SampleStarted = $Watch.Elapsed.TotalSeconds

    $SampleCount++

    $Sample = [ordered]@{
        timestamp = [DateTime]::UtcNow.ToString("o")
        scenario = $Scenario
        run = $Run
        sample = $SampleCount
        elapsedSeconds = [Math]::Round(
            $Watch.Elapsed.TotalSeconds, 2
        )
    }

    try {
        $Sample["containers"] = @(Get-ContainerMetrics)
    }
    catch {
        $Sample["containers_error"] =
            $_.Exception.Message
    }

    try {
        $Sample["postgres"] = Get-PostgresMetrics
    }
    catch {
        $Sample["postgres_error"] =
            $_.Exception.Message
    }

    try {
        $Sample["redis"] = Get-RedisMetrics
    }
    catch {
        $Sample["redis_error"] =
            $_.Exception.Message
    }

    try {
        $Sample["containerStatus"] =
            Get-ContainerStatus
    }
    catch {
        $Sample["status_error"] =
            $_.Exception.Message
    }

    try {
        $Runtime = Get-BackendRuntimeMetrics
        $Sample["eventLoopLag"] = $Runtime.eventLoopLag
        $Sample["nodeMemory"] = $Runtime.memory
    }
    catch {
        $Sample["eventLoopLag"] = $null
        $Sample["nodeMemory"] = $null
        $Sample["runtime_error"] = $_.Exception.Message
    }

    Save-Sample -Data $Sample

    Write-Host (
        "[Sample {0}] Elapsed: {1}s" -f
        $SampleCount,
        [Math]::Round($Watch.Elapsed.TotalSeconds, 2)
    )

    $Remaining = $DurationSeconds -
        $Watch.Elapsed.TotalSeconds

    $Delay = $IntervalSeconds -
        ($Watch.Elapsed.TotalSeconds - $SampleStarted)

    $Delay = [Math]::Min($Delay, $Remaining)

    if ($Delay -gt 0) {
        Start-Sleep -Milliseconds (
            [int]($Delay * 1000)
        )
    }
}

$FinalSample = [ordered]@{
    timestamp = [DateTime]::UtcNow.ToString("o")
    scenario = $Scenario
    run = $Run
    type = "final_query_statistics"
}

try {
    $FinalSample["postgresQueries"] =
        @(Get-PostgresQueryMetrics)
}
catch {
    $FinalSample["postgresQueries_error"] =
        $_.Exception.Message
}

Save-Sample -Data $FinalSample

$Watch.Stop()

Write-Host ""
Write-Host "=== COLLECTION COMPLETED ===" `
    -ForegroundColor Green

Write-Host "Samples: $SampleCount"
Write-Host "Saved to: $OutputFile"
