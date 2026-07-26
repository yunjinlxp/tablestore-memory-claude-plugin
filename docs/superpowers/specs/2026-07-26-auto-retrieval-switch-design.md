# Auto Retrieval Switch Design

## Goal

新增一个向后兼容的配置开关，使插件能够继续自动写入记忆，但停止每轮自动检索和自动记忆上下文注入。

## Configuration

新增环境变量 `TABLESTORE_MEMORY_RETRIEVAL_ENABLED`，配置文件对应键为 `retrievalEnabled`。默认值为 `true`，沿用现有布尔配置解析规则；环境变量优先于 `~/.tablestore-memory/config.json`。

设置为 `false` 后，插件仍加载 `UserPromptSubmit` hook，但该 hook 在执行检索逻辑前立即返回，不调用 `SearchMemories`，也不向 stdout 写入包含 `additionalContext` 的 hook 响应。

保留 hook 注册可以让用户只需修改配置并重启 Claude Code，无需修改插件清单或重新安装插件。

## Scope of effect

开关只控制自动检索链路：

- 禁用 `UserPromptSubmit` 的自动 `SearchMemories` 调用。
- 禁用该 hook 产生的自动记忆上下文注入。

以下能力不受影响：

- `Stop` hook 的自动 `AddMemories` 回写。
- `SessionEnd` hook 和显式工具触发的 Dream 整理。
- MCP `search_memory`。
- `/tablestore-memory:search` 和 CLI `search`。
- MCP、斜杠命令和 CLI 的显式写入能力。

因此该模式是“自动链路只写不读”，而不是全局禁止搜索。

## Implementation

`resolveConfig` 在顶层配置对象中增加 `retrievalEnabled`。`runRetrieve` 将其作为第一条守卫条件：值为 `false` 时返回 `null`，不解析 prompt、不创建或检查记忆库，也不调用搜索。

hook 的 `main` 保持现有配置加载、客户端创建和 fail-open 行为。客户端构造不会发起服务请求；实际服务调用由 `runRetrieve` 守卫阻止。这样既保持当前依赖注入和测试边界，也避免为单一开关重构入口。

README 的可选配置表增加新变量，并明确该开关不影响显式搜索入口。

## Tests

采用 TDD 增加以下回归测试：

1. 未配置时 `retrievalEnabled` 默认为 `true`。
2. 环境变量设为 `false` 时解析为 `false`，且环境变量覆盖配置文件。
3. `runRetrieve` 在关闭状态返回 `null`，Fake client 调用次数为零，即不会检查记忆库或搜索。
4. 开启状态的现有自动检索、自动注入测试继续通过。
5. MCP 和 CLI 的显式搜索测试继续通过，证明开关没有扩散到手动入口。

实现完成后重新构建 `dist`，运行完整测试、语法检查和 Claude marketplace 校验。

## Non-goals

- 不删除或动态修改 `UserPromptSubmit` hook 注册。
- 不增加全局 `SearchMemories` 禁用逻辑。
- 不改变自动回写、Dream、Scope 或认证行为。
- 不处理此前评审中的其他中优先级事项。
