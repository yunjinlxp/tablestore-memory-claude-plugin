---
description: Run a Dream memory, profile, or skill task now
argument-hint: "[--uid <id>] [--task-type memory|profile|skill] [--instructions <text>] [--apply-mode proposal|safe_auto] [--wait]"
---
Trigger an offline Dream memory, profile, or skill task for the tenant. The
`--task-type` and `--instructions` options override configuration for this call
only. `--apply-mode` only applies to memory tasks.

!`node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" dream $ARGUMENTS`
