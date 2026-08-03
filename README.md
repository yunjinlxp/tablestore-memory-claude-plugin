# tablestore-memory

为 **Claude Code** 提供长期记忆能力的插件，后端基于阿里云表格存储（Tablestore）记忆服务，通过 `@tablestore/agent-storage` 接入。能力对齐 OpenClaw 的 `tablestore-mem` 插件，并额外提供 MCP 工具。

## 能力

- **每轮自动检索**（`UserPromptSubmit` 钩子）：在你提交 prompt 前检索相关长期记忆，以隐藏上下文注入模型，不打印到可见对话。
- **每轮自动回写**（`Stop` 钩子）：对话结束后，将本轮新增的 user/assistant 消息增量写入记忆库；每个 AddMemories 请求（批次）保持 ≤20 条消息且 ≤32000 UTF-8 字节。
- **自动记忆整理 Dream**（`Stop` / `SessionEnd` 钩子 + CLI/cron）：去重、改写、合并、淘汰过时记忆。
- **MCP 工具**（模型可显式调用）：`search_memory`、`add_memory`、`set_memory_metadata`、`consolidate_memory`。
- **斜杠命令**：`/search`、`/add`、`/doctor`、`/dream`。
- **CLI**：`search` / `add` / `doctor` / `dream`。
- 同时支持 **API Key** 与 **AccessKey（AK/SK）** 认证。

## 要求

- Node.js ≥ 18
- 一个**已创建好的** Tablestore 实例（仅华北 2 / 北京地域提供记忆服务），拿到 **https endpoint** 与 **实例名**；以及 API Key 或 AK/SK。
- 本插件不自动创建实例，需显式提供 endpoint + 实例名。

## 安装

仓库：`https://github.com/aliyun/tablestore-memory-claude-plugin`
依赖已用 esbuild 打包进 `dist/`（随仓库发布），**终端用户无需 `npm install`**。

```bash
# 方式一（推荐）：从 GitHub marketplace 安装
claude plugin marketplace add aliyun/tablestore-memory-claude-plugin
claude plugin install tablestore-memory@tablestore-memory-marketplace

# 方式二：克隆后从本地目录安装
git clone https://github.com/aliyun/tablestore-memory-claude-plugin.git
claude plugin marketplace add ./tablestore-memory-claude-plugin
claude plugin install tablestore-memory@tablestore-memory-marketplace

# 方式三：快速加载（调试用，无需注册 marketplace）
claude --plugin-dir ./tablestore-memory-claude-plugin
```

> 注意：**仓库名** `tablestore-memory-claude-plugin` ≠ **插件名** `tablestore-memory` ≠ **marketplace 名** `tablestore-memory-marketplace`。`install` 用的是 `<插件名>@<marketplace名>`。

> 仅需 Node.js ≥ 18 在 PATH 上（运行打包后的钩子/MCP），无需安装任何 npm 依赖。
> 钩子在会话启动时加载；修改钩子/配置后需重启 Claude Code 才生效。

### 面向贡献者（修改源码后）

源码在 `src/`，发布产物在 `dist/`。改完源码需重新构建并提交 `dist/`：

```bash
npm install        # 安装开发依赖（含 esbuild）
npm test           # 单元测试
npm run build      # 重新打包到 dist/
```

## 配置

在 `~/.claude/settings.json` 的 `env` 中设置（会同时注入钩子与 MCP server）：

```json
{
  "env": {
    "TABLESTORE_MEMORY_ENDPOINT": "https://<instance>.cn-beijing.ots.aliyuncs.com",
    "TABLESTORE_MEMORY_INSTANCE": "<instance>",
    "TABLESTORE_MEMORY_API_KEY": "<api-key>"
  }
}
```

AK/SK 方式：用 `TABLESTORE_ACCESS_KEY_ID` + `TABLESTORE_ACCESS_KEY_SECRET` 替代 `TABLESTORE_MEMORY_API_KEY`。
认证优先级：`TABLESTORE_MEMORY_API_KEY` 存在则用 API Key（要求 https endpoint），否则用 AK/SK；都没有则插件静默禁用。

