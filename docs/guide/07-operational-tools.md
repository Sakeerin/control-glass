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

Use `control-glass deslop --preview --changed` to limit the scan and patch to source files with staged, unstaged, or untracked changes in Git. The patch reflects current working-tree contents, including when a file has both staged and unstaged edits. Deleted files and ignored untracked files are omitted. The standard source and test exclusions still apply. Run from the repository root to capture a patch for `git apply`. A clean worktree produces empty output and exit code 0. If Git status is unavailable, the command fails with `GIT_STATUS_UNAVAILABLE`. `--changed` requires `--preview`.

TypeScript validation includes `.d.ts` files and does not emit JavaScript. Preview and autofix preserve active compiler directives such as triple-slash references and JSX pragmas. Dune continues to report suppression directives and checks compiler references against architectural boundaries.

TypeScript comment edits preserve Unicode line and paragraph separators, including those that affect a `return` statement. Go comment edits preserve cgo preambles attached to `import "C"` and cgo export directives.

Preview and fix accept UTF-8 source, including a UTF-8 BOM. They check Python encoding declarations on the first two physical lines. A Latin-1 declaration, malformed UTF-8 or a UTF-16 file produces an encoding diagnostic and leaves the file's bytes intact. Other eligible files in the same run can still be edited.

Both edit modes honor the TDD guard's test, fixture and contract naming rules, configured `testLockFiles`, and files recorded in the lock manifest. The same protection applies to `--preview --changed` and calls from a Git subdirectory. Protected files within the scan can still produce diagnostics.

Inspect the command's exit status and stderr before applying a captured patch. Invalid source or remaining slop produces exit code 1. If patch context contains a recognized secret, the displayed patch is redacted and is **not applicable**. The library and MCP return `applicable: false`, `redacted: true` and a `PATCH_REDACTED` issue for that change. A preview may contain valid patches for other files when one file fails validation; it never applies them automatically.

## Versioned evidence and machine output

```bash
control-glass verify --json
control-glass verify --base origin/main --head HEAD --json
control-glass history --limit 10 --json
control-glass history audit --json
control-glass history --run 12345678-1234-4234-8234-123456789abc --json
```

Each verification creates a fresh UUID v4 `runId` and report `schemaVersion: "1.0.0"`. Both successful and unsuccessful runs are retained as `.control-glass/evidence/<runId>.json`; the last completed publication also replaces `.control-glass/evidence-latest.json`. Records are published atomically without overwriting an existing run ID. History is excluded from the source digest and does not change verification inputs. Records are retained until explicitly removed; `--limit` controls display, not retention. Reports contain redacted command output and diagnostic text. Valid structural IDs, schema/version fields, timestamps and provenance hashes remain intact during redaction.

Run `control-glass init` to create or refresh the [managed Git ignore rules](01-getting-started.md). The rules cover the project root's `.control-glass/` contents, including evidence, the history index, cache, dependency graph and benchmarks, with an exception for `.control-glass/tdd-lock.json`. They also exclude temporary `.control-glass-sync-*/` directories. Standalone `sync-vendors` leaves `.gitignore` unchanged.

Evidence stores at most 128 KiB per command stream and 256 KiB of streams per gate. Logs are redacted before shortening. When a stream exceeds its budget, the report retains the beginning and end where space permits and sets `outputTruncated: true` on the command. The exit code and pass/fail result are unchanged. Writers and history readers use the same 16 MiB limit for the serialized report. A report that still exceeds that limit fails publication with `ARTIFACT_SIZE_LIMIT_EXCEEDED`.

`verify --json` emits exactly one JSON document on stdout with no progress output. It returns exit code 0 for success and 1 for failed verification. Argument or publication errors return a JSON error with `schemaVersion`, `overallPassed: false` and `error: { code, message }`; such an error may have no run ID. A publication failure is an operation failure even if all gates passed. A history record may already exist if publishing the latest pointer subsequently fails.

