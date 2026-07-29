# MCP 检索开关继承设计

## 目标

调整检索开关语义，使 `retrievalEnabled: false` 在未提供其他配置时同时关闭 Hook 自动检索和 MCP 检索；用户仍可显式设置 `mcpRetrievalEnabled: true`，只恢复 MCP 的 `search_memory`，不恢复 Hook 自动检索。

## 配置语义

新增环境变量 `TABLESTORE_MEMORY_MCP_RETRIEVAL_ENABLED`，配置文件对应键为 `mcpRetrievalEnabled`。环境变量继续优先于 `~/.tablestore-memory/config.json`。

`retrievalEnabled` 保持默认值 `true`。`mcpRetrievalEnabled` 未显式配置时继承解析后的 `retrievalEnabled`；显式配置时独立控制 MCP 检索。

| `retrievalEnabled` | `mcpRetrievalEnabled` | Hook 自动检索 | MCP `search_memory` |
| --- | --- | --- | --- |
| 未配置（解析为 `true`） | 未配置（继承为 `true`） | 开启 | 开启 |
| `false` | 未配置（继承为 `false`） | 关闭 | 关闭 |
| `false` | `true` | 关闭 | 开启 |
| `true` | `false` | 开启 | 关闭 |

## 实现设计

`resolveConfig` 先解析 `retrievalEnabled`，再以它作为 `mcpRetrievalEnabled` 的默认值。最终配置对象中的两个字段始终为布尔值，继承规则只存在于配置层，不分散到 Hook 或 MCP 业务逻辑中。

Hook 的 `runRetrieve` 继续只检查 `retrievalEnabled`，现有行为不变。

MCP 的 `search_memory` 在创建或检查记忆库之前检查 `mcpRetrievalEnabled`。关闭时返回明确的 MCP 错误结果，说明检索已被配置禁用，并且不调用 `ensureMemoryStore` 或 `searchMemories`。`add_memory` 与 `consolidate_memory` 不属于检索，不读取此开关，行为保持不变。

构建产物继续通过项目现有构建脚本从 `src` 生成，避免手工修改 `dist`。

## 错误处理

禁用 MCP 检索属于可预期的配置状态，而不是 SDK 异常。`search_memory` 返回带 `isError: true` 的文本结果，使调用方能区分“已禁用”与“没有相关记忆”。其他 MCP 异常继续由现有 `guard` 转换为错误结果。

## 测试与文档

配置测试覆盖默认开启、关闭总检索后继承关闭、显式恢复 MCP 检索，以及显式单独关闭 MCP 检索。MCP 测试覆盖关闭时的错误结果和零存储调用，并保留开启时的正常搜索测试。Hook 的既有关闭测试继续证明显式恢复 MCP 不会影响自动检索。

README 更新配置表和“只写不读”说明，明确两个开关的继承关系、环境变量名和作用范围。
