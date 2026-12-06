param(
    [string]$Python = "py",
    [string]$MemoryLimit = "1GB"
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

Write-Host "Creating isolated Python environment..."
& $Python -3 -m venv ".venv"
if ($LASTEXITCODE -ne 0) { throw "Could not create the virtual environment. Install Python 3.11+ and the Python launcher." }

$VenvPython = Join-Path $Root ".venv\Scripts\python.exe"
& $VenvPython -m pip install --upgrade pip
if ($LASTEXITCODE -ne 0) { throw "pip upgrade failed." }

& $VenvPython -m pip install -r requirements.txt
if ($LASTEXITCODE -ne 0) { throw "Dependency installation failed." }

& $VenvPython -m unittest discover -s tests -v
if ($LASTEXITCODE -ne 0) { throw "The toolkit tests failed; do not use this installation until fixed." }

Write-Host ""
Write-Host "Install and tests completed."
Write-Host "Example:"
Write-Host "  .\.venv\Scripts\python.exe analysis_cli.py inspect C:\Data\file.csv"
Write-Host "Default DuckDB memory cap: $MemoryLimit (set per command with --memory-limit)."
