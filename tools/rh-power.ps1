<#
.SYNOPSIS
    Command line access to the task queue power policy.

.DESCRIPTION
    The script talks to the same HTTP routes the plugin serves, so a task can
    be queued, inspected and paced from a shell or an agent without opening
    the browser.

    The submit file is either an API format prompt (the object ComfyUI's own
    /prompt route takes) or an object with a "prompt" member and an optional
    "extra_data" member.

.EXAMPLE
    powershell -File tools/rh-power.ps1 -Precheck

.EXAMPLE
    powershell -File tools/rh-power.ps1 -Mode standard

.EXAMPLE
    powershell -File tools/rh-power.ps1 -Submit workflow.api.json

.EXAMPLE
    powershell -File tools/rh-power.ps1 -Status 3f9a1c02-0000-0000-0000-000000000000
#>
[CmdletBinding()]
param(
    [string]$Server = 'http://127.0.0.1:8188',
    [ValidateSet('auto', 'standard', 'full')]
    [string]$Mode,
    [ValidateSet('status', 'precheck', 'restore')]
    [string]$Action,
    [string]$Submit,
    [string]$Status,
    [switch]$Precheck,
    [switch]$Restore,
    [switch]$Apply,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Invoke-Route {
    param(
        [Parameter(Mandatory = $true)][string]$Method,
        [Parameter(Mandatory = $true)][string]$Path,
        $Body
    )

    $url = $Server.TrimEnd('/') + $Path
    try {
        if ($null -ne $Body) {
            $json = $Body | ConvertTo-Json -Depth 64 -Compress
            return Invoke-RestMethod -Uri $url -Method $Method -Body $json -ContentType 'application/json' -TimeoutSec 60
        }
        return Invoke-RestMethod -Uri $url -Method $Method -TimeoutSec 60
    } catch {
        $detail = $_.Exception.Message
        try {
            $response = $_.Exception.Response
            if ($response) {
                $reader = New-Object System.IO.StreamReader($response.GetResponseStream())
                $detail = $reader.ReadToEnd()
            }
        } catch {
            # the original message is good enough
        }
        throw ('{0} {1} failed: {2}' -f $Method, $Path, $detail)
    }
}

function Write-Json {
    param($Value)
    $Value | ConvertTo-Json -Depth 16
}

$didSomething = $false

if ($Mode) {
    Write-Host ('Setting the run mode to "{0}".' -f $Mode)
    Write-Json (Invoke-Route -Method POST -Path '/rh_queue/policy' -Body @{ mode = $Mode })
    $didSomething = $true
}

if ($Precheck -or $Action -eq 'precheck') {
    Write-Json (Invoke-Route -Method GET -Path '/rh_queue/policy/precheck')
    $didSomething = $true
}

if ($Status) {
    $query = [uri]::EscapeDataString($Status)
    Write-Json (Invoke-Route -Method GET -Path ('/rh_queue/power/status?prompt_id=' + $query))
    $didSomething = $true
}

if ($Submit) {
    if (-not (Test-Path -LiteralPath $Submit)) {
        throw ('Submit file not found: {0}' -f $Submit)
    }
    $raw = Get-Content -LiteralPath $Submit -Raw -Encoding UTF8
    $parsed = $raw | ConvertFrom-Json
    $names = $parsed.PSObject.Properties.Name
    $payload = @{}
    if ($names -contains 'prompt') {
        $payload['prompt'] = $parsed.prompt
        if ($names -contains 'extra_data') {
            $payload['extra_data'] = $parsed.extra_data
        }
    } else {
        $payload['prompt'] = $parsed
    }
    if ($Mode) {
        $payload['mode'] = $Mode
    }
    Write-Json (Invoke-Route -Method POST -Path '/rh_queue/power/submit' -Body $payload)
    $didSomething = $true
}

if ($Restore -or $Action -eq 'restore') {
    Write-Json (Invoke-Route -Method POST -Path '/rh_queue/power/restore' -Body @{})
    $didSomething = $true
}

if ($Apply -or $DryRun) {
    # The apply layer only ever touches the server process itself. The GPU
    # clock lock stays off from here, whatever the server has stored.
    $switches = @{ apply_enabled = [bool]$Apply; allow_global_gpu = $false }
    if ($Mode) { $switches['mode'] = $Mode }
    Write-Json (Invoke-Route -Method POST -Path '/rh_queue/policy' -Body $switches)
    Write-Json (Invoke-Route -Method POST -Path '/rh_queue/power/apply' -Body @{ dry_run = [bool]$DryRun })
    $didSomething = $true
}

if (-not $didSomething -or $Action -eq 'status') {
    Write-Json (Invoke-Route -Method GET -Path '/rh_queue/policy')
}
