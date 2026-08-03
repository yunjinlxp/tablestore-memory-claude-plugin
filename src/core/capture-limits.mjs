export const MAX_CONFIGURED_PENDING_BYTES = 100 * 1024 * 1024;

// JSON can expand one UTF-8 byte to `\u00xx` (six ASCII bytes). The structural
// reserve covers configured record/message identifiers and formatting while
// the persisted global ceiling keeps multi-session growth finite.
const MAX_JSON_STRING_EXPANSION = 6;
const CAPTURE_STRUCTURE_RESERVE_BYTES = 64 * 1024 * 1024;

export const MAX_CAPTURE_STATE_BYTES =
  (MAX_JSON_STRING_EXPANSION * MAX_CONFIGURED_PENDING_BYTES)
  + CAPTURE_STRUCTURE_RESERVE_BYTES;
