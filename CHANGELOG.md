# Changelog

## Unreleased
- Safe Hook-field writeback modes, including assistant-output-only capture.
- Agent-derived, session-fixed write metadata with durable required-field backlogs.
- Configurable memory/profile/skill Dream tasks and custom instructions.

## 0.1.0
- Initial release: Claude Code memory plugin backed by Tablestore memory service.
- Auto-retrieval (UserPromptSubmit), writeback (Stop), Dream consolidation (SessionEnd).
- MCP tools (search_memory / add_memory / consolidate_memory), slash commands, CLI (search/add/doctor/dream).
- API Key and AccessKey auth; global per-user scope; explicit endpoint+instance.
