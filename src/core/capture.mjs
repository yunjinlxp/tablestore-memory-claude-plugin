import { createHash } from "node:crypto";

export const MAX_ADD_MESSAGES = 20;
export const MAX_ADD_BYTES = 32000;

const bytes = (value) => Buffer.byteLength(String(value ?? ""), "utf8");

function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

function utf8Prefix(value, maxBytes) {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString("utf8");
}

function splitContent(value, maxBytes) {
  positiveInteger(maxBytes, "maxBytes");
  const parts = [];
  let remaining = String(value ?? "");

  while (bytes(remaining) > maxBytes) {
    const prefix = utf8Prefix(remaining, maxBytes);
    if (!prefix) {
      throw new RangeError("a UTF-8 character exceeds the maxBytes limit");
    }

    const paragraph = prefix.lastIndexOf("\n\n");
    const line = prefix.lastIndexOf("\n");
    const cut = paragraph >= 0
      ? paragraph + 2
      : (line >= 0 ? line + 1 : prefix.length);
    parts.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }

  parts.push(remaining);
  return parts;
}

export function splitMessageForRecord(
  message,
  recordId,
  messageIndex,
  maxBytes = MAX_ADD_BYTES,
) {
  const content = String(message?.content ?? "");
  const parts = splitContent(content, maxBytes);
  const group = createHash("sha256")
    .update(`${recordId}\0${messageIndex}\0${message?.role ?? ""}\0${content}`)
    .digest("hex")
    .slice(0, 24);
  const baseMessageId = String(message?.messageId ?? group);

  return parts.map((part, index) => ({
    ...message,
    content: part,
    messageId: parts.length > 1 ? `${baseMessageId}:${index}` : baseMessageId,
    ...(parts.length > 1 ? {
      metadata: {
        ...(message?.metadata ?? {}),
        chunk_group_id: group,
        chunk_index: String(index),
        chunk_count: String(parts.length),
      },
    } : {}),
  }));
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
  if (!validSessionId || !Number.isInteger(sequence) || sequence < 1 || !output.trim()) {
    return null;
  }

  const raw = mode === "assistant_output"
    ? [{ role: "assistant", content: output }]
    : [
      { role: "user", content: trustedPrompt },
      { role: "assistant", content: output },
    ];
  if (raw.some((message) => !message.content.trim())) return null;

  const id = `${sessionId}:${sequence}`;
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
    const messages = record.messages.flatMap((message, index) =>
      splitMessageForRecord(message, record.id, index, maxBytes));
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
  return [
    "Memory metadata coordination (hidden operational context):",
    `Session token: ${sessionToken}`,
    "Call set_memory_metadata only when a value is supported by this conversation.",
    "Do not ask the user to populate memory metadata and do not invent values.",
    "Unresolved configured fields:",
    fields,
  ].join("\n");
}
