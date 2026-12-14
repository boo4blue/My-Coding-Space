# Private Cloud Analysis Runner

This is a phone-accessible, cloud-hosted analysis pipeline under development. It uses the public repository's standard GitHub-hosted Linux runners and the existing private Cloudflare Agent Hub + Onion Core Telegram Cloud Storage.

## Current state

- The local DuckDB analysis CLI is included here for CSV, TSV, TXT, Parquet, JSON, JSONL/NDJSON, XLSX and XLSM files.
- The Agent Hub code now includes a private queue, job lifecycle, Telegram file metadata lookup, GitHub Actions OIDC verification, and runner-only dataset/result endpoints.
- A scheduled runner workflow checks the queue every five minutes. It uses GitHub's OIDC identity; no personal GitHub dispatch token or repository secret is needed.
- Job inputs remain in the private Onion Core Telegram Cloud Storage. The Worker streams the dataset to the runner after checking the runner's signed OIDC token and matching workflow run identity.
- Results are posted back to the authenticated Worker and stored in private KV for retrieval through MCP.
- Jobs expire after 24 hours; a 16-minute runner lease allows an abandoned job to be retried. At most 10 queued/running jobs are accepted.
- Dataset maximum: 20 MiB, matching the existing shared-storage download limit. Result maximum: 1 MiB.
- The Python process receives no GitHub OIDC environment variables, uses a temporary home/spill directory, and the runner deletes its temporary dataset workspace when finished.
- The workflow creates no public artifacts and prints no dataset contents, filenames, query results, OIDC tokens or Telegram identifiers to Actions logs.

## Rollout status

- PR [#3](https://github.com/boo4blue/My-Coding-Space/pull/3) is merged into the Agent Hub source branch.
- The Agent Hub Worker `free-ai-agent-hub` is deployed as version 23, with 100% traffic routed to the new version. Its existing AI, Browser, VAULT and secret bindings were preserved.
- PR [#4](https://github.com/boo4blue/My-Coding-Space/pull/4) is merged into the repository default branch. The scheduled five-minute runner workflow is active.
- A follow-up hardening PR is addressing findings in the runner and CLI before any real dataset is processed.
- The synthetic end-to-end test against the existing Telegram storage channel is still outstanding. No real dataset has been submitted through this pipeline.

The runner is intended to use only the existing Onion Core Telegram Cloud Storage. Do not create a second bot, channel, vault or file index. Keep the runner idle until the hardening changes are merged and the existing storage channel is verified.
## Free-only policy

- Standard GitHub-hosted runners only, on this public repository.
- No paid runner labels, self-hosted PC, paid APIs, paid hosting, or billing changes.
- Public standard runners are free under GitHub's current policy, but this is not unlimited compute and remains subject to GitHub's fair-use and platform controls.
- Stop if GitHub or Cloudflare would require paid usage. Do not enable billing.

## CLI behavior

The runner uses the DuckDB CLI in `analysis_cli.py`. It supports inspect, sample and restricted SELECT queries against the single supplied `data` table. It is not an arbitrary Python execution service.

Dependencies are pinned for the cloud runner:

- `duckdb==1.5.6`
- `openpyxl==3.1.5`

## Privacy and security boundaries

- The repository is public. Never put datasets, private results, credentials or user inputs in commits, workflow inputs, logs or artifacts.
- Runner endpoints accept GitHub-signed OIDC tokens only from the exact repository, default branch, workflow file and scheduled/manual run event.
- Dataset download and result callback are bound to the same GitHub run ID and attempt as the queue claim.
- Job IDs are random UUIDs; underlying storage identifiers are retained only in private KV and are not returned in job metadata.
- The job result is accessible only through the authenticated Agent Hub MCP connection.
- GitHub Actions runners are ephemeral but not a hardened arbitrary-code sandbox. Only the trusted checked-in runner code is executed. Do not enable untrusted PR code or user-supplied Python execution in this workflow.

## CLI examples

```bash
python analysis_cli.py inspect sample.csv --rows 12
python analysis_cli.py sample sample.parquet --rows 50
python analysis_cli.py query sales.csv --sql "SELECT region, SUM(amount) AS total FROM data GROUP BY region ORDER BY total DESC"
```
