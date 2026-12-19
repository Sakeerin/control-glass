# 04 — Multi-Vendor AI Support (Claude, OpenAI, Gemini, Cursor, Copilot, Windsurf & MCP)

`control-glass` is 100% vendor-agnostic. Whether a developer on your team uses **Anthropic Claude Code**, **OpenAI Codex / ChatGPT**, **Google Gemini / Antigravity**, **Cursor**, **GitHub Copilot**, or **Windsurf**, `control-glass` enforces the exact same **Michelin Kitchen** playbooks and 7 verification stages.

---

## 1. One-Command Multi-Vendor Config Sync (`npx control-glass sync-vendors`)

Different AI agents read different instruction files and slash-command directories. Running:

```bash
npx control-glass sync-vendors
```
*(or `npx control-glass init`)* automatically generates and keeps in sync:

| AI Vendor / Tool | Generated Files | How to Use |
| :--- | :--- | :--- |
| **Anthropic Claude Code** | `CLAUDE.md`<br>`.claude/commands/control-glass-mode.md`<br>`.claude/commands/interrogate.md`<br>`.claude/commands/deslop.md`<br>`.claude/commands/arena.md` | Type `/project:control-glass-mode`, `/project:interrogate`, `/project:deslop`, or `/project:arena` directly inside Claude Code CLI |
| **OpenAI Codex / Agents** | `AGENTS.md` | Automatically loaded by OpenAI Codex CLI and OpenAI Agents |
| **Cursor IDE** | `.cursor/rules/control-glass.mdc`<br>`plugin.json` | Automatically active across all files (`alwaysApply: true`) + `/control-glass-mode` skill |
| **GitHub Copilot** | `.github/copilot-instructions.md` | Automatically injected into GitHub Copilot Chat & Workspace |
| **Windsurf** | `.windsurfrules` | Automatically enforced by Windsurf Cascade agent |
| **Google Antigravity** | `.agent/rules/` & `.agent/skills/`<br>`plugin.json` | Native plugin & skill integration (`/control-glass-mode`) |

Both `init` and `sync-vendors` install `assets/logo.svg` with the bundled `plugin.json`. Rerun either command to restore a missing logo in an existing Control Glass installation. Existing logos and custom logo paths are preserved.

### What happens if a sync fails

`npm run sync:vendors` and `control-glass sync-vendors` check the full set of destinations before publishing changes. Invalid MCP configuration, ambiguous managed markers, linked destinations or a conflicting local copy of a skill or agent stop the sync. Both commands exit with an error. Resolve the reported paths and retry. On a conflict, the library returns the conflict list with empty `generatedFiles` and `syncedTargets`. The vendor step runs before `init` creates its other files or lock.

Sync stages changed files and copies of their originals in a temporary project directory. Before each replacement it checks the destination again. If publication fails, it restores earlier files and removes newly created files and empty directories. A detected concurrent edit is preserved. If restoration fails, `VENDOR_SYNC_ROLLBACK_FAILED` lists the affected paths and any retained original copies. Review these copies before retrying and keep them private because MCP settings can contain credentials.

Rollback handles errors caught by the running process. Each file is replaced separately, so other processes can see intermediate changes. A power loss or forced termination can interrupt recovery.

---

## 2. Universal MCP Server (`npx control-glass mcp`)

Any AI desktop app, IDE, or agent framework that supports the **Model Context Protocol (MCP)**—including **Claude Desktop**, **Claude Code**, **OpenAI Agents SDK**, **Cursor**, and **Antigravity**—can connect to `control-glass` as a native MCP tool server.

Add this to your client's `mcp_config.json` or `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "control-glass": {
      "command": "npx",
      "args": ["control-glass", "mcp"]
    }
  }
}
```

### Exposed MCP Native Tools:
- `control_glass_verify_gates` — Runs the complete CLI pipeline, including configured static checks, Deslop, safety, trusted TDD locks, tests, and diff classification.
- `control_glass_map_dependencies` — Builds the AST Dependency & Export Graph (`.control-glass/dependency-graph.json`).
- `control_glass_deslop` — Scans slop; `preview: true` returns a validated comment-cleanup patch and `fix: true` applies cleanup. The two options are mutually exclusive.
- `control_glass_doctor` — Diagnoses runtime, parser and tool readiness without executing project scripts.
- `control_glass_evidence_history` — Lists recorded runs or retrieves complete evidence by validated run ID.
- `control_glass_evidence_compare` — Compares overall status, gate results, and timings for two saved runs.
- `control_glass_diff_tier` — Computes blast radius and returns `Tier 0`, `Tier 1`, or `Tier 2`.
- `control_glass_bench` — Runs empirical ops/sec and V8 heap benchmarks.

---

## 3. Multi-Vendor LLM Gateway API (`src/vendors/llm-gateway.ts`)

For programmatic multi-model workflows (such as pitting **Claude** against **OpenAI GPT** or **Google Gemini** in `/arena` or running cross-vendor `/interrogate` reviews), import the type-safe gateway directly from `control-glass`:

```typescript
import {
  createVendorModelConfig,
  buildVendorRequestPayload,
  createNonEmptyText
} from "control-glass";

const claude = createVendorModelConfig("anthropic", "claude-sonnet-4-6");
const openai = createVendorModelConfig("openai", "gpt-4o");
const gemini = createVendorModelConfig("gemini", "gemini-2.5-pro");
const localOllama = createVendorModelConfig("openai-compatible", "deepseek-r1");
```

Check active vendor environment keys at any time via:
```bash
npx control-glass vendors
```

The Anthropic default is `claude-sonnet-4-6`. Both configuration creation and payload building reject the retired `claude-3-7-sonnet-latest` and `claude-3-7-sonnet-20250219` IDs with `RETIRED_VENDOR_MODEL` when targeting `api.anthropic.com`. Custom endpoints retain independent model selection because partner model lifecycles differ. This is an offline check of known retired IDs, not a network availability check. See [Anthropic model deprecations](https://platform.claude.com/docs/en/about-claude/model-deprecations).

The LLM adapter builds provider-specific request payloads. HTTP transport, streaming, retries, and response processing belong to the caller. See [verification contract and migration](06-verification-contract.md) for MCP, lock approval, and consumer CI behavior.