History lists newest timestamps first, using run ID as a tie breaker. The default limit is 20 and valid limits are integers from 1 through 100. `--run` and `--limit` are mutually exclusive. Retrieving a failed historical run succeeds with exit code 0 because retrieval itself succeeded; inspect the report's `overallPassed` to determine its verification outcome.

Readers validate record schema and embedded ID against the requested filename. Malformed records make listing unsuccessful with `INVALID_EVIDENCE_RECORD`, while valid runs remain visible. Unsupported schemas and missing records fail direct reads. Symlinked evidence directories and record paths are refused. Legacy `evidence-latest.json` files remain untouched and are not backfilled into history.

History readers check command exit codes, gate statuses, findings and errors for consistency with the recorded outcome. Each verification refreshes the summary index in `.control-glass/evidence/history.idx`. Listing checks file metadata and reads the full records for the requested page and for entries that are new, changed or missing from the index. Older workspaces can list their runs immediately. To validate every record independently of the index, run `control-glass history audit --json` or call `auditEvidenceHistory(projectRoot)`. The audit returns all valid summaries and exits with code 1 if it finds an invalid record.

Compare two saved reports by supplying the baseline first and the comparison run second.

If either record lacks a SHA-256 digest, the CLI shows `unknown` for the source comparison. JSON and MCP return `sourceChanged: null`. Two available digests produce a boolean.

```bash
control-glass history compare "$BEFORE_RUN_ID" "$AFTER_RUN_ID"
control-glass history compare "$BEFORE_RUN_ID" "$AFTER_RUN_ID" --json
```

The report includes overall outcomes, review tiers, whether the source digest changed, and gate status before and after. Timing deltas are calculated as after minus before. A positive delta means the second run took longer. Per-gate timings are the sum of recorded command durations. A gate without timings has a `null` duration, and comparison of timings requires values on both sides. Comparison reads the two selected records and returns exit code 0 even if a saved run failed. Invalid arguments, missing records, and invalid records return exit code 1. The report omits raw command logs.

## Library and MCP

```typescript
import {
  runDoctor, previewDeslop, runControlGlass,
  listEvidenceHistory, readEvidenceRun, compareEvidenceRuns, createRunId
} from "control-glass";

const readiness = runDoctor(projectRoot);
const preview = previewDeslop(projectRoot, { changedOnly: true });
const evidence = runControlGlass(projectRoot, { silent: true });
const history = listEvidenceHistory(projectRoot, { limit: 10 });
const parsed = createRunId(evidence.runId);
if (parsed.ok) {
  const stored = readEvidenceRun(projectRoot, parsed.value);
}
const baseline = createRunId(beforeRunId);
if (baseline.ok) {
  const comparison = compareEvidenceRuns(projectRoot, baseline.value, evidence.runId);
}
```

`RunId` is a branded type; `createRunId` rejects invalid or traversal input and normalizes valid uppercase UUIDs. Synchronous library calls return reports or throw on invalid arguments, unsafe paths and persistence errors.

| MCP tool | Arguments | Result |
| --- | --- | --- |
| `control_glass_doctor` | `{}` | Doctor report; `isError` reflects readiness |
| `control_glass_deslop` | `{ "preview": true, "changedOnly": true }` | Preview limited to Git changes. Omit `changedOnly` for the full preview. |
| `control_glass_verify_gates` | Optional `baseRef`, `headRef` | Full versioned evidence; `isError` reflects verification |
| `control_glass_evidence_history` | Optional `limit` or `runId` | History list or complete report; `isError` reflects retrieval, including list corruption |
| `control_glass_evidence_audit` | None | Complete validation of all saved records with valid summaries and per-file issues |
| `control_glass_evidence_compare` | `beforeRunId`, `afterRunId` | Status, provenance and timing deltas for two saved runs |

Invalid MCP arguments return JSON-RPC error `-32602`. Reading a failed historical run returns `isError: false`. MCP tool responses remain JSON text content and do not write protocol progress to stdout.
