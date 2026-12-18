param(
    [string] $Result,
    [string] $Manifest
)

# Windows PowerShell 5.1 / .NET Framework. Read-only artifact verification.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
$script:FailureCode = 'usage'

function Assert-Fixture {
    param([bool] $Condition, [string] $Code)
    if (-not $Condition) {
        $script:FailureCode = $Code
        throw 'FIXTURE_REJECTED'
    }
}

function Read-Property {
    param([object] $Object, [string] $Name)
    Assert-Fixture ($null -ne $Object) 'json_object'
    $property = $Object.PSObject.Properties[$Name]
    Assert-Fixture ($null -ne $property) ('missing_' + $Name)
    return $property.Value
}

function Assert-Integer {
    param([object] $Value, [long] $Expected, [string] $Code)
    Assert-Fixture (($Value -is [int]) -or ($Value -is [long])) $Code
    Assert-Fixture ($Value -eq $Expected) $Code
}

function Get-Sha256Hex {
    param([byte[]] $Bytes)
    $algorithm = [System.Security.Cryptography.SHA256]::Create()
    try {
        $digest = $algorithm.ComputeHash($Bytes)
        return [System.BitConverter]::ToString($digest).Replace('-', '').ToLowerInvariant()
    }
    finally {
        $algorithm.Dispose()
    }
}

function Read-UtcTimestamp {
    param([object] $Value, [string] $Code)
    Assert-Fixture ($Value -is [string]) $Code
    $parsed = [System.DateTimeOffset]::MinValue
    $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
    $valid = [System.DateTimeOffset]::TryParseExact(
        $Value,
        "yyyy-MM-dd'T'HH:mm:ss.fff'Z'",
        [System.Globalization.CultureInfo]::InvariantCulture,
        $styles,
        [ref] $parsed
    )
    Assert-Fixture $valid $Code
    return $parsed
}

function Write-CompactJson {
    param([object] $Value)
    $json = ConvertTo-Json -InputObject $Value -Compress -Depth 4
    if ([System.Text.Encoding]::UTF8.GetByteCount($json + "`n") -gt 2048) {
        [System.Console]::WriteLine('{"status":"rejected","reason":"output_limit"}')
        exit 1
    }
    [System.Console]::WriteLine($json)
}

