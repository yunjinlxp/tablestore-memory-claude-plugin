# Claude Memory Plugin Capture, Metadata, and Dream Optimization Design

## Goal

Improve the Claude Code memory plugin in three related areas:

1. Allow writeback to upload only the final assistant output, so Skill instructions, system context, and tool execution details are not sent to `AddMemories`.
2. Let the current Agent infer configured metadata such as `cluster` from the conversation, and attach that metadata only to `AddMemories` writes.
3. Make the Dream task type and Dream instructions configurable.

The plugin performs structural collection and orchestration. It does not identify profiles or skills during writeback; profile and skill extraction remain Dream responsibilities.

## Non-goals

- Metadata does not filter `SearchMemories` in this version.
- The plugin does not call a second model or an external resolver to infer metadata.
- The plugin does not use keywords or text patterns to guess whether content came from a Skill.
- Users and third-party Skills are not required to emit special tags or follow a new output format.
- This design does not add consumption or injection of `skill` and `profile` Dream results.

## Design summary

The optimized flow is:

```text
UserPromptSubmit                              Stop
       |                                       |
       | record real prompt                    | collect final assistant output
       | inject metadata field descriptions    |
       v                                       v
Agent infers configured metadata ---> session metadata state
                                           |
                         +-----------------+------------------+
                         |                                    |
                 required keys ready                 required keys missing
                         |                                    |
               flush pending + current                persist pending records
                         |                                    |
                         +------------ AddMemories <----------+
                                      with metadata

SearchMemories remains unchanged.
```

## 1. Safe writeback collection

### Capture modes

Add `TABLESTORE_MEMORY_WRITEBACK_MODE` / `writebackMode` with these values:

| Mode | Behavior |
| --- | --- |
| `conversation` | Save the real user prompt and final assistant output. This is the new default. |
| `assistant_output` | Save only the final assistant output. Intended for diagnosis reports and similar result-oriented sessions. |
| `legacy_transcript` | Preserve the existing transcript parsing behavior for compatibility. |

The safe modes use only trusted Hook fields:

- `UserPromptSubmit.prompt` or `user_prompt` for the real user input.
- `Stop.last_assistant_message` for the final assistant output.

They do not reconstruct writeback content from the full transcript. Skill expansion, system/developer instructions, tool calls, tool results, intermediate assistant fragments, and retrieved-memory context are therefore excluded structurally rather than detected by their text.

If a safe-mode event lacks the required Hook field, the plugin logs the omission and does not fall back to transcript parsing. This prevents an incomplete Hook payload from reintroducing Skill content.

### Captured records

Each captured record has a stable session-local sequence and stable message IDs. A record is persisted before the Hook considers it captured. This separates collection progress from remote upload progress and permits retries without rereading unsafe transcript content.

For `conversation`, one record contains one completed user/final-assistant pair. For `assistant_output`, one record contains the final assistant message only.

## 2. Agent-derived dynamic metadata

### Configuration

The configuration declares the keys the Agent should infer, not business-specific extraction rules:

```json
{
  "dynamicMetadata": {
    "cluster": {
      "description": "The cluster discussed by the current session",
      "required": true
    },
    "diagnosis_type": {
      "description": "The diagnosis category when it is clear from context",
      "required": false
    }
  }
}
```

An equivalent environment variable, `TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON`, accepts the object as JSON. Environment configuration takes precedence over file configuration.

### Agent interaction

The plugin registers a new MCP tool:

```text
set_memory_metadata(sessionToken, metadata)
```

While configured keys remain unresolved, `UserPromptSubmit` adds hidden context containing:

- an opaque token for the current Claude session;
- the allowed metadata keys;
- each key's description and required status;
- an instruction to call `set_memory_metadata` only when the value can be inferred from the existing conversation.

The Agent uses its current conversation understanding to call the tool. The plugin does not make an additional LLM request and does not ask the user to follow a convention.

The opaque token maps to a Claude `session_id` in shared plugin state, allowing the long-lived MCP process and short-lived Hook processes to coordinate without confusing concurrent sessions.

### Validation and session semantics

