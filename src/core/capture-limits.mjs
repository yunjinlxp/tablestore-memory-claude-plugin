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

// A metadata key/value can require six JSON bytes per UTF-8 byte when escaped;
// 128 extra bytes cover quotes, separators, indentation, and field structure.
// Missing required fields on pending sessions reserve this amount inside the
// data budget, so partial metadata writes cannot consume recovery headroom.
export const CAPTURE_REQUIRED_METADATA_FIELD_RESERVE_BYTES =
  (6 * (64 + 1024)) + 128;

// This entire band is reserved for bounded claim and recovery mutations.
export const CAPTURE_OPERATIONAL_HEADROOM_BYTES = 512 * 1024;

export const MAX_CAPTURE_STATE_BYTES =
  MAX_CAPTURE_DATA_BYTES + CAPTURE_OPERATIONAL_HEADROOM_BYTES;