try {
    Assert-Fixture ((-not [string]::IsNullOrWhiteSpace($Result)) -and (-not [string]::IsNullOrWhiteSpace($Manifest))) 'usage'
    $script:FailureCode = 'manifest_read'
    $manifestPath = [System.IO.Path]::GetFullPath($Manifest)
    $manifestObject = ConvertFrom-Json -InputObject ([System.IO.File]::ReadAllText($manifestPath, [System.Text.Encoding]::UTF8))
    $script:FailureCode = 'result_read'
    $resultPath = [System.IO.Path]::GetFullPath($Result)
    $resultBytes = [System.IO.File]::ReadAllBytes($resultPath)
    $resultObject = ConvertFrom-Json -InputObject ([System.Text.Encoding]::UTF8.GetString($resultBytes))

    # Oracle is computed from the byte definition, independently of Node.
    $script:FailureCode = 'oracle'
    $oracleBytes = New-Object byte[] 131072
    for ($fileIndex = 0; $fileIndex -lt 32; $fileIndex++) {
        $offset = $fileIndex * 4096
        for ($byteIndex = 0; $byteIndex -lt 4096; $byteIndex++) {
            $oracleBytes[$offset + $byteIndex] = [byte] $fileIndex
        }
    }
    $expectedDigest = Get-Sha256Hex -Bytes $oracleBytes
    Assert-Fixture ($expectedDigest -ceq 'f9bf78ffa231929816c572c6ad4f3f48ee0a91db9bd1f9ce05c6ce5ed08d8a59') 'oracle_digest'

    $script:FailureCode = 'manifest_validation'
    Assert-Fixture ((Read-Property $manifestObject 'schema') -ceq 'neutral-fixture/v1') 'manifest_schema'
    Assert-Fixture ((Read-Property $manifestObject 'test') -ceq 'byte-repetition-32x4096') 'manifest_test'
    Assert-Integer (Read-Property $manifestObject 'total_files') 32 'manifest_count'
    Assert-Integer (Read-Property $manifestObject 'total_bytes') 131072 'manifest_bytes'
    Assert-Integer (Read-Property $manifestObject 'chunk_bytes') 256 'manifest_chunks'
    Assert-Fixture ((Read-Property $manifestObject 'expected_sha256') -ceq $expectedDigest) 'manifest_digest'
    $manifestFiles = @(Read-Property $manifestObject 'files')
    Assert-Fixture ($manifestFiles.Count -eq 32) 'manifest_file_count'
    $expectedNames = New-Object string[] 32
    for ($fileIndex = 0; $fileIndex -lt 32; $fileIndex++) {
        $expectedNames[$fileIndex] = 'f{0:D3}.bin' -f $fileIndex
        $entry = $manifestFiles[$fileIndex]
        Assert-Fixture ((Read-Property $entry 'name') -ceq $expectedNames[$fileIndex]) 'manifest_file_name'
        Assert-Integer (Read-Property $entry 'bytes') 4096 'manifest_file_bytes'
        Assert-Integer (Read-Property $entry 'fill_byte') $fileIndex 'manifest_fill_byte'
    }

    $script:FailureCode = 'input_inventory'
    $inputRoot = [System.IO.Path]::Combine([System.IO.Path]::GetDirectoryName($manifestPath), 'input')
    $paths = [System.IO.Directory]::GetFileSystemEntries($inputRoot)
    Assert-Fixture ($paths.Length -eq 32) 'input_count'
    $actualNames = New-Object string[] 32
    for ($fileIndex = 0; $fileIndex -lt 32; $fileIndex++) {
        $actualNames[$fileIndex] = [System.IO.Path]::GetFileName($paths[$fileIndex])
    }
    [System.Array]::Sort($actualNames, [System.StringComparer]::Ordinal)
    for ($fileIndex = 0; $fileIndex -lt 32; $fileIndex++) {
        Assert-Fixture ($actualNames[$fileIndex] -ceq $expectedNames[$fileIndex]) 'input_name'
    }

    $actualBytes = New-Object byte[] 131072
    for ($fileIndex = 0; $fileIndex -lt 32; $fileIndex++) {
        $script:FailureCode = 'input_read'
        $filePath = [System.IO.Path]::Combine($inputRoot, $expectedNames[$fileIndex])
        $attributes = [System.IO.File]::GetAttributes($filePath)
        Assert-Fixture (($attributes -band [System.IO.FileAttributes]::Directory) -eq 0) 'input_type'
        Assert-Fixture (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0) 'input_reparse_point'
        $fileBytes = [System.IO.File]::ReadAllBytes($filePath)
        Assert-Fixture ($fileBytes.Length -eq 4096) 'input_length'
        for ($byteIndex = 0; $byteIndex -lt 4096; $byteIndex++) {
            if ($fileBytes[$byteIndex] -ne [byte] $fileIndex) {
                Assert-Fixture $false 'input_contents'
            }
        }
        [System.Buffer]::BlockCopy($fileBytes, 0, $actualBytes, $fileIndex * 4096, 4096)
    }
    $script:FailureCode = 'input_hash'
    Assert-Fixture ((Get-Sha256Hex -Bytes $actualBytes) -ceq $expectedDigest) 'input_digest'

    $script:FailureCode = 'result_validation'
    Assert-Fixture ((Read-Property $resultObject 'schema') -ceq 'neutral-fixture-result/v1') 'result_schema'
    Assert-Fixture ((Read-Property $resultObject 'status') -ceq 'completed') 'result_status'
    Assert-Integer (Read-Property $resultObject 'exit_code') 0 'result_exit_code'
    Assert-Integer (Read-Property $resultObject 'files') 32 'result_files'
    Assert-Integer (Read-Property $resultObject 'bytes') 131072 'result_bytes'
    Assert-Integer (Read-Property $resultObject 'blocks') 512 'result_blocks'
    Assert-Fixture ((Read-Property $resultObject 'sha256') -ceq $expectedDigest) 'result_digest'
    $resultPid = Read-Property $resultObject 'pid'
    Assert-Fixture ((($resultPid -is [int]) -or ($resultPid -is [long])) -and $resultPid -gt 0) 'result_pid'
    $delayMs = Read-Property $resultObject 'delay_ms'
    Assert-Fixture ((($delayMs -is [int]) -or ($delayMs -is [long])) -and $delayMs -ge 0 -and $delayMs -le 60000) 'result_delay'
    $started = Read-UtcTimestamp (Read-Property $resultObject 'started_at') 'result_started_utc'
    $finished = Read-UtcTimestamp (Read-Property $resultObject 'finished_at') 'result_finished_utc'
    Assert-Fixture ($finished -ge $started) 'result_time_order'
    $script:FailureCode = 'result_file_hash'
    $resultFileDigest = Get-Sha256Hex -Bytes $resultBytes
    $script:FailureCode = 'digest_read'
    $digestPath = [System.IO.Path]::Combine([System.IO.Path]::GetDirectoryName($resultPath), 'digest.txt')
    $digestBytes = [System.IO.File]::ReadAllBytes($digestPath)
    Assert-Fixture ($digestBytes.Length -eq 65) 'digest_length'
    Assert-Fixture ([System.Text.Encoding]::ASCII.GetString($digestBytes) -ceq ($expectedDigest + "`n")) 'digest_contents'
    $digestFileSha = Get-Sha256Hex -Bytes $digestBytes
    Assert-Fixture ($digestFileSha -ceq '3eb4d1014a47fb3b810bd2555988dadae69d2d4c6c71a4c68b5c00453d264ebb') 'digest_file_hash'

    Write-CompactJson ([ordered] @{
        status = 'accepted_fixture_artifact'
        files = 32
        bytes = 131072
        sha256 = $expectedDigest
        result_file_sha256 = $resultFileDigest
        delay_ms = $delayMs
        digest_file_sha256 = $digestFileSha
        digest_bytes = $digestBytes.Length
        scope = 'artifact_only; no claim about operation handoff or start count'
    })
    exit 0
}
catch {
    # FailureCode is a fixed stage/field identifier; never print exception text.
    Write-CompactJson ([ordered] @{ status = 'rejected'; reason = $script:FailureCode })
    exit 1
}
