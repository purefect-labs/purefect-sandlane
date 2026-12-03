# 精简摘要与个人记忆

可选的 SQLite 个人记忆与持久后台摘要，默认关闭。实现不引入向量库、AgentScope、Python 或新的常驻服务；同会话历史回放（见[记忆接入](./memory.md)）不受此开关影响。共享 Host 部署和真实摘要模型尚未验收。

## 配置

配置放在 Worker 宿主，不进入临时 CLI 容器：

```dotenv
SANDLANE_MEMORY_ENABLED=true
SANDLANE_MEMORY_DIRECTORY=/absolute/state/dir
SANDLANE_MEMORY_TOPOLOGY=single-host
# 以下三项完整配置后才启用后台摘要
SANDLANE_MEMORY_SUMMARY_BASE_URL=https://your-provider.example/v1
SANDLANE_MEMORY_SUMMARY_MODEL=your-summary-model
SANDLANE_MEMORY_SUMMARY_KEY_FILE=/host-config/summary-model-key
```

- 运行环境：需要 Node >= 22.13 的 `node:sqlite`；当前 Docker 镜像使用 Node 24。
- 存储：记忆存于 `SANDLANE_MEMORY_DIRECTORY/memory/memory.sqlite`，目录 0700、文件 0600。Worker 组合入口 `bin/worker.ts` 按此装配 ContextProvider 装饰器。
- 凭据：Key 文件只挂载到 Host，不交给 CLI，也不复用已结束 Run 的临时凭据。
- 摘要接口：使用 HTTPS 兼容 `/chat/completions` 接口，禁止重定向和工具调用；供应商模型参数兼容性需要实测。

SQLite 适配器只支持单 Host 部署，`single-host` 是运维声明而非自动集群探测。多节点需要共享后端及摘要队列适配，不能每个 Host 各存一份。未配置摘要模型时个人记忆仍可用，但不会生成摘要；待处理任务会持久保留。

## 显式个人记忆

仅本轮用户输入的 `/memory ` 前缀触发管理操作；旧消息、工具结果和模型输出不能触发。自然语言“记住”不代表已持久化。

```text
/memory {"action":"remember","kind":"preference","text":"默认使用中文，回答简洁"}
/memory {"action":"list"}
/memory {"action":"correct","id":"列表返回的ID","revision":"1","text":"默认中文，技术问题保留必要细节"}
/memory {"action":"forget","id":"列表返回的ID"}
```

- tenant / user 来自可信派发，不允许用户指令选择身份。接口预留 assignment，当前 Workbench 个人记忆不按任职细分。
- kind 支持 preference / fact / experience；最多 20 条，单条 500 字节，正文合计 4000 字节，另限制 JSON 转义后的预算。超限明确拒绝，不静默丢弃。
- 更正带 revision，修改以 Run ID 幂等；删除后旧请求重放不能复活卡片。管理操作先提交存储再调用 CLI，所以模型失败不回滚已成功的记忆操作。
- 全部小型卡片作为普通数据注入本轮 CLI，不提升为系统权限。管理结果来自存储，模型口头答复不能替代存储状态。list 展示 ID 和 revision；确定性的管理 UI / API 由产品层实现。
- `ExplicitMemoryProvider` 是可选扩展；外部适配仍须实现超时、结果范围复核和集成测试，不是替换类名即可上线。

## 摘要规则与 CLI 初始化

每轮新 CLI 仍由 Host 装配“个人记忆 + 已发布摘要 + 未覆盖近期原文 + 本轮问题/页面数据”。容器及 CLI 销毁不会删除 Host 持久记忆；跨会话只携带同一用户的个人卡片，不携带别的会话摘要。切换模型或 CLI 后复用通用输入数据，不依赖原生 resume。

下一次提交到达 Host 时，使用 Engine 已确认保存的历史入队，不把 CLI 未回写的结果当成已完成事实。至少 8 个未覆盖轮次触发，保留最近 4 轮原文，旧摘要加新增轮次增量合并。

后台单消费者处理持久任务：

| 项目 | 取值 |
| --- | --- |
| 租约 | 120 秒 |
| 模型截止 | 90 秒 |
| 最多尝试 | 3 次，失败按 30 / 60 秒退避 |
| 摘要输入 / 输出上限 | 64 KB / 8 KB |

发布时核对所有权、租约和 revision；旧任务、过期任务、reset 后的结果不能覆盖新摘要。模型调用不阻塞本轮首字，但本地读取与入队仍有成本；新摘要只在后续轮次使用。

失败时保留旧摘要；额外摘要超过上下文预算时回退到原始历史，不让可选摘要破坏正常聊天。摘要是派生信息，不保证逐字回忆，也不能证明业务执行成功。

### 已知限制

- 没有按字节阈值提前压缩、历史回填 API 及摘要管理 HTTP / UI。
- 首次对旧会话启用或后台落后时，如果 12 轮快照已出现缺口或截断，拒绝伪造连续摘要并报告 `MEMORY_SUMMARY_QUEUE_UNAVAILABLE`，需由调用方提供连续历史后重试。不承诺任意长会话无损恢复。
- 失败 3 次后保留 failed 状态，运维可通过 `ConversationSummaries.status/reset` 处理；reset 会清除摘要并隔离旧任务，不自动加载平台历史。

## 删除、运维与扩展

删除个人卡片不删除聊天原文、已有摘要及备份。操作记录只留摘要哈希、ID、revision 及状态，不留卡片正文；历史操作的 searchable 表示当时状态，当前是否存在以 list 为准。SQLite、WAL 与备份不承诺即时的取证级擦除。没有自动 TTL 和全账户擦除入口，需部署方制定数据保留策略。

备份应停止 Host 后复制完整 memory 目录，或使用 SQLite 一致性备份，不能在运行中只复制主数据库文件。持久卷丢失会丢失个人记忆和摘要，原聊天仍保留在平台。回滚时关闭 `SANDLANE_MEMORY_ENABLED` 并保留卷。

存储与摘要实现不调用 Purefect API、不读平台数据库。MemoryProvider 和 Summarizer 可接入 Mem0、ReMe 或其他模型；本地摘要队列在多节点阶段需要共享实现，SQLite 不作为 SaaS 集群方案。

## 验证范围

`npm test` 覆盖重启恢复、租户/用户/任职隔离、幂等、版本冲突、删除重试、摘要重领/取消/重试/reset、上下文预算、普通数据注入及禁用/目录权限检查。模拟 Summarizer 通过不代表真实模型的摘要质量、成本或首字延迟已经验收。

启用前需配置后台模型，再验证长对话摘要、跨会话个人记忆、更正/删除，以及容器和 Host 重启。
