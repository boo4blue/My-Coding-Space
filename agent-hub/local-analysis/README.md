# Cloud-Runner Data Analysis Toolkit

This toolkit is being adapted to run on temporary GitHub-hosted Actions runners, so it can be operated from a phone without a personal computer.

## Current verified scope

- DuckDB-based profiling and read-only SQL for CSV, TSV, TXT, Parquet, JSON, JSONL/NDJSON, XLSX and XLSM.
- Memory-capped query execution and restricted source-file access in the CLI.
- Automated tests on Python 3.12 and 3.14.
- A manual/push-triggered **runner check** that tests the CLI on a temporary Ubuntu GitHub-hosted runner and reports CPU, RAM and free disk capacity.
- The runner check creates its own synthetic CSV in a temporary directory. It does not process user files, upload data, or publish analysis results.

## Important: this is not yet a private remote analysis service

The repository is public. GitHub Actions logs, workflow metadata and artifacts in a public repository must be treated as public. **Do not commit private datasets, put private data in workflow inputs, or publish confidential query results here.** This workflow intentionally does not accept user data or upload result artifacts.

A safe private-data workflow still needs a private upload/dispatch channel and a protected result-delivery path. That integration is not implemented yet. Do not treat a successful runner check as proof that private uploads or ChatGPT-to-runner job dispatch work.

## Free-only policy

- Use only standard GitHub-hosted runners for this public repository.
- No self-hosted runner that requires a computer to remain online.
- No paid APIs, paid hosting, paid runner labels, or billing changes.
- Jobs have a 15-minute hard timeout and cancel superseded runs.
- If GitHub changes the free allowance or a workflow would require paid compute, stop rather than enabling billing.

GitHub's free allowance and runner policy can change. A public repository currently uses standard GitHub-hosted runner minutes without consuming the private-repository monthly minute allowance, but this does not mean compute is unlimited. Concurrency, runtime, platform policy and abuse controls still apply.

## CLI usage

```bash
python analysis_cli.py inspect sample.csv --rows 12
python analysis_cli.py sample sample.parquet --rows 50
python analysis_cli.py query sales.csv --sql "SELECT region, SUM(amount) AS total FROM data GROUP BY region ORDER BY total DESC"
```

Excel worksheet selection:

```bash
python analysis_cli.py inspect report.xlsx --sheet "January"
```

## Security boundaries

- SQL mode permits one SELECT statement against the supplied `data` view.
- Joins, nested sources, external file functions and mutating statements are blocked.
- DuckDB external access is disabled after the source view is created.
- The CLI is not an arbitrary Python execution sandbox.
- Only analyze files you are authorized to use.

## Next engineering milestone

Implement authenticated private job intake and private result retrieval, then expose it to ChatGPT through a private connector. That requires an explicit, protected credential handoff and a test with a non-sensitive sample before real private datasets are enabled.
