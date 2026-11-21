# Operational tools: doctor, preview and evidence history

## Preflight diagnosis

```bash
control-glass doctor
control-glass doctor --json
```

Doctor checks Node.js, Git and its committed baseline, test-lock availability, configuration, detected language parsers, and the executables required by the resolved verification commands. When `tsconfig.json` exists, `configuration:typescript` uses the same configuration loader as Dune, even with custom verification commands. TypeScript's default compiler command requires an installation in the consumer's `node_modules/typescript`. PHP's default commands require `vendor/bin/phpstan` and `vendor/bin/phpunit`.

The probes parse fixed source snippets and inspect executable availability. Doctor does not execute project source or configured scripts, install packages, initialize Git, rewrite locks or generate artifacts. Python requires 3.10+, PHP requires 8.2+ with tokenizer, and Go requires 1.22+ with `gofmt` on `PATH`. Go preview and autofix use `gofmt` to validate source without executing it. Node.js 22 is the CI runtime. The preflight rejects Node versions below 18. Doctor cannot prove that an arbitrary script's internal dependencies are installed. Complex shell commands are reported as requiring attention instead of being executed.

JSON output includes `schemaVersion`, `ready` and `checks`. Each check has an `id`, `status`, `detail` and optional `remediation`. Exit code 0 means ready; 1 means attention is required. Doctor does not replace verification or check locked file hashes against a trusted baseline.

## Preview comment cleanup

```bash
control-glass deslop --preview > cleanup.patch
git apply --check cleanup.patch
git apply cleanup.patch
```

Preview produces a unified diff on stdout, using the same syntax validation and comment edit planning as `deslop --fix`. It preserves line endings and missing final newlines. It does not write source or artifacts. `--fix` and `--preview` are mutually exclusive; unknown and repeated flags fail before any edit.

TypeScript validation includes `.d.ts` files and does not emit JavaScript. Preview and autofix preserve active compiler directives such as triple-slash references and JSX pragmas. Dune continues to report suppression directives and checks compiler references against architectural boundaries.

Inspect the command's exit status and stderr before applying a captured patch. Invalid source or remaining slop produces exit code 1. If patch context contains a recognized secret, the displayed patch is redacted and is **not applicable**. The library and MCP return `applicable: false`, `redacted: true` and a `PATCH_REDACTED` issue for that change. A preview may contain valid patches for other files when one file fails validation; it never applies them automatically.

## Versioned evidence and machine output

```bash
control-glass verify --json
control-glass verify --base origin/main --head HEAD --json
control-glass history --limit 10 --json
control-glass history --run 12345678-1234-4234-8234-123456789abc --json
```

Each verification creates a fresh UUID v4 `runId` and report `schemaVersion: "1.0.0"`. Both successful and unsuccessful runs are retained as `.control-glass/evidence/<runId>.json`; the last completed publication also replaces `.control-glass/evidence-latest.json`. Records are published atomically without overwriting an existing run ID. History is excluded from the source digest and does not change verification inputs. Records are retained until explicitly removed; `--limit` controls display, not retention. Reports contain redacted command output and diagnostic text. Valid structural IDs, schema/version fields, timestamps and provenance hashes remain intact during redaction.

Keep generated reports out of Git while retaining the approved test lock. Add `.control-glass/evidence/` and `.control-glass/evidence-latest.json` to the consumer project's `.gitignore`.

Evidence stores at most 128 KiB per command stream and 256 KiB of streams per gate. Logs are redacted before shortening. When a stream exceeds its budget, the report retains the beginning and end where space permits and sets `outputTruncated: true` on the command. The exit code and pass/fail result are unchanged. Writers and history readers use the same 16 MiB limit for the serialized report. A report that still exceeds that limit fails publication with `ARTIFACT_SIZE_LIMIT_EXCEEDED`.

`verify --json` emits exactly one JSON document on stdout with no progress output. It returns exit code 0 for success and 1 for failed verification. Argument or publication errors return a JSON error with `schemaVersion`, `overallPassed: false` and `error: { code, message }`; such an error may have no run ID. A publication failure is an operation failure even if all gates passed. A history record may already exist if publishing the latest pointer subsequently fails.

History lists newest timestamps first, using run ID as a tie breaker. The default limit is 20 and valid limits are integers from 1 through 100. `--run` and `--limit` are mutually exclusive. Retrieving a failed historical run succeeds with exit code 0 because retrieval itself succeeded; inspect the report's `overallPassed` to determine its verification outcome.

Readers validate record schema and embedded ID against the requested filename. Malformed records make listing unsuccessful with `INVALID_EVIDENCE_RECORD`, while valid runs remain visible. Unsupported schemas and missing records fail direct reads. Symlinked evidence directories and record paths are refused. Legacy `evidence-latest.json` files remain untouched and are not backfilled into history.

## Library and MCP

```typescript
import {
  runDoctor, previewDeslop, runControlGlass,
  listEvidenceHistory, readEvidenceRun, createRunId
} from "control-glass";

const readiness = runDoctor(projectRoot);
const preview = previewDeslop(projectRoot);
const evidence = runControlGlass(projectRoot, { silent: true });
const history = listEvidenceHistory(projectRoot, { limit: 10 });
const parsed = createRunId(evidence.runId);
if (parsed.ok) {
  const stored = readEvidenceRun(projectRoot, parsed.value);
}
```

`RunId` is a branded type; `createRunId` rejects invalid or traversal input and normalizes valid uppercase UUIDs. Synchronous library calls return reports or throw on invalid arguments, unsafe paths and persistence errors.

| MCP tool | Arguments | Result |
| --- | --- | --- |
| `control_glass_doctor` | `{}` | Doctor report; `isError` reflects readiness |
| `control_glass_deslop` | `{ "preview": true }` | Preview report; mutually exclusive with `fix: true` |
| `control_glass_verify_gates` | Optional `baseRef`, `headRef` | Full versioned evidence; `isError` reflects verification |
| `control_glass_evidence_history` | Optional `limit` or `runId` | History list or complete report; `isError` reflects retrieval, including list corruption |

Invalid MCP arguments return JSON-RPC error `-32602`. Reading a failed historical run returns `isError: false`. MCP tool responses remain JSON text content and do not write protocol progress to stdout.
