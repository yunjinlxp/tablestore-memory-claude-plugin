---
description: Diagnose Tablestore memory connectivity, capture, and Dream state
---
Run the memory doctor and show the JSON diagnostics. The report includes the writeback mode,
Dream task type and Dream configuration error, and each capture session's last-known Dream ID, status, and error.
Capture diagnostics include pending record and byte counts, uploaded batch count,
unresolved required metadata key names, expired pending record count, `capturePaused`, and
the last upload error. The `capture` diagnostics never show dynamic metadata values, session
tokens, prompt text, or output content.
Remote connectivity is checked with a bounded list request, but the report keeps `sample` empty,
returns only `sampleCount`, and reduces the store response to its configured name. It never includes
remote conversation content or metadata values.

!`node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" doctor`
