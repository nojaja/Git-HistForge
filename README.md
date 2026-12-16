[English](README.md) | [日本語](README.ja.md)

# Git-HistForge — Git History Rewrite & Verification GUI

A standalone desktop GUI editor for safely rewriting, scrubbing, and reorganizing Git repository history with per-commit build/test verification.

Git-HistForge clones a target repository into a local workspace, lets you plan history rewrites across all branches while preserving the commit DAG, replays commits step by step, runs automated build/test tasks at each rewritten commit, and pauses on failure or conflict so you can fix files in your external editor before retrying.

## Key Features

- **Non-Destructive Local Copy Workflow**: Accepts remote URLs (`HTTPS` / `SSH`) or local directory paths and builds a clean rewritten repository locally. The output repository leaves `origin` unset so you always review the final history and run `git push --force` manually.
- **Full DAG & Multi-Branch Support**: Rewrites multiple or all local branches while preserving merge commit topology and remapping lightweight and annotated tags (GPG/SSH signatures are stripped upon rewrite).
- **Precision History Editing**:
  - Cross-history string replacement (plain text with case sensitivity toggle, regex, multiple rules) across text file contents (auto-skipping binaries), file/directory paths, commit messages, and author/committer names & emails.
  - Permanent file removal from initial introduction using exact paths or glob patterns, with configurable empty-commit handling.
  - Consecutive two-commit squashing (chainable) with branch-split safety checks and reference migration warnings.
  - Preservation and per-commit editing of author/committer metadata (name, email, timestamps) and commit messages.
- **Per-Commit Verification & Manual Intervention Loop**:
  - Execute in-repo commands (at that commit's snapshot) or external verification scripts placed under `workspace/script/`.
  - Automatic pause on verification failure or patch conflict; modify files with your preferred external editor (e.g., VS Code), review dirty files in the GUI, and retry the commit cleanly.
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
```

## Documentation

See [`docs/INDEX.md`](docs/INDEX.md) for the complete architecture, domain rules, ADRs, and functional specifications.