# retrom-project

Workspace management repository for bootstrapping and operating a multi-repository Retrom development environment.

Root Git tracks only workspace bootstrap metadata, management scripts, and shared agent rules/skills. All child repositories under `project/` and `.worktree/` remain independent, Git-ignored repositories and are never added as submodules.

## Quick start

Initialize GitHub SSH credentials first, then run commands as a regular non-root user (never with `sudo`):

```bash
git clone git@github.com:retrom-project/retrom-project.git
cd retrom-project
make init
make install-deps
make dev
```

- Standard development runs at `http://localhost:4000`.
- PFB environments share the local gateway on `http://localhost:3000` (`http://<pfb-id>.localhost:3000`), so baseline and PFB stacks can run concurrently.

## Layout

```text
retrom-project/
├── manifest.yaml             # Retrom bootstrap entry and catalog path
├── Makefile                  # Workspace bootstrap, inspection, and command forwarding
├── AGENTS.md                 # Workspace ownership and development workflow rules
├── CLAUDE.md                 # Imports AGENTS.md for Claude Code
├── .codex/                   # Shared AI skills and prompts
├── .claude/skills            # Symlink to .codex/skills
├── .pfb/                     # Ignored: shared PFB registry, locks, and gateway config
├── .cache/runtime-providers/ # Ignored: shared verified Provider download cache
├── .worktree/                # Ignored: isolated PFB worktrees
└── project/                  # Ignored: baseline child repositories
    ├── retrom/
    ├── retrom-runtime/
    ├── retrom-core/
    └── retrom-other/
```

## Workspace commands

### Baseline

```bash
make init           # Clone Retrom, then all repositories in its workspace/manifest.yaml
make status         # Show child branches, commits, and dirty state
make check          # Validate catalog checkouts and origins
make update         # Baseline-only safe fetch/update across catalog checkouts
make install-deps   # Install Retrom and retrom-runtime dependencies
make dev            # Start the baseline development stack (port 4000)
```

`make update` only updates clean baseline default branches and never modifies PFB worktrees. Removed catalog entries stay on disk.

### Isolated PFB workflows

Prepare isolated source worktrees under `.worktree/<name>/project/` without modifying baseline checkouts:

```bash
# Prepare Retrom plus only the exact dependency repository IDs needed
make init PFB=<name> REPOS="retrom-runtime <core-id>"
make validate PFB=<name>
make check PFB=<name> REPOS="retrom-runtime <core-id>"
make status PFB=<name>

# Inspect, operate, and retire PFB environments
make pfb-list
make pfb-status PFB=<name>
make pfb-remove PFB=<name>
```

- `REPOS` selects exact repository IDs without expanding dependency edges (Retrom is always included). Omit `REPOS` to include all catalog entries.
- `make pfb-list` reports each PFB's branch, creation time, status (`DIRTY` if any worktree has local changes or unpushed commits), ID, and URL.
- Each PFB stores persistent state under `.worktree/<name>/project/retrom/.pfb/workspace/` and must reside on a local Linux filesystem (not WSL `/mnt/c` or Windows mounts).
- `make pfb-remove PFB=<name>` verifies every worktree is clean, prompts for confirmation, removes the PFB runtime/workspace/worktrees, and preserves local Git branches, the shared gateway, and `.cache/runtime-providers/`.
- Target a specific PFB Retrom checkout directly via `make RETROM_DIR="$PWD/.worktree/<name>/project/retrom" pfb-<action> PFB=<name>` (including `pfb-data-reset` or `pfb-migrate-storage` when needed).

### Shared Provider cache

Formal Provider downloads are cached once under `.cache/runtime-providers/` and shared across baseline and PFB environments, while each environment manages its own active installation:

```bash
make runtime-provider-prepare PFB=<name>
make runtime-provider-cache-import SOURCE_ROOT=/absolute/path/to/.cache/runtime-providers
```

Set `RETROM_PROVIDER_CACHE_ROOT` to override the shared cache directory.

## Catalog ownership

- Root `manifest.yaml` only bootstraps Retrom.
- Retrom's `workspace/manifest.yaml` (parsed by its `workspace/catalog.py`) is the single source of truth for `retrom-runtime`, core forks, supporting repositories, maintenance branches, and dependency edges.
- Add or update child repository entries in the owning Retrom branch's `workspace/manifest.yaml`, not in this repository. Runtime production artifacts remain pinned independently in Retrom.
