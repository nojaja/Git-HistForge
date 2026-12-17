[English](README.md) | [日本語](README.ja.md)

# Git-HistForge — Git History Rewrite & Verification GUI

A standalone desktop GUI editor for safely rewriting, scrubbing, and reorganizing Git repository history with per-commit build/test verification.

Git-HistForge clones a target repository into a local workspace, lets you plan history rewrites across all branches while preserving the commit DAG, replays commits step by step, runs automated build/test tasks at each rewritten commit, and pauses on failure or conflict so you can fix files in your external editor before retrying.

## Key Features

- **Non-Destructive Local Copy Workflow**: Accepts remote URLs (`HTTPS` / `SSH`) or local directory paths and builds a clean rewritten repository locally. The output repository leaves `origin` unset so you always review the final history and run `git push --force` manually.
- **Full DAG & Multi-Branch Support**: Rewrites multiple or all local branches while preserving merge commit topology and remapping lightweight and annotated tags (GPG/SSH signatures are stripped upon rewrite).
- **Precision History Editing**:
  - Cross-history string replacement (plain text with case sensitivity toggle, regex, multiple rules) across text file contents (auto-skipping binaries), file/directory paths, commit messages, and author/committer names & emails.
  - Permanent file removal from initial introduction using exact paths or glob patterns, with configurable empty-commit handling. Search every path that ever appeared in the history (substring or glob) and add removal rules from the results.
  - Consecutive two-commit squashing (chainable) with branch-split safety checks and reference migration warnings.
  - Preservation and per-commit editing of author/committer metadata (name, email, timestamps) and commit messages.
- **Per-Commit Verification & Manual Intervention Loop**:
  - Execute in-repo commands (at that commit's snapshot) or external verification scripts placed under `workspace/script/`.
  - Automatic pause on verification failure or patch conflict; modify files with your preferred external editor (e.g., VS Code), review dirty files in the GUI, and retry the commit cleanly. Once finished, open the output repository in your editor, file manager, or terminal.
- **History Graph & Before/After Comparison**: Browse the commit graph of the source, the predicted result of your plan, and the rewritten output side by side (row-aligned or independent), with commit details and read-only diffs. The plan view marks how each commit is affected (direct, propagated, dropped, squashed) and lets you pick manual verification targets right on the graph.
- **MCP Server for Agents (opt-in)**: An MCP (Streamable HTTP) server inside the app lets development agents perform the same operations as the GUI. It is disabled by default, listens on `127.0.0.1` only, and requires a bearer token. It never pushes or configures remotes.
- **Resumable Sessions**: Persists plans, progress, SHA mappings, and logs as JSON/JSONL inside the workspace so long-running rewrites can be resumed after closing the app.

## Tech Stack

- **Desktop Runtime**: Electron + TypeScript (`electron-vite`)
- **Frontend**: Vue 3 (`<script setup>`, TypeScript, Pinia)
- **Git Engine**: Local `git` CLI via child process orchestration
- **Packaging**: `electron-builder` (Windows Installer / Portable EXE, Linux AppImage definition)

## Prerequisites

- Node.js 22.12 or later (LTS)
- `git` CLI **2.38 or later** installed and available on `PATH`
- Existing OS/Git authentication setup (SSH Agent, Git Credential Manager, etc.) for private remote repositories

## Quick Start

```bash
# Install dependencies
npm install

# Run in development mode
npm run dev

# Type check (main / preload / renderer)
npm run typecheck

# Lint
npm run lint

# Run unit + integration tests (integration tests use the real git CLI)
npm test

# Bundle the app only (no installer)
npm run build:app

# Build distributable packages (typecheck + bundle + electron-builder)
npm run build

# Full quality gate (type check, Biome, ESLint, dependency rules, duplication, tests + coverage, audit, build, docs)
npm run qa
```

## Packaging

`npm run build` packages the app for the current platform into `release/<version>/`.

- **Windows**: an NSIS installer (`Git-HistForge-Setup-<version>-x64.exe`, per-user install with a selectable directory) and a portable executable (`Git-HistForge-Portable-<version>-x64.exe`).
- **Linux**: an AppImage definition is included. Run `npm run build` on Linux to produce it (Linux support is not verified on real machines).
- The packages are not code-signed, use the default Electron icon, and are not published anywhere (no auto-update).

## Using the MCP Server

1. Click **設定** (Settings) in the header and enable the MCP server in the **MCP 接続** section. The access token is generated on first enable. The status bar shows `MCP: 待ち受け中 127.0.0.1:<port>` (listening). The GUI labels are in Japanese.
2. Click **接続設定をコピー** (copy connection settings) and add the copied JSON (`http://127.0.0.1:<port>/mcp` with an `Authorization: Bearer <token>` header) to your MCP client.
3. Operations that cannot be undone (finalize, abort, skip verification, reset) and registering verification commands require `confirm: true`.

Regenerating the token disconnects all MCP sessions. See [`docs/specs/mcp-interface.md`](docs/specs/mcp-interface.md) for the tool list.

## Documentation

See [`docs/INDEX.md`](docs/INDEX.md) for the complete architecture, domain rules, ADRs, and functional specifications.