也可用配置文件兜底：`~/.tablestore-memory/config.json`（键为小驼峰 `endpoint`/`instance`/`apiKey`/`accessKeyId`/`accessKeySecret`/`storeName`...）。**环境变量优先于配置文件。**

### 可选项与默认值

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `TABLESTORE_MEMORY_STORE_NAME` | `claude_code_mem` | 记忆库名 |
| `TABLESTORE_MEMORY_APP_ID` | `claude-code` | appId |
| `TABLESTORE_MEMORY_TENANT_ID` | 操作系统用户名 → `__default__` | 租户（全局单用户池） |
| `TABLESTORE_MEMORY_AGENT_ID` | `claude-code` | 写入时的 agentId |
| `TABLESTORE_MEMORY_SEARCH_TOP_K` | `5` | 检索条数（1~50） |
| `TABLESTORE_MEMORY_ENABLE_RERANK` | `true` | 是否 Rerank |
| `TABLESTORE_MEMORY_RETRIEVAL_ENABLED` | `true` | 是否启用 Hook 自动检索；设为 `false` 时 MCP 检索也默认关闭 |
| `TABLESTORE_MEMORY_MCP_RETRIEVAL_ENABLED` | 继承 `TABLESTORE_MEMORY_RETRIEVAL_ENABLED` | 是否启用 MCP `search_memory`；可显式设为 `true` 单独恢复 MCP 检索 |
| `TABLESTORE_MEMORY_WRITEBACK_ENABLED` | `true` | 是否自动回写 |
| `TABLESTORE_MEMORY_WRITEBACK_MODE` | `conversation` | `conversation` / `assistant_output` / `legacy_transcript` |
| `TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON` | `{}` | Agent 需要从会话推断的写入 metadata schema；仅影响 AddMemories |
| `TABLESTORE_MEMORY_PENDING_MAX_RECORDS` | `1000` | 单 session 待写记录上限 |
| `TABLESTORE_MEMORY_PENDING_MAX_BYTES` | `10485760` | 单 session 待写 UTF-8 字节上限 |
| `TABLESTORE_MEMORY_PENDING_RETENTION_HOURS` | `168` | `/doctor` 标记待写记录过期的小时数；不会自动删除 |
| `TABLESTORE_MEMORY_PENDING_CLAIM_TTL_SECONDS` | `300` | 跨 Hook 进程上传 claim 的超时回收秒数 |
| `TABLESTORE_MEMORY_INCLUDE_SCORES` | `true` | 注入上下文是否带分数 |
| `TABLESTORE_MEMORY_MIN_QUERY_LENGTH` | `6` | 过短 prompt 跳过检索 |
| `TABLESTORE_MEMORY_AUTO_CREATE_STORE` | `true` | 记忆库不存在时自动创建 |
| `TABLESTORE_MEMORY_DREAM_ENABLED` | `true` | 是否启用自动 Dream（每 20 轮 + SessionEnd） |
| `TABLESTORE_MEMORY_DREAM_APPLY_MODE` | `safe_auto` | `safe_auto` / `proposal` |
| `TABLESTORE_MEMORY_DREAM_CONFIDENCE` | `0.9` | safe_auto 自动应用阈值 |
| `TABLESTORE_MEMORY_DREAM_MAX_SCOPES` | `20` | 单次最多整理 scope 数 |
| `TABLESTORE_MEMORY_DREAM_TASK_TYPE` | `memory` | `memory` / `profile` / `skill` |
| `TABLESTORE_MEMORY_DREAM_INSTRUCTIONS` | 空 | Dream 自定义 instructions，去除首尾空白后最多 4000 UTF-8 字节 |
| `TABLESTORE_MEMORY_DREAM_INSTRUCTIONS_FILE` | 空 | Dream instructions 文件，与内联配置互斥 |
| `TABLESTORE_MEMORY_DEBUG` | 空 | 设置后输出 debug 日志到 stderr |

```json
{
  "env": {
    "TABLESTORE_MEMORY_WRITEBACK_MODE": "assistant_output",
    "TABLESTORE_MEMORY_DYNAMIC_METADATA_JSON": "{\"cluster\":{\"description\":\"当前会话涉及的集群名称\",\"required\":true}}",
    "TABLESTORE_MEMORY_DREAM_TASK_TYPE": "memory",
    "TABLESTORE_MEMORY_DREAM_INSTRUCTIONS": "从诊断报告中提炼跨会话共性"
  }
}
```

