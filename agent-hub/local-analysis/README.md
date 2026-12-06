# Local Data Analysis Toolkit

A local Python + DuckDB analysis utility intended to run on Blaze's Windows PC through the connected Desktop Commander tools. It avoids ChatGPT Advanced Data Analysis session quotas and per-analysis API charges. It is not unlimited hardware: CPU, RAM, disk, and computer availability remain natural limits.

## Features in this first build

- Profile CSV, TSV, TXT, Parquet, JSON, JSONL/NDJSON, XLSX and XLSM files.
- Report row/column counts, inferred types, null counts, approximate distinct counts, numeric min/max/average, and a sample.
- Run read-only SQL against the selected file under the table name data.
- Save JSON results to a new file instead of flooding the tool response.
- DuckDB uses two threads, a configurable 1 GB memory cap by default, and a dedicated local spill directory. CI checks Python 3.12 and 3.14.
- Excel files are streamed from the workbook in batches; their values are loaded into the in-memory DuckDB table as text.
- SQL safety mode limits DuckDB file access to the selected source file and its dedicated temporary spill directory. Mutating statements, external file functions, joins and additional FROM sources are rejected.

## Install (Windows PowerShell)

Clone only this folder from the feature branch:

    git clone --depth 1 --filter=blob:none --sparse -b feature/local-data-analysis-toolkit https://github.com/boo4blue/My-Coding-Space.git
    cd My-Coding-Space
    git sparse-checkout set agent-hub/local-analysis
    cd agent-hub/local-analysis
    .\\install.ps1

Or run the commands manually from this folder:

    py -3 -m venv .venv
    .\.venv\Scripts\python.exe -m pip install --upgrade pip
    .\.venv\Scripts\python.exe -m pip install -r requirements.txt
    .\.venv\Scripts\python.exe -m unittest discover -s tests -v

## Usage

    .\.venv\Scripts\python.exe analysis_cli.py inspect "C:\Data\large.csv" --rows 12
    .\.venv\Scripts\python.exe analysis_cli.py sample "C:\Data\large.parquet" --rows 50
    .\.venv\Scripts\python.exe analysis_cli.py query "C:\Data\sales.csv" --sql "SELECT region, SUM(amount) AS total FROM data GROUP BY region ORDER BY total DESC" --limit 1000

Save results to a new file (the command refuses to overwrite an existing file):

    .\.venv\Scripts\python.exe analysis_cli.py inspect "C:\Data\large.csv" --output "C:\Data\large-profile.json"

Excel worksheet selection:

    .\.venv\Scripts\python.exe analysis_cli.py inspect "C:\Data\report.xlsx" --sheet "January"

Set a lower or higher memory budget when appropriate:

    .\.venv\Scripts\python.exe analysis_cli.py --memory-limit 2GB inspect "C:\Data\large.parquet"

## Current boundaries

- No arbitrary Python code execution or AI API calls.
- No automatic network access from DuckDB queries.
- Result rows are capped at 5,000 per query response; use --output to keep the response compact. The analysis itself runs locally.
- Excel cells are currently coerced to text; type inference and formula recalculation are not implemented.
- No persistent database, background daemon, MCP server or ChatGPT connector is included yet. The initial execution path is the local CLI invoked by Desktop Commander once the PC is connected.
- No automatic installation is performed. The PC is currently not connected to Desktop Commander, so installation and real local execution remain pending.

## Security

Only point the tool at files you intend to analyze. The CLI does not upload source files. Query mode is read-only and restricts DuckDB's allowed paths. Do not put passwords, API keys or private tokens in dataset files intended for analysis.