`set_memory_metadata`:

- accepts only configured keys and string values;
- trims and validates values against the service metadata limits;
- allows partial calls, so required keys may be resolved over multiple turns;
- treats writing the same value again as idempotent;
- rejects a different value after a key has been fixed for the session.

Metadata is session-scoped. The first accepted value for a key remains fixed for that session to prevent one conversation from drifting between clusters. Correcting a bad fixed value is an explicit operator action and is not performed automatically by the Agent.

Metadata is a data label, not an authorization boundary.

### Write-only effect

Resolved dynamic metadata is passed as the top-level `metadata` field of `AddMemories`.

It is not passed to:

- automatic `SearchMemories`;
- MCP `search_memory`;
- CLI `search`;
- Dream scope selection.

Retrieval behavior therefore remains tenant-wide exactly as it is today.

## 3. Pending writeback when required metadata is missing

### Required keys

If any configured required key is unresolved, the plugin:

1. persists the captured record in a per-session pending queue;
2. does not call `AddMemories` for that record;
3. continues telling the Agent which required keys remain unresolved;
4. flushes all pending records in original order after the required metadata becomes available.

The metadata discovered later is applied to all previously pending records from that session.

`SessionEnd` does not upload pending records without their required metadata. It leaves them on disk so a resumed session or an operator can complete the metadata later.

### Optional keys

Missing optional metadata never delays writeback. The record is uploaded immediately with the metadata known at that time. If an optional key is discovered later, it applies only to later writes; already uploaded memories are not rewritten.

When required and optional keys are both configured, only unresolved required keys gate the queue. At flush time, all currently known optional keys are also included.

### Queue safety

The pending queue is stored under `~/.tablestore-memory` using the existing cross-process lock and atomic-rename pattern. It has configurable byte, record-count, and retention limits.

If a queue limit is reached, the plugin keeps Claude fail-open but pauses additional memory capture for that session and emits a clear warning. It must not silently upload unlabelled data, silently truncate a record, or evict old pending data to make room.

Successfully uploaded batches are checkpointed and removed. A failure retries only the uncommitted suffix.

## 4. Respecting AddMemories limits

Every flush, including a backlog flush, obeys the service limits:

- no more than 20 messages per `AddMemories` call;
- no more than 32000 UTF-8 bytes of message content per call.

For `conversation`, user/assistant pairs remain together when they fit. This normally produces at most 10 complete turns per request. For `assistant_output`, up to 20 assistant messages may be batched when the byte limit permits.

An individual message larger than the request byte limit is split at UTF-8-safe paragraph or line boundaries. Its message metadata contains a stable chunk group ID, chunk index, and chunk count. No content is silently truncated.

The queue checkpoint advances only after a batch is accepted. Stable message IDs make retries deterministic.

Dream turn progress is based on successfully uploaded complete conversation turns, not locally queued turns. In `assistant_output` mode, automatic Dream progress uses successfully uploaded output records rather than user/assistant-pair counting.

## 5. Configurable Dream task type and instructions

### Configuration

Add:

| Environment variable | File key | Default |
| --- | --- | --- |
| `TABLESTORE_MEMORY_DREAM_TASK_TYPE` | `dreamTaskType` | `memory` |
| `TABLESTORE_MEMORY_DREAM_INSTRUCTIONS` | `dreamInstructions` | empty |
| `TABLESTORE_MEMORY_DREAM_INSTRUCTIONS_FILE` | `dreamInstructionsFile` | empty |

`dreamTaskType` accepts `memory`, `profile`, or `skill`.

Inline instructions and an instructions file are mutually exclusive. A relative file path is resolved relative to the configuration file. Instructions are read and validated before task creation and must fit the service's 4000-byte UTF-8 limit.

CLI and MCP explicit Dream calls may override `taskType` and instructions for a single call.

### Request construction

All Dream requests pass:

- the configured or overridden `taskType`;
- instructions through the service `instructions` field;
- `incremental=true` for automatic exact-session Dream tasks.

For `taskType=memory`, the plugin continues to send `applyMode` and confidence thresholds.

