param([ValidateRange(1,60)][int]$TimeoutSeconds = 25)
$ErrorActionPreference = 'Stop'
$mutex = [Threading.Mutex]::new($false, 'Local\WezTerm-WSL-Ubuntu-24.04-Startup')
$ownsMutex = $false
function Test-WslSsh {
    $client = [Net.Sockets.TcpClient]::new()
    try { return $client.ConnectAsync('127.0.0.1',22222).Wait(500) -and $client.Connected }
    catch { return $false }
    finally { $client.Dispose() }
}
try {
    try { $ownsMutex = $mutex.WaitOne([TimeSpan]::FromSeconds($TimeoutSeconds)) }
    catch [Threading.AbandonedMutexException] { $ownsMutex = $true }
    if (-not $ownsMutex) { throw 'Another WSL launch is still in progress. Try again shortly.' }
    if ((Get-Service WslService).Status -eq 'StopPending') {
        throw 'The Windows WSL service is stuck shutting down (StopPending). It must recover or be restarted before Ubuntu can start.'
    }
    $wslExe = Join-Path $env:SystemRoot 'System32\wsl.exe'
    if (-not (Test-WslSsh)) {
        $info = [Diagnostics.ProcessStartInfo]::new()
        $info.FileName = $wslExe
        $info.Arguments = '-d Ubuntu-24.04 -u root --exec /usr/bin/systemctl start sshd-wezterm.service'
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardOutput = $true
        $info.RedirectStandardError = $true
        $process = [Diagnostics.Process]::Start($info)
        try {
            if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
                & "$env:SystemRoot\System32\taskkill.exe" /PID $process.Id /T /F *> $null
                throw "WSL did not start within $TimeoutSeconds seconds. Check WslService or restart Windows if it is stuck."
            }
            if ($process.ExitCode -ne 0) {
                $details = ($process.StandardError.ReadToEnd() + $process.StandardOutput.ReadToEnd()).Replace([string][char]0,'').Trim()
                throw "WSL startup failed (exit $($process.ExitCode)). $details"
            }
        } finally { $process.Dispose() }
    }
    # Keep one WSL client attached while the SSH terminal is in use.
    # The Linux helper's lock makes duplicate healthy launches harmless.
    Start-Process -FilePath $wslExe -WindowStyle Hidden -ArgumentList @('-d','Ubuntu-24.04','-u','jadon','--exec','/usr/bin/python3','/home/jadon/.local/bin/wezterm-wsl-keepalive.py')
    $deadline = [DateTime]::UtcNow.AddSeconds(5)
    while (-not (Test-WslSsh)) {
        if ([DateTime]::UtcNow -gt $deadline) { throw 'WSL started, but its WezTerm SSH service is unreachable on port 22222.' }
        Start-Sleep -Milliseconds 200
    }
    Write-Output 'WSL SSH ready'
    exit 0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
} finally {
    if ($ownsMutex) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}

