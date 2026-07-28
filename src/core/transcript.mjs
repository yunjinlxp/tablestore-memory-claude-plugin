// src/core/transcript.mjs
export function extractText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function parseLines(jsonl) {
  return String(jsonl ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

function entryMessage(line) {
  try {
    const obj = JSON.parse(line);
    const msg = obj.message ?? obj;
    const role = msg.role;
    if (role !== "user" && role !== "assistant") return null;
    const text = extractText(msg.content).trim();
    if (!text) return null;
    return { role, content: text };
  } catch {
    return null;
  }
}

function parseCompletedTurns(jsonl, { lastAssistantMessage } = {}) {
  const lines = parseLines(jsonl);
  const turns = [];
  let pendingUser = null;
  let assistantParts = [];
  let lastAssistantCursor = 0;
  let hasVirtualAssistant = false;

  const finishTurn = () => {
    if (!pendingUser || !assistantParts.length) return;
    turns.push({
      messages: [
        { role: "user", content: pendingUser.content },
        { role: "assistant", content: assistantParts.join("\n") },
      ],
      startCursor: pendingUser.cursor,
      endCursor: lastAssistantCursor,
    });
    pendingUser = null;
    assistantParts = [];
    lastAssistantCursor = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const message = entryMessage(lines[i]);
    if (!message) continue;
    if (message.role === "user") {
      finishTurn();
      pendingUser = { content: message.content, cursor: i + 1 };
      assistantParts = [];
      lastAssistantCursor = 0;
    } else if (pendingUser) {
      assistantParts.push(message.content);
      lastAssistantCursor = i + 1;
    }
  }

  const finalAssistant = typeof lastAssistantMessage === "string" ? lastAssistantMessage.trim() : "";
  if (pendingUser && finalAssistant) {
    const combinedAssistant = assistantParts.join("\n");
    const alreadyIncluded = combinedAssistant === finalAssistant
      || assistantParts.some((part) => part === finalAssistant);
    if (!alreadyIncluded) {
      if (combinedAssistant && finalAssistant.startsWith(combinedAssistant)) {
        assistantParts = [finalAssistant];
      } else {
        assistantParts.push(finalAssistant);
      }
      lastAssistantCursor = lines.length + 1;
      hasVirtualAssistant = true;
    }
  }
  finishTurn();

  return {
    lines,
    turns,
    pendingUser,
    maxCursor: lines.length + (hasVirtualAssistant ? 1 : 0),
  };
}

// cursor 是已处理的原始行数。返回新增的 user/assistant 文本消息与新游标。
export function readNewMessages(jsonl, cursor = 0) {
  const lines = parseLines(jsonl);
  if (lines.length < cursor) {
    return { messages: [], messageCursors: [], newCursor: lines.length, reset: true };
  }
  const messages = [];
  const messageCursors = [];
  for (let i = cursor; i < lines.length; i++) {
    const m = entryMessage(lines[i]);
    if (m) {
      messages.push(m);
      messageCursors.push(i + 1);
    }
  }
  return { messages, messageCursors, newCursor: lines.length, reset: false };
}

// 只返回完整的 user -> assistant 轮次。尾部未配对 user 留给下一次 Stop 继续处理。
export function readNewCompletedTurns(jsonl, cursor = 0, options = {}) {
  const { lines, turns, pendingUser, maxCursor } = parseCompletedTurns(jsonl, options);
  if (maxCursor < cursor) {
    return { messages: [], messageCursors: [], newCursor: lines.length, reset: true };
  }

  const newCursor = pendingUser ? pendingUser.cursor - 1 : maxCursor;
  const effectiveCursor = Math.min(cursor, newCursor);
  const messages = [];
  const messageCursors = [];
  for (const turn of turns) {
    if (turn.endCursor <= effectiveCursor) continue;
    messages.push(...turn.messages);
    messageCursors.push(turn.startCursor - 1, turn.endCursor);
  }
  return { messages, messageCursors, newCursor, reset: false };
}

export function latestUserPrompt(jsonl) {
  const lines = parseLines(jsonl);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = entryMessage(lines[i]);
    if (m && m.role === "user") return m.content;
  }
  return "";
}

export function countCompletedTurns(jsonl, options = {}) {
  return parseCompletedTurns(jsonl, options).turns.length;
}
