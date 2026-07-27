# Session Dream Lifecycle Design

## Goal

统一 Claude Code 会话在写入、检索和自动 Dream 中的 Scope 与生命周期：写入和 Dream 使用当前会话的精确 Scope，检索覆盖整个 tenant；每累计 20 个完整对话轮次或会话结束时按需触发当前会话 Dream；自动检索和自动 Dream 均可独立关闭。

## Scope mapping

Claude hook 输入中的 `session_id` 直接作为 Tablestore `runId`。不额外生成 UUID，也不维护 session 到 runID 的映射。

自动写入和自动 Dream 使用相同的精确 Scope：

```json
{
  "appId": "<configured appId>",
  "tenantId": "<configured tenant or OS user>",
  "agentId": "<configured agentId>",
  "runId": "<Claude session_id>"
}
```

自动检索继续使用 tenant 级 Scope：

```json
{
  "appId": "<configured appId>",
  "tenantId": "<configured tenant or OS user>",
  "agentId": "*",
  "runId": "*"
}
```

MCP 和 CLI 的显式 Scope 行为不在本次修改范围内。

## Completed turn counting

一个完整轮次定义为按 transcript 顺序出现的一组 `user` 后跟 `assistant` 文本消息。计数器采用状态机：遇到 `user` 后进入等待 assistant 状态；下一条有效 `assistant` 完成一轮并清除等待状态。没有前置 user 的 assistant 不计数；连续多条 assistant 只完成一轮；尚未收到 assistant 的尾部 user 不计数。

每次 Stop hook 成功写回全部新增消息后，从完整 transcript 重新计算累计完整轮次，避免依赖单次 hook 输入或进程内计数。累计值写入本地 session 状态，供 SessionEnd hook 使用。

## Automatic Dream triggers

自动 Dream 只整理当前 session 的精确 Scope，使用现有 `applyMode`、置信度阈值和 `incremental=true` 参数。

触发规则：

- Stop hook 在完整轮次首次跨过新的 20 轮边界时触发，例如 20、40、60。若第 20 轮触发失败，后续 Stop 仍会重试，直到任务成功创建。
- SessionEnd hook 在 `completedTurns > lastDreamTurn` 时触发，用于整理最后一个不足 20 轮的尾段。
- 第 20 轮已成功触发后立即结束会话时，因没有新增完整轮次，SessionEnd 不重复创建任务。
- Dream 任务成功创建后，记录该 session 的 `lastDreamTurn=completedTurns`。

这些确定性轮次规则取代当前 tenant 级的小时节流。`TABLESTORE_MEMORY_DREAM_MIN_INTERVAL_HOURS` 保留解析以兼容已有配置，但不再控制自动 session Dream；README 不再把它列为有效的自动整理选项。

## Configuration switches

- `TABLESTORE_MEMORY_DREAM_ENABLED=false`：同时关闭 Stop 的每 20 轮 Dream 和 SessionEnd Dream。自动写入不受影响。
- `TABLESTORE_MEMORY_RETRIEVAL_ENABLED=false`：关闭 UserPromptSubmit 的自动 `SearchMemories` 和 `additionalContext` 注入。自动写入、自动 Dream 及显式搜索不受影响。
- `TABLESTORE_MEMORY_WRITEBACK_ENABLED=false`：保持现有行为，不自动写入；由于没有该会话的自动写入进度，Stop 不触发轮次 Dream。

## State

新增 `session-state.json`，按 Claude `session_id` 保存：

```json
{
  "<session_id>": {
    "completedTurns": 25,
    "lastDreamTurn": 20,
    "dreamId": "<last queued dream id>"
  }
}
```

所有 session 状态读改写复用现有跨进程锁和原子 rename，避免并发 Claude 会话互相覆盖。SessionEnd 后不立即删除记录，保证重复 hook 调用仍可去重；状态清理不在本次范围内。

## Components and data flow

1. transcript 核心模块提供完整轮次统计函数。
2. state 核心模块提供 session 进度读取与原子更新。
3. Stop hook 完成分批 AddMemories 和游标落盘后，更新 `completedTurns`，再判断是否跨过新的 20 轮边界并创建精确 Scope Dream。
4. SessionEnd hook 读取相同 session 状态；仅存在未整理完整轮次时创建精确 Scope Dream。
5. Dream 创建成功后更新 `lastDreamTurn` 和 `dreamId`；失败时不推进水位。

## Error handling

- 缺少 `session_id` 时沿用 `__default__`，保证 hook fail-open；正常 Claude 会话使用真实 session ID。
- AddMemories 失败时不更新累计轮次，也不触发 Dream。
- Dream 创建失败不回滚已经成功的写入或游标，只保留旧 Dream 水位供后续 Stop 或 SessionEnd 重试。
- session 状态写入失败由现有 hook 入口捕获并记录，不输出错误协议内容。
- `DREAM_ENABLED=false` 时不调用任何 Dream SDK 方法。

## Tests

采用 TDD 覆盖：

1. 完整轮次状态机，包括无前置 user、连续 assistant 和未完成尾轮。
2. 写入 Scope 的 runId 等于 Claude session ID。
3. 第 20、40 轮各触发一次精确 Scope Dream，非边界轮次不触发。
4. Dream 失败不推进 `lastDreamTurn`，后续执行会重试。
5. SessionEnd 有新增尾段时触发、无新增时去重。
6. `DREAM_ENABLED=false` 时 Stop 和 SessionEnd 均无 Dream 调用。
7. tenant 级自动检索以及关闭自动检索/注入的现有测试继续通过。

完成后重新构建全部 `dist` 入口，运行完整测试、语法检查和 Claude marketplace 校验。

## Non-goals

- 不为 Claude session ID 再生成随机 runID。
- 不改变 MCP/CLI 显式写入、搜索和 Dream 的 Scope 规则。
- 不实现 session 状态过期清理。
- 不等待 Dream 异步任务完成。
