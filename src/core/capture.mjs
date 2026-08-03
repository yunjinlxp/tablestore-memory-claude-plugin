import { createHash } from "node:crypto";

export const MAX_ADD_MESSAGES = 20;
export const MAX_ADD_BYTES = 32000;
export const MAX_METADATA_INSTRUCTION_BYTES = 12 * 1024;

const RESERVED_CHUNK_METADATA = ["chunk_group_id", "chunk_index", "chunk_count"];
const MAX_CAPTURE_IDENTIFIER_BYTES = 512;

const bytes = (value) => Buffer.byteLength(String(value ?? ""), "utf8");

function recordIdFor(sessionId, sequence) {
  const composite = `${sessionId}:${sequence}`;
  if (bytes(composite) <= MAX_CAPTURE_IDENTIFIER_BYTES) return composite;
  const digest = createHash("sha256")
    .update("capture-record-id\0")
    .update(JSON.stringify([sessionId, sequence]))
    .digest("hex");
  return `r:${digest}:${sequence}`;
}

function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

function codePointBytes(codePoint) {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function splitContent(value, maxBytes) {
  positiveInteger(maxBytes, "maxBytes");
  const text = String(value ?? "");
  const parts = [];
  let chunkStart = 0;
  let chunkBytes = 0;
  let totalBytes = 0;
  let lastLine = null;
  let lastParagraph = null;

  for (let index = 0; index < text.length;) {
    const codePoint = text.codePointAt(index);
    const width = codePoint > 0xffff ? 2 : 1;
    const characterBytes = codePointBytes(codePoint);
    if (characterBytes > maxBytes) {
      throw new RangeError("a UTF-8 character exceeds the maxBytes limit");
    }

    while (chunkBytes + characterBytes > maxBytes) {
      const boundary = lastParagraph?.index > chunkStart
        ? lastParagraph
        : (lastLine?.index > chunkStart
          ? lastLine
          : { index, byteOffset: totalBytes });
      if (boundary.index === chunkStart) {
        throw new RangeError("a UTF-8 character exceeds the maxBytes limit");
      }
      parts.push(text.slice(chunkStart, boundary.index));
      chunkStart = boundary.index;
      chunkBytes = totalBytes - boundary.byteOffset;
      if (lastParagraph?.index <= chunkStart) lastParagraph = null;
      if (lastLine?.index <= chunkStart) lastLine = null;
    }

    const nextIndex = index + width;
    totalBytes += characterBytes;
    chunkBytes += characterBytes;
    if (text[index] === "\n") {
      lastLine = { index: nextIndex, byteOffset: totalBytes };
      if (index > chunkStart && text[index - 1] === "\n") {
        lastParagraph = lastLine;
      }
    }
    index = nextIndex;
  }

  parts.push(text.slice(chunkStart));
  return parts;
}

export function splitMessageForRecord(
  message,
  recordId,
  messageIndex,
  maxBytes = MAX_ADD_BYTES,
  { assignUnsplitId = true } = {},
) {
  const content = String(message?.content ?? "");
  const parts = splitContent(content, maxBytes);
  const reservedKey = parts.length > 1
    ? RESERVED_CHUNK_METADATA.find((key) =>
      message?.metadata != null && Object.hasOwn(message.metadata, key))
    : undefined;
  if (reservedKey) {
    throw new Error(`reserved chunk metadata field ${reservedKey} cannot be supplied when splitting`);
  }
  const group = createHash("sha256")
    .update(`${recordId}\0${messageIndex}\0${message?.role ?? ""}\0${content}`)
    .digest("hex")
    .slice(0, 24);
  const hasCallerMessageId = message?.messageId != null;
  const baseMessageId = String(message?.messageId ?? group);

  return parts.map((part, index) => {
    const assignMessageId = parts.length > 1 || hasCallerMessageId || assignUnsplitId;
    const output = {
      ...message,
      content: part,
      ...(assignMessageId ? {
        messageId: parts.length > 1 ? `${baseMessageId}:${index}` : baseMessageId,
      } : {}),
      ...(parts.length > 1 ? {
        metadata: {
          ...(message?.metadata ?? {}),
          chunk_group_id: group,
          chunk_index: String(index),
          chunk_count: String(parts.length),
        },
      } : {}),
    };
    if (!assignMessageId) delete output.messageId;
    return output;
  });
}

export function buildCapturedRecord({
  sessionId,
  sequence,
  mode,
  prompt = "",
  finalOutput = "",
  capturedAt = Date.now(),
}) {
  const output = String(finalOutput ?? "");
  const trustedPrompt = String(prompt ?? "");
  const validSessionId = typeof sessionId === "string" && sessionId.trim().length > 0;
  const validMode = mode === "conversation" || mode === "assistant_output";
  if (!validSessionId || !validMode
    || !Number.isSafeInteger(sequence) || sequence < 1 || !output.trim()) {
    return null;
  }

  const raw = mode === "assistant_output"
    ? [{ role: "assistant", content: output }]
    : [
      { role: "user", content: trustedPrompt },
      { role: "assistant", content: output },
    ];
  if (raw.some((message) => !message.content.trim())) return null;

  const id = recordIdFor(sessionId, sequence);
  return {
    id,
    sequence,
    mode,
    capturedAt,
    messages: raw.flatMap((message, index) => splitMessageForRecord(message, id, index)),
  };
}

const messageBytes = (message) => bytes(message?.content);

export function batchCapturedRecords(
  records,
  maxCount = MAX_ADD_MESSAGES,
  maxBytes = MAX_ADD_BYTES,
) {
  positiveInteger(maxCount, "maxCount");
  positiveInteger(maxBytes, "maxBytes");

  const batches = [];
  let current = { messages: [], messageIds: [], recordIds: [] };
  let currentBytes = 0;

  const flush = () => {
    if (current.messages.length) batches.push(current);
    current = { messages: [], messageIds: [], recordIds: [] };
    currentBytes = 0;
  };

  for (const record of records) {
    const messages = record.messages;
    if (messages.some((message) => messageBytes(message) > maxBytes)) {
      throw new RangeError(
        `captured record ${record.id} has a message that exceeds maxBytes; split it before persistence`,
      );
    }
    const recordBytes = messages.reduce(
      (total, message) => total + messageBytes(message),
      0,
    );
    const fitsWhole = messages.length <= maxCount && recordBytes <= maxBytes;

    if (fitsWhole && current.messages.length
      && (current.messages.length + messages.length > maxCount
        || currentBytes + recordBytes > maxBytes)) {
      flush();
    }

    for (const message of messages) {
      const size = messageBytes(message);
      if (current.messages.length
        && (current.messages.length >= maxCount || currentBytes + size > maxBytes)) {
        flush();
      }
      current.messages.push(message);
      current.messageIds.push(message.messageId);
      if (!current.recordIds.includes(record.id)) current.recordIds.push(record.id);
      currentBytes += size;
    }
  }

  flush();
  return batches;
}

export function metadataInstruction({ sessionToken, schema = {}, resolved = {} }) {
  const missing = Object.entries(schema).filter(([key]) =>
    !Object.hasOwn(resolved, key) || resolved[key] == null);
  if (!sessionToken || missing.length === 0) return "";

  const fields = missing.map(([key, spec]) =>
    `- ${key} (${spec?.required ? "required" : "optional"}): ${spec?.description ?? ""}`
  ).join("\n");
  const instruction = [
    "Memory metadata coordination (hidden operational context):",
    `Session token: ${sessionToken}`,
    "Call set_memory_metadata only when a value is supported by this conversation.",
    "Do not ask the user to populate memory metadata and do not invent values.",
    "Unresolved configured fields:",
    fields,
  ].join("\n");
  if (bytes(instruction) > MAX_METADATA_INSTRUCTION_BYTES) {
    throw new RangeError(
      `metadata instruction exceeds ${MAX_METADATA_INSTRUCTION_BYTES} UTF-8 bytes`,
    );
  }
  return instruction;
}
