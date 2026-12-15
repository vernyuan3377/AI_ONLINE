param([string]$ProductDirectory = (Split-Path (Split-Path $PSScriptRoot)))

$ErrorActionPreference = 'Stop'
$desktop = Split-Path $PSScriptRoot
$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$probe = New-Item -ItemType Directory -Path (Join-Path $tempRoot ('AIOnlineLayout-' + [guid]::NewGuid().ToString('N')))
try {
    $product = Join-Path $probe.FullName 'AIOnlineControl.exe'
    $check = Join-Path $probe.FullName 'LayoutCheck.exe'
    Copy-Item -LiteralPath (Join-Path $ProductDirectory 'AIOnlineControl.exe') -Destination $product
    Copy-Item -LiteralPath (Join-Path $ProductDirectory 'AIOnlineControl.exe.config') -Destination "$check.config"
    Copy-Item -LiteralPath "$check.config" -Destination "$product.config"
    $agent = New-Item -ItemType Directory -Path (Join-Path $probe.FullName 'agent')
    $runtime = New-Item -ItemType Directory -Path (Join-Path $agent.FullName '.runtime')
    $script = Join-Path $agent.FullName 'index.mjs'
    Set-Content -LiteralPath $script -Value 'setInterval(() => {}, 10000)' -Encoding ascii
    $child = Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList @('"' + $script + '" run') -WindowStyle Hidden -PassThru
    $file = Join-Path $runtime.FullName 'ai_online_agent.lock'
    $stamp = [DateTimeOffset]::Now.ToUnixTimeMilliseconds()
    Set-Content -LiteralPath $file -Value (@{pid=$child.Id;startedAt=$stamp} | ConvertTo-Json) -Encoding ascii
    $identity = Start-Process -FilePath $product -ArgumentList '--check-agent' -PassThru -WindowStyle Hidden
    if (!$identity.WaitForExit(5000) -or $identity.ExitCode -ne 0) { throw 'Cannot inspect the isolated fixture via WMI.' }
    $manifest = Join-Path $desktop 'app.manifest'
    $source = Join-Path $PSScriptRoot 'LayoutCheck.cs'
    $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    & $compiler /nologo /codepage:65001 "/out:$check" "/win32manifest:$manifest" "/reference:$product" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll $source
    if ($LASTEXITCODE) { throw 'Could not build the layout check.' }
    & $check
    if ($LASTEXITCODE) { throw 'Desktop layout check failed.' }
    function Invoke-ProbeStop {
        (Start-Process -FilePath $product -ArgumentList '--stop-agent' -Wait -PassThru -WindowStyle Hidden).ExitCode
    }
    Set-Content -LiteralPath $file -Value (@{pid=$child.Id;startedAt=1} | ConvertTo-Json) -Encoding ascii
    if ((Invoke-ProbeStop) -eq 0 -or $child.HasExited) { throw 'Reused PID was accepted.' }
    $otherScript = Join-Path $probe.FullName 'other.mjs'
    Copy-Item $script $otherScript
    $other = Start-Process node.exe -ArgumentList @('"' + $otherScript + '" run') -WindowStyle Hidden -PassThru
    Set-Content -LiteralPath $file -Value (@{pid=$other.Id;startedAt=[DateTimeOffset]::Now.ToUnixTimeMilliseconds()} | ConvertTo-Json) -Encoding ascii
    if ((Invoke-ProbeStop) -eq 0 -or $other.HasExited) { throw 'Unrelated Node process was accepted.' }
    Set-Content -LiteralPath $file -Value (@{pid=$child.Id;startedAt=$stamp} | ConvertTo-Json) -Encoding ascii
    if ((Invoke-ProbeStop) -ne 0 -or !$child.WaitForExit(2000)) { throw 'Verified fixture was not stopped.' }
    Write-Output 'Process identity: stale PID, unrelated node and verified daemon passed.'
} finally {
    foreach ($fixture in @($child, $other)) {
        if ($fixture -and !$fixture.HasExited) { $fixture.Kill(); $fixture.WaitForExit() }
    }
    $resolved = (Resolve-Path -LiteralPath $probe.FullName).ProviderPath
    if ((Split-Path $resolved) -eq $tempRoot.TrimEnd('\') -and (Split-Path $resolved -Leaf) -match '^AIOnlineLayout-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
