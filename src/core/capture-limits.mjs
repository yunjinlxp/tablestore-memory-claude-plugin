export const MAX_CONFIGURED_PENDING_BYTES = 100 * 1024 * 1024;
export const MAX_CONFIGURED_PENDING_RECORDS = 10000;

// Capture-state v2 stores content as canonical base64. Base64 expands to at
// most 4 * ceil(N / 3); two bytes of data budget per raw UTF-8 byte is a
// conservative integral ceiling at the configured maximum. The structural
// reserve covers bounded IDs, records, messages, metadata, and formatting.
const MAX_PERSISTED_CONTENT_EXPANSION = 2;
const CAPTURE_STRUCTURE_RESERVE_BYTES = 64 * 1024 * 1024;

export const MAX_CAPTURE_DATA_BYTES =
  (MAX_PERSISTED_CONTENT_EXPANSION * MAX_CONFIGURED_PENDING_BYTES)
  + CAPTURE_STRUCTURE_RESERVE_BYTES;

// Metadata may use only the first 128 KiB of operational headroom: one maximum
// patch needs at most 106,496 escaped bytes. The remaining 384 KiB preserves
// space for 100 claims (at most 320,000 escaped bytes) plus 64 KiB of bounded
// recovery markers and formatting. This keeps recovery mutations available
// without letting metadata from multiple sessions consume the claim reserve.
const CAPTURE_PRECLAIM_HEADROOM_BYTES = 128 * 1024;
export const CAPTURE_OPERATIONAL_HEADROOM_BYTES = 512 * 1024;

export const MAX_CAPTURE_PRECLAIM_BYTES =
  MAX_CAPTURE_DATA_BYTES + CAPTURE_PRECLAIM_HEADROOM_BYTES;

export const MAX_CAPTURE_STATE_BYTES =
  MAX_CAPTURE_DATA_BYTES + CAPTURE_OPERATIONAL_HEADROOM_BYTES;
