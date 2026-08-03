export const MAX_CONFIGURED_PENDING_BYTES = 100 * 1024 * 1024;
export const MAX_CONFIGURED_PENDING_RECORDS = 10000;

// Capture-state v2 stores content as canonical base64. Base64 expands to at
// most 4 * ceil(N / 3); two bytes of durable budget per raw UTF-8 byte is a
// conservative integral ceiling. The structural reserve covers bounded IDs,
// records, messages, metadata, and formatting. It also keeps every normally
// constructed candidate below V8's string limit before the durable check.
const MAX_PERSISTED_CONTENT_EXPANSION = 2;
const CAPTURE_STRUCTURE_RESERVE_BYTES = 64 * 1024 * 1024;

export const MAX_CAPTURE_STATE_BYTES =
  (MAX_PERSISTED_CONTENT_EXPANSION * MAX_CONFIGURED_PENDING_BYTES)
  + CAPTURE_STRUCTURE_RESERVE_BYTES;
