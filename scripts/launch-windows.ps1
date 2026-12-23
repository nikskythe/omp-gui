param([ValidateRange(1024, 65535)][int]$Port = $(if ($env:OMP_GUI_PORT) { $env:OMP_GUI_PORT } else { 3777 }))

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$url = "http://127.0.0.1:$Port/"
$healthUrl = $url + 'healthz'
$index = Join-Path $root 'web\dist\index.html'

function Read-LocalResponse([string]$address) {
    $response = $null
    $reader = $null
    try {
        $request = [System.Net.WebRequest]::Create($address)
        $request.Proxy = $null
        $request.AllowAutoRedirect = $false
        $request.Timeout = 800
        $request.ReadWriteTimeout = 800
        $response = $request.GetResponse()
        $reader = New-Object System.IO.StreamReader($response.GetResponseStream())
        return $reader.ReadToEnd()
    } catch {
        return $null
    } finally {
        if ($reader) { $reader.Dispose() }
        if ($response) { $response.Dispose() }
    }
}

function Get-WorkspaceHealth {
    $body = Read-LocalResponse $healthUrl
    if ($body) {
        try {
            $status = $body | ConvertFrom-Json -ErrorAction Stop
            if ($status.app -eq 'omp-workspace') { return $status }
        } catch {
            return $null
        }
    }
}

function Assert-WorkspacePage {
    # Старый Relay без /healthz можно опознать по странице из этого dist.
    if ((Read-LocalResponse $url) -cne [System.IO.File]::ReadAllText($index)) {
        throw "Порт $Port уже занят. Освободите его и запустите Relay снова."
    }
}

function Get-CurrentBuildId {
    if (!(Test-Path -LiteralPath $index -PathType Leaf)) { return }
    $built = (Get-Item -LiteralPath $index).LastWriteTimeUtc
    $html = [System.IO.File]::ReadAllText($index)
    $build = [regex]::Match($html, '<meta name="relay-build-id" content="([^"]+)">')
    if (!$build.Success) { return }
    $assets = [regex]::Matches($html, '(?:src|href)="/(assets/[^"]+)"')
    if (!$assets.Count) { return }
    foreach ($asset in $assets) {
        $path = Join-Path (Split-Path -Parent $index) $asset.Groups[1].Value
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) { return }
    }
    foreach ($inputPath in 'web\src', 'web\public', 'web\index.html', 'server', 'vite.config.ts', 'tsconfig.json', 'package.json', 'bun.lock') {
        $path = Join-Path $root $inputPath
        if (!(Test-Path -LiteralPath $path)) { continue }
        $changed = Get-ChildItem -LiteralPath $path -Recurse -File |
            Where-Object { $_.LastWriteTimeUtc -gt $built } | Select-Object -First 1
        if ($changed) { return }
    }
    return $build.Groups[1].Value
}

function Find-Bun {
    $command = Get-Command bun.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $candidates = @(
        $env:OMP_BUN
        $command.Source
        (Join-Path $env:USERPROFILE '.bun\bin\bun.exe')
        (Join-Path $env:APPDATA 'npm\bun.exe')
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }
    throw 'Bun не найден. Установите Bun для Windows или укажите путь к bun.exe в OMP_BUN.'
}

$mutex = New-Object System.Threading.Mutex($false, "Local\OMPWorkspaceLauncher$Port")
$locked = $false
try {
    try {
        $locked = $mutex.WaitOne([TimeSpan]::FromMinutes(5))
    } catch [System.Threading.AbandonedMutexException] {
        $locked = $true
    }
    if (!$locked) { throw 'Другой запуск Relay ещё не завершился.' }

    $health = Get-WorkspaceHealth
    $buildId = Get-CurrentBuildId
    $legacy = $false
    $occupied = $false
    if (!$health) {
        $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
        $occupied = $listeners | Where-Object { $_.Port -eq $Port -and $_.Address.ToString() -in '127.0.0.1', '0.0.0.0', '::' }
        if ($occupied -and (Test-Path -LiteralPath $index -PathType Leaf)) {
            Assert-WorkspacePage
            $legacy = $true
        }
    }

    $needsBuild = !$buildId
    $needsServer = !$health -and !$occupied
    if ($needsBuild -or $needsServer) { $bun = Find-Bun }
    if ($needsBuild) {
        Write-Host 'Подготавливаем Relay…'
        Push-Location -LiteralPath $root
        try {
            & $bun install --frozen-lockfile
            if ($LASTEXITCODE -ne 0) { throw 'Не удалось установить зависимости Relay.' }
            & $bun run build
            if ($LASTEXITCODE -ne 0) { throw 'Сборка Relay завершилась ошибкой.' }
        } finally {
            Pop-Location
        }
        $buildId = Get-CurrentBuildId
        if (!$buildId) { throw 'Не удалось определить идентификатор актуальной сборки Relay.' }
    }

    if ($occupied -and !$legacy) {
        $health = Get-WorkspaceHealth
        if (!$health) {
            Assert-WorkspacePage
            $legacy = $true
        }
    }

    if (!$bun) { $bun = Find-Bun }

    # Старый Relay уже может занимать 3777 и не перезапускаться из-за активных чатов.
    # В этом случае отдельно поднимаем Council; новый server/index.ts сделает это сам.
    if ($health) {
        $logDir = Join-Path $env:LOCALAPPDATA 'OMP Workspace'
        New-Item -ItemType Directory -Force -Path $logDir | Out-Null
        $councilOut = Join-Path $logDir "council-$Port.log"
        $councilErr = Join-Path $logDir "council-$Port-error.log"
        Start-Process -FilePath $bun -ArgumentList @('run', 'council') -WorkingDirectory $root `
            -WindowStyle Hidden -RedirectStandardOutput $councilOut -RedirectStandardError $councilErr | Out-Null
    }

    if ($needsServer) {
        Write-Host 'Запускаем локальный сервер…'
        $logDir = Join-Path $env:LOCALAPPDATA 'OMP Workspace'
        New-Item -ItemType Directory -Force -Path $logDir | Out-Null
        $stdout = Join-Path $logDir "server-$Port.log"
        $stderr = Join-Path $logDir "server-$Port-error.log"
        $env:OMP_GUI_PORT = [string]$Port
        $server = Start-Process -FilePath $bun -ArgumentList @('run', 'server/index.ts') -WorkingDirectory $root `
            -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
    }

    if (!$legacy -and ($needsBuild -or $health.ready -ne $true)) {
        $deadline = (Get-Date).AddSeconds(20)
        do {
            $health = Get-WorkspaceHealth
            if ($health.ready -eq $true) { break }
            if ($needsServer -and $server.HasExited) {
                Get-Content -LiteralPath $stderr -Tail 8 | Write-Host
                throw "Сервер завершился при запуске. Журнал: $stderr"
            }
            Start-Sleep -Milliseconds 200
        } while ((Get-Date) -lt $deadline)
        if ($health.ready -ne $true) { throw 'Relay не успел запуститься за 20 секунд.' }
    }

    if ($legacy -or $health.buildId -cne $buildId) {
        Write-Warning 'Сервер Relay нужно перезапустить для применения обновления. Завершите активные задачи перед перезапуском. Текущий процесс не остановлен.'
    }
    Start-Process -FilePath $url
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