For `taskType=profile` or `taskType=skill`, the plugin omits `applyMode` and confidence thresholds because the service does not support them for these task types.

Dream progress is stored per session and task type. Changing from `memory` to `skill`, for example, must not reuse the `memory` task's watermark.

This design only creates and tracks Dream tasks. Downstream consumption of emitted profile or skill actions remains outside this change.

## 6. Components

The implementation should keep responsibilities separate:

- `config`: parse and validate capture mode, dynamic metadata schema, queue limits, Dream type, and instructions.
- `capture`: normalize Hook events into safe captured records without transcript fallback.
- `metadata state`: map opaque tokens to sessions and persist validated per-session metadata.
- `pending queue`: persist ordered captured records and checkpoint successful batches.
- `add`: batch records within service limits and attach write metadata.
- `mcp`: expose `set_memory_metadata` and the new explicit Dream arguments.
- `dream`: build task-type-correct requests and maintain per-type watermarks.
- `retrieve`: unchanged except for composing its existing context with hidden metadata instructions; its service request remains unchanged.

## 7. Error handling

- Invalid dynamic metadata configuration disables that metadata feature with a clear configuration error; it is not partially interpreted.
- Invalid or unknown Agent-supplied keys are rejected by the MCP tool without changing session state.
- Required metadata missing: persist and wait.
- Optional metadata missing: upload immediately.
- Metadata tool unavailable or never called: required records remain pending until retention or operator intervention.
- `AddMemories` failure: retain the failed batch and later batches; do not resend already checkpointed batches.
- Dream configuration invalid: skip Dream and report the configuration error; writeback continues.
- Dream task creation failure: keep its watermark retryable; writeback remains committed.
- All Hook entry points remain fail-open for the Claude conversation.

## 8. Compatibility and rollout

Existing connection, scope, retrieval, and authentication settings remain unchanged.

Recommended rollout order:

1. Add safe capture and persistent pending queue; make `conversation` the default and retain `legacy_transcript` as an explicit fallback.
2. Add `assistant_output` mode and test it with diagnosis sessions.
3. Add Agent-derived dynamic metadata and `set_memory_metadata`, initially with optional keys.
4. Enable required metadata gating after pending-queue observability is available.
5. Add configurable Dream task type and instructions.

## 9. Observability

Debug logs and `/doctor` should report, without logging conversation content:

- current writeback mode;
- resolved and unresolved metadata key names, but not sensitive values by default;
- pending record count and byte size per session;
- number of batches flushed and the last write error;
- Dream task type, Dream ID, status, and last error.

## 10. Tests

Required coverage includes:

1. Safe modes use Hook fields and never fall back to transcript content.
2. `assistant_output` writes only the final assistant message.
3. Concurrent sessions receive distinct opaque tokens and metadata state.
4. The MCP tool accepts only configured keys and fixes values per session.
5. Required metadata queues records and later flushes the complete backlog with metadata.
6. Optional metadata does not delay writeback.
7. Backlog flushes preserve order and obey both 20-message and 32000-byte limits.
8. Oversized messages split without UTF-8 corruption or silent data loss.
9. Partial batch failure retries only the remaining suffix.
10. Metadata is sent to `AddMemories` and never to `SearchMemories`.
11. `memory`, `profile`, and `skill` Dream requests include only valid fields.
12. Inline and file-based Dream instructions enforce the 4000-byte limit.
13. Dream watermarks are independent by task type.
14. Existing retrieval, CLI, MCP, scope, and fail-open tests continue to pass.

## Acceptance criteria

- In safe capture modes, Skill source text and tool execution details are absent from `AddMemories` requests.
- `assistant_output` mode uploads only final assistant outputs.
- No record gated by required metadata is uploaded before all required keys are resolved.
- A later metadata resolution flushes every pending record exactly once and in order, subject to idempotent retry behavior.
- Every `AddMemories` request stays within 20 messages and 32000 UTF-8 bytes.
- Dynamic metadata affects writes only; all search request bodies remain unchanged.
- Each supported Dream task type produces a service-valid request with the configured instructions.
