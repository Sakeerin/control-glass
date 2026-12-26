# Verification contract and migration

`control-glass verify` and `control_glass_verify_gates` execute the same seven-stage pipeline. The library returns evidence instead of terminating its host process. The CLI sets a failing exit status when evidence is unsuccessful, and MCP returns `isError: true`. Each run now carries a UUID `runId` and `schemaVersion`, with full retained history and an optional single-document `verify --json` output. See [operational tools](07-operational-tools.md) for preflight, preview, history and migration behavior.

## Required checks fail closed

Missing executables, invalid configuration, unavailable diff information, failed commands, and required checks without commands prevent overall success. A skipped check is not a pass. Evidence records each executed command, output, duration, and status, together with the source digest, Git HEAD, Node version, and Control Glass version.

Each command execution also records separate `stdout`, `stderr`, and `exitCode` fields. Successful commands retain their stderr diagnostics. Both streams are redacted before recording; the combined `output` remains available for existing clients. The combined output groups stdout and stderr rather than reconstructing their chronological interleaving. An unavailable exit status is `null` and cannot pass the command gate.

Command output and evidence text are redacted before being returned by the library or saved to disk. MCP tool payloads and CLI errors use the same redaction rules. Recognized API/cloud tokens, complete private-key blocks, and values of environment variables whose names contain `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, or `CREDENTIAL` are replaced with `[REDACTED]`, including JSON-escaped credential values. Redaction preserves pass/fail results. It covers these recognized patterns and known environment credentials; arbitrary secrets with unrelated formats and names require additional rules.

Safety scanning and output redaction share the token policy in `secret-patterns.ts`. It recognizes OpenAI/Anthropic-style `sk-` keys, GitHub classic, fine-grained, OAuth, user, installation/JWT and refresh token shapes, AWS access-key IDs, and private-key headers including encrypted PEM keys. The redactor removes complete private-key blocks, including their bodies. These are offline pattern checks, not credential validity checks.

Evidence, dependency graphs, and benchmark reports are published through uniquely named temporary files and atomic replacement. Concurrent verification processes can complete independently; the latest report belongs to the last completed publication. The latest artifact is a single report rather than a merged execution history. Temporary files are removed after successful or failed publication.

Node projects use their existing `npm test` script. TypeScript projects with `tsconfig.json` use the installed TypeScript compiler. Python uses `mypy` and `pytest`; Go uses `go vet` and `go test`; PHP uses the project's PHPStan and PHPUnit executables. Declare and install these tools in the consumer project.

Dune checks every in-scope Go file for valid UTF-8, a package clause and Go syntax, even without a root `go.mod` or with Node-only commands. It sends source to `gofmt -e` on stdin without modifying files. Keep `gofmt` on `PATH`. If parsing fails or the tool cannot run, `lint` and `verify` report `DUNE_INVALID_SYNTAX`. Evidence includes the file and the first diagnostic line when available. Dune skips `_test.go` and ignored directories. Configure `go vet` and `go test` for type checks and test coverage.

Override command selection explicitly with `control-glass.config.json`:

```json
{
  "staticCheckCommands": ["npm run typecheck"],
  "testCommands": ["npm test"],
  "timeoutMs": 120000
}
```

Commands execute with the project's privileges. Keep this configuration under review. Do not point the test command back at `verify`, which would recurse. Empty command lists leave the required gate skipped and unsuccessful.

This repository's test script caps Vitest at four workers to bound contention between Git-heavy integration tests and native compilers. Existing assertions and test timeouts remain intact. Consumer projects retain their own test-runner settings.

## Evidence input digest

`provenance.sourceTreeHash` uses a separate inventory that includes every regular workspace file, regardless of extension. It covers workflows and actions, YAML/TOML/INI/CFG/XML configuration, native manifests and lock files, policy and skill documents, executable scripts, extensionless files, and binary assets. Untracked and Git-ignored input files are included, such as local `.env` files.

The following directory names are excluded at every depth:

| Category | Excluded directories |
| :--- | :--- |
| Git and generated verification artifacts | `.git`, `.control-glass` |
| Dependencies and environments | `node_modules`, `vendor`, `.venv`, `venv` |
| Build output and caches | `dist`, `coverage`, `.next`, `.nuxt`, `.cache`, `__pycache__`, `.mypy_cache`, `.pytest_cache`, `.ruff_cache`, `.tox` |

The `.control-glass/tdd-lock.json` input is included explicitly. Git's `.git` pointer file used by worktrees is excluded along with Git directories. Generated evidence, dependency graphs, and benchmark reports remain outside the digest, so repeated verification stays stable.

The v2 digest sorts normalized relative paths and combines each path with the SHA-256 of that file's raw bytes under the `control-glass-provenance-v2` domain tag. Per-file digests prevent embedded binary separators from making one file indistinguishable from several file records. Adding, deleting, or renaming an included file changes the digest, as does editing its contents. Absolute checkout locations do not affect it; byte differences, including line endings, do.

Verification compares the input digest before and after running its checks. Changes to any included input block successful evidence with `SOURCE_CHANGED_DURING_VERIFICATION`. Put generated command output in an excluded output or cache directory. Unreadable inputs and symlinks within the included scope fail provenance instead of being silently omitted; excluded dependency and output links remain outside that scope.

The broader inventory and v2 record format change existing digest values. Generate fresh evidence after upgrading. Source analysis retains its language-specific file-selection rules.

## Safety scanning scope

Safety scanning inspects regular text files outside the dependency, output, Git, and cache directories listed above, regardless of extension. Workflows, native configuration, scripts, JavaScript, extensionless files, documentation, and private-key files are included. UTF-8 text, UTF-8 BOM, and BOM-marked UTF-16 LE/BE text are decoded before scanning. Malformed BOM-marked text fails verification. Other inputs with NUL bytes or invalid UTF-8 are treated as binary and excluded from text scanning; the provenance digest still covers included binary inputs.

Secret detection applies to documentation as well as executable/configuration files. Markdown, MDX, and reStructuredText are treated as prose for destructive-command and dynamic-evaluation examples. Findings identify the file, line, category, and rule description without reproducing the matched credential.

## Review the entire change

Use an explicit PR base and head:

```sh
control-glass verify --base origin/main --head HEAD
control-glass diff --base origin/main --head HEAD
```

CI sets `CONTROL_GLASS_BASE_REF` and `CONTROL_GLASS_HEAD_REF`. The classifier compares the merge base with the requested head and includes both paths of a rename. Local checks without an explicit range inspect staged, unstaged, and untracked changes. They do not infer a PR from the most recent commit.

An explicit verification head must resolve to the checked-out commit with a clean Git index and working tree, including non-ignored untracked files. A mismatch (`HEAD_MISMATCH`) or pending changes (`DIRTY_TARGET_SNAPSHOT`) block configured commands. To inspect a historical range without checking it out, use `diff`. For the default GitHub Actions checkout, set `CONTROL_GLASS_HEAD_REF` to `github.sha`, including the synthetic merge commit on pull requests. Update older installed workflows that select the PR branch SHA.

Evidence records the resolved `baseCommit`, `mergeBase`, `requestedHead`, initial `gitHead` and `workingTreeDirty`. A stable clean snapshot sets `snapshotVerified` and `verifiedHead`. Check `overallPassed` separately for gate outcomes. Local verification without an explicit head can exercise pending work and leaves `verifiedHead` null for dirty trees.

Verification checks the repository-wide Git index before and after running gates. Entries marked `assume-unchanged` or `skip-worktree` cause `GIT_INDEX_FLAGS_UNSAFE`, even when their content matches HEAD. This includes sparse checkouts using those flags. An unreadable index listing causes `GIT_INDEX_FLAGS_UNAVAILABLE`. Either error blocks auto-merge. An initial error prevents configured commands from running. Inspect `git ls-files -v` at the repository root for lowercase tags or `S`. Use a full checkout for verification. Control Glass leaves the flags unchanged.

An independent worker watches project directories, the test lock, Git index, HEAD, current branch ref and packed refs while the gates run. Observed writes, renames or replacements invalidate the snapshot even if restored before the final comparison. Source events raise `SOURCE_CHANGED_DURING_VERIFICATION` and Git events raise `GIT_SNAPSHOT_CHANGED`. Keep generated files in excluded build or cache directories. Ordinary files named `coverage`, `dist` or other excluded directory names remain monitored. If a new entry disappears before its type can be determined, the worker treats it as a potential source change. Avoid staging, switching branches or refreshing the index concurrently. Even a rewrite with identical content can invalidate a run.

Verification fails with `VERIFICATION_MONITOR_UNAVAILABLE` if the watcher cannot start, reports an error or fails to acknowledge shutdown. Check directory permissions and OS watch limits. Source hashes and Git status comparisons still run. Filesystem notifications can be lost or delayed, especially on network filesystems. For high-assurance verification, use an isolated checkout with no concurrent writers.

Formatting eligibility requires matching syntax across the relevant baseline, range head, staged blob and working file. Mode changes or unavailable staged content require review. Explicit file lists and historical ranges on a different checkout cannot authorize auto-merge.

Local verification can mark staged, unstaged or base-only UI formatting changes eligible when every gate passes. This decision covers the checked inputs. A dirty working tree retains `snapshotVerified: false` and `verifiedHead: null`. To check a specific commit, supply both `--base` and `--head` on a clean checkout.

Control Glass checks the review decision before publishing evidence and when reading a full record. Tier 1 requires owner review and Tier 2 requires expert review. A blocked diff, empty change list, failed gate or higher-risk impacted feature cannot support automatic approval. Legacy manual reviews remain readable. Older automatic approvals missing snapshot context require fresh verification. Use `history audit` to check all stored records. This checks internal consistency without replaying historical source analysis or authenticating the record's origin.

Range classification uses Git's three-dot comparison and a working-tree status query. Merge-base content lookup is deferred until a UI formatting assessment needs it; critical ranges require at most two Git subprocesses per classification. This avoids caching Git state across separate calls while reducing repeated process startup.

Unavailable Git data blocks approval. Unregistered backend files receive at least Tier 1 even when changed alongside registered Tier 0 UI files. Critical contracts, verification code, policies, locks, and workflow changes require Tier 2. A Tier 0 classification alone does not authorize a merge; the full verification engine must supply successful gate results.

UI logic requires at least Tier 1, including features declared as Tier 0. Automatic eligibility requires a verified formatting-only change to existing TypeScript/TSX UI files: both versions must parse, contain no source comments, and produce identical canonical syntax. Type changes, JSX text changes, automatic-semicolon changes, additions, deletions, and renames require review. An explicit filename-only report can retain its advisory Tier 0 classification when content is unavailable, but never grants automatic approval. Requested commit versions and pending working-tree changes are both considered.

The `verify` and `diff` commands share strict parsing for `--base` and `--head`. Missing values, repeated flags, and unknown arguments fail before verification or classification starts.

An explicit head requires an effective base from the API/CLI or the current project's environment. Without one, local classification fails with `HEAD_REQUIRES_BASE_REF`; CI retains `CI_REQUIRES_EXPLICIT_BASE_REF`. A head is never silently discarded in favor of working-tree changes.

## Freeze tests explicitly

During an approved Phase 1, write requirements and failing tests, then run:

```sh
npm run lock:tests
```

For an installed consumer CLI, use:

```sh
control-glass lock --phase=spec-freeze
```

The explicit freeze writes a manifest and a local receipt in Git metadata, bound to the current HEAD and manifest digest. Re-running `init` preserves an existing manifest. MCP does not expose a tool that rewrites test locks.

The lock includes named test/contract files and every regular file under `test`, `tests`, `__tests__`, `spec`, `specs`, `fixtures`, and `__fixtures__` directories at any depth, subject to the inventory exclusions above. Helpers, expected data, and binary fixtures are protected against edits, additions, deletion, and renaming. Decoded text normalizes CRLF to LF for hashing; binary and malformed text inputs use their exact bytes.

Declare additional files outside those directories with `"testLockFiles": ["support/expected.json"]` in `control-glass.config.json` before freezing. This also locks the selecting configuration. Entries must identify existing regular files inside the included workspace inventory; absolute, escaping, missing, symlinked, and excluded dependency/output paths are rejected before the previous manifest is overwritten. No glob expansion occurs. Existing projects must approve a new Phase 1 freeze to cover newly included inputs.

Verification compares the manifest against the trusted baseline. An explicit API/MCP `baseRef` or CLI `--base` is also passed to the TDD guard. For the current project, `CONTROL_GLASS_LOCK_BASE_REF` selects a distinct trusted lock baseline; otherwise an explicit base takes precedence over `CONTROL_GLASS_BASE_REF`, with `HEAD` used only when no base is supplied. Another project's verification does not inherit the current project's environment references.

Locally, a matching Phase 1 receipt authorizes the pending specification change. CI ignores local receipts. If a PR intentionally changes the lock, a trusted maintainer must configure the repository variable `CONTROL_GLASS_APPROVED_LOCK_SHA256` with the SHA-256 digest of the exact approved manifest, with CRLF normalized to LF. The generated workflow passes this variable into verification.

A hash alone does not establish who approved a specification. Protect the base branch, the workflow, and the repository variable. The local receipt supports the development workflow; the CI baseline and externally controlled digest establish the approval boundary.

## Preserve consumer configuration

Vendor sync updates marked Control Glass sections while preserving other instructions. MCP configuration is merged without removing other servers or replacing an existing custom Control Glass server. Packaged skills are copied to `skills/` and `.agent/skills/`; modified skill files are preserved and reported as conflicts.

Hook installation saves an existing hook as `pre-commit.control-glass-original` and chains it. It refuses to replace an unmanaged workflow. The generated CI installs required language tools and invokes the installed CLI for consumers; it does not assume consumer `verify` or `bench` npm scripts exist. PHP projects must declare PHPStan and PHPUnit in Composer. Review the generated workflow for project-specific dependency setup.

The pre-commit hook rejects tracked unstaged changes so verification sees the staged content. Configure the CI job as a required branch check to enforce the merge policy remotely.

## Source analysis boundaries

Source analysis covers supported language files, including root files and `cmd/`, while excluding dependencies, build output, and verification artifacts. TDD and safety use their broader inventories described above. TypeScript analysis resolves aliases, extensionless modules, TSX, reexports, import-equals declarations, native require aliases, computed `module["require"]` access, bound require arguments, and loaders produced by named or namespace `createRequire` imports from `node:module`. Native loader calls through `call` and literal-array `apply` arguments are tracked as well. Statically resolvable dynamic imports include parentheses, constant concatenations, and template expressions. Binding lookup respects lexical scope so application functions with similar names are not treated as native loaders. Unresolved dynamic references are listed in the graph's `unresolvedImports`; they fail boundary enforcement in restricted layers. Assertions containing `unknown` or `any`, including angle-bracket, parenthesized, and nested generic forms, are rejected.

Python imports are parsed with the native `ast` module, including semicolon-separated statements, continuations, parenthesized imports, and aliases. PHP uses its native tokenizer for strings, comments, heredoc terminators, and namespace import analysis. `python` and `php` with the tokenizer extension must be available on PATH when analyzing those languages. Python runs in isolated mode; PHP disables local INI loading and loads the tokenizer explicitly if needed. Project source is parsed as data and is never executed by either analyzer. Missing parsers and syntax errors fail analysis.

Python comment removal uses native token ranges and AST docstring classification, with UTF-8 input and UTF-16 offsets for JavaScript slicing. Triple-quoted executable expressions remain intact. Before autofix writes Python, the transformed source must parse and retain the same normalized executable AST after excluding docstrings and no-op `pass` statements. Invalid source, unavailable parsers, and failed validation leave that file unchanged. Shebangs and encoding declarations are preserved. PHP autofix also reparses the transformed source before writing it.

Comment removal preserves token separation and newlines. It retains active TypeScript compiler directives and JSX pragmas, along with Go `//go:` compiler/tooling directives, `//line` directives, and build constraints. TypeScript syntax checking includes declaration files without emitting them. Go preview and autofix pass source to `gofmt` on stdin for syntax checking. Required native static checks and tests remain responsible for type checking and runtime behavior. Review autofix diffs before committing.