## Scope 设计（全局单用户池）

- 写入和自动 Dream 锚定具体会话：`appId / tenantId / agentId / runId=<Claude session_id>`。
- 检索在固定租户下放宽：`agentId=*`、`runId=*`，实现跨会话、跨项目召回。
- 通配符遵循服务层级规则：某层用 `*` 后更深层必须 `*`。

## Dream（记忆整理）

- 自动 Dream 仅整理当前会话的精确 Scope：每累计 20 个完整 `user + assistant` 轮次触发一次；SessionEnd 只整理上次 Dream 后剩余的完整轮次，不重复处理已整理边界。
- Dream 可选择 `memory`、`profile` 或 `skill` 任务类型，并可使用内联或文件形式的自定义 instructions；profile/skill 只通过 Dream 生成，不用于普通回写。
- `TABLESTORE_MEMORY_DREAM_ENABLED=false` 同时关闭每 20 轮和 SessionEnd 自动 Dream；CLI/MCP 的显式 Dream 不受影响。会话进度记录于 `~/.tablestore-memory/session-state.json`。
- Dream 配置无效时只禁用 automatic Dream，并在 `/doctor` 中报告；writeback 仍继续工作。
- 从 0.1.0 升级时，插件会自动将同一用户拥有的旧本地状态目录和文件权限收紧为 `0700` / `0600`，无需手工执行 `chmod`。
- 由于插件不能常驻后台，周期整理用 cron 调用 CLI：

```bash
# 例：每天 03:17 整理某租户记忆并等待结果
17 3 * * *  node /path/to/tablestore-memory/dist/cli.mjs dream --uid <tenant> --wait
```

## CLI

```bash
node dist/cli.mjs search "用户喜欢什么饮品" --top-k 5
node dist/cli.mjs add "用户喜欢美式咖啡" --sync
node dist/cli.mjs doctor
node dist/cli.mjs dream --uid <tenant> --apply-mode safe_auto --wait
```

`--uid` 覆盖租户（运维/cron 用）；`-q/--quiet` 仅输出数据字段。

## 行为与边界

- **Fail-open**：缺配置或任何 SDK 异常都不会阻断对话（钩子写 stderr 日志后退出 0）。
- 设置 `TABLESTORE_MEMORY_RETRIEVAL_ENABLED=false` 可启用“只写不读”模式，默认同时关闭 Hook 自动检索和 MCP `search_memory`；如需保留显式 MCP 检索，可另设 `TABLESTORE_MEMORY_MCP_RETRIEVAL_ENABLED=true`。斜杠命令和 CLI 的显式搜索不受影响。
- `conversation` 和 `assistant_output` 是安全回写模式：只使用 Hook 提供的 prompt/final-output 字段，不读取或解析 transcript 作为 fallback；其中 `assistant_output` 只捕获精确的最终输出。
- 配置 dynamic metadata 后，Agent 从当前会话推断值并调用 `set_memory_metadata`。缺少 required metadata 时记录会在本地排队，直到 Agent 补全；optional metadata 缺失不会延迟上传。metadata 只附加到 AddMemories，绝不会附加到 SearchMemories。
- 每个 AddMemories 请求（批次）保持 ≤20 条消息且 ≤32000 UTF-8 字节。
- `/doctor` 会诊断 paused/expired 待写队列并验证远端连通性，但只报告远端样本数和配置的 store 名称，不会输出远端记忆、对话内容或 metadata 值；required metadata 补全或容量条件解除后，安全回写恢复。
- 钩子 stdout 只输出协议 JSON，日志一律走 stderr。
- 异步写入（`sync=false`）后约 15 秒内长期记忆可被检索；`--sync` 立即抽取。

## 验证

```bash
npm test          # 单元测试（Fake client，不需真实实例）
npm run check     # 所有 .mjs 通过 node --check
node dist/cli.mjs doctor   # 连真实实例做连通性诊断
```
