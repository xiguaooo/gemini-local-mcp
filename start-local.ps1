$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$AgentDir = Join-Path $RootDir "local-agent"
$VenvDir = Join-Path $AgentDir ".venv"
$EnvFile = Join-Path $AgentDir ".env"
$ReqFile = Join-Path $AgentDir "requirements.txt"

if (-not (Test-Path $AgentDir)) {
    Write-Error "local-agent\ directory not found at $AgentDir"
    exit 1
}

if (-not (Test-Path $EnvFile)) {
    Write-Host "[ERROR] local-agent\.env not found!" -ForegroundColor Red
    Write-Host "Please run deploy-worker.sh (via Git Bash / WSL) first, or create local-agent\.env with WORKER_WS_URL, WORKER_HTTP_URL, and AGENT_SECRET."
    exit 1
}

$PythonCmd = $null
if (Get-Command python -ErrorAction SilentlyContinue) {
    $PythonCmd = "python"
} elseif (Get-Command py -ErrorAction SilentlyContinue) {
    $PythonCmd = "py"
} else {
    Write-Error "Python 3 is required but was not found in PATH."
    exit 1
}

if (-not (Test-Path $VenvDir)) {
    Write-Host "[INFO] Creating Python virtual environment in local-agent\.venv..." -ForegroundColor Cyan
    if ($PythonCmd -eq "py") {
        & py -3 -m venv $VenvDir
    } else {
        & python -m venv $VenvDir
    }
}

$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
if (-not (Test-Path $VenvPython)) {
    Write-Error "Virtual environment python executable not found at $VenvPython"
    exit 1
}

if (Test-Path $ReqFile) {
    Write-Host "[INFO] Installing/verifying Python dependencies..." -ForegroundColor Cyan
    & $VenvPython -m pip install --quiet --upgrade pip
    & $VenvPython -m pip install --quiet -r $ReqFile
} else {
    Write-Warning "requirements.txt not found; skipping dependency installation."
}

Write-Host ""
Write-Host "[INFO] Windows 提示: 若系统启用了 UAC，控制管理员权限窗口时可能需要以管理员身份运行终端。" -ForegroundColor Yellow
Write-Host "[START] Starting local-agent (agent.py)..." -ForegroundColor Green

Push-Location $AgentDir
try {
    & $VenvPython agent.py @args
} finally {
    Pop-Location
}
