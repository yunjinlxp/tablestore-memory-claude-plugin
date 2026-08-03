// src/core/add.mjs
import { randomUUID } from "node:crypto";
import { batchCapturedRecords, splitMessageForRecord } from "./capture.mjs";

const bytes = (s) => Buffer.byteLength(String(s ?? ""), "utf8");

function truncateUtf8(value, maxBytes) {
  const text = String(value ?? "");
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function normalizeMessage(message, maxBytes) {
  const content = truncateUtf8(message?.content, maxBytes);
  return content === message?.content ? message : { ...message, content };
}

export function chunkMessages(messages, maxCount = 20, maxBytes = 32000) {
  const namespace = `generic:${randomUUID()}`;
  const records = messages.map((message, index) => ({
    id: `${namespace}:${index}`,
    messages: splitMessageForRecord(
      message,
      `${namespace}:${index}`,
      0,
      maxBytes,
      { assignUnsplitId: false },
    ),
  }));
  return batchCapturedRecords(records, maxCount, maxBytes).map((batch) => batch.messages);
}

function fitCompletedTurn(messages, maxBytes) {
  const normalized = messages.map((message) => normalizeMessage(message, maxBytes));
  const sizes = normalized.map((message) => bytes(message.content));
  if (sizes[0] + sizes[1] <= maxBytes) return normalized;

  const half = Math.floor(maxBytes / 2);
  let budgets;
  if (sizes[0] <= half) {
    budgets = [sizes[0], maxBytes - sizes[0]];
  } else if (sizes[1] <= maxBytes - half) {
    budgets = [maxBytes - sizes[1], sizes[1]];
  } else {
    budgets = [half, maxBytes - half];
  }
  return normalized.map((message, index) => normalizeMessage(message, budgets[index]));
}

// 写回路径专用：每个 user/assistant 对保持在同一个服务请求中。
export function chunkCompletedTurns(messages, maxCount = 20, maxBytes = 32000) {
  const batches = [];
  let current = [];
  let currentBytes = 0;
  for (let i = 0; i + 1 < messages.length; i += 2) {
    const turn = fitCompletedTurn(messages.slice(i, i + 2), maxBytes);
    const turnBytes = turn.reduce((total, message) => total + bytes(message.content), 0);
    if (current.length && (current.length + turn.length > maxCount || currentBytes + turnBytes > maxBytes)) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(...turn);
    currentBytes += turnBytes;
  }
  if (current.length) batches.push(current);
  return batches;
}

export async function addMemoryBatch(client, config, {
  messages,
  scope,
  metadata,
  sync = false,
}) {
  return client.addMemories({
    memoryStoreName: config.storeName,
    scope,
    messages,
    ...(metadata && Object.keys(metadata).length ? { metadata } : {}),
    sync,
  });
}

export async function addMemories(client, config, {
  messages,
  text,
  scope,
  metadata,
  sync = false,
}) {
  if (text != null) {
    await client.addMemories({ memoryStoreName: config.storeName, scope, text, metadata, sync });
    return;
  }
  const batches = chunkMessages(messages ?? []);
  for (const batch of batches) {
    await addMemoryBatch(client, config, { messages: batch, scope, metadata, sync });
  }
}
