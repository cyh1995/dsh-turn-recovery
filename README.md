# DSH Turn Recovery

这是一个为 DeepSeek Harness 提供回合续跑和本地诊断的插件。

## 适用场景

- 模型以「接下来我会检查」结束回复，实际工具请求尚未发出，宿主却已正常关闭回合。插件在收尾时判断这类行动承诺，可在同一回合追加一次续跑提示。整轮只有文字时，明确的立即执行承诺也可以进入判定。 [上游讨论 #8594](https://github.com/deepseek-ai/deepseek-harness/discussions/8594)
- 多步任务还有待办时，模型可能已给出最终回复，用户只好手动发「继续」。上游讨论提出从待办清单触发提醒。本插件根据本轮工具事件和末尾回复作判断，待办状态和交付验收由相应的任务流程管理。 [上游讨论 #5583](https://github.com/deepseek-ai/deepseek-harness/discussions/5583)

- `observe` 是默认模式。记录工具、回合和收尾判断，无模型判定请求和自动续跑。
- `continue` 在候选回合用同一会话的模型路由做一次短判定，默认最多等 8 秒。判定输入包含有限长度的近期任务请求、末尾回复和工具名及错误概况。正面判定只提出一次续跑，原工具审批仍由宿主处理。用户取消、已有待处理输入、当前回合审批未通过、工具执行结果不明、模型输出被截断和已发现的工具消息组装异常，都优先结束或走宿主原流程。

## 多个 Session 同时运行

一个 profile 加载一份插件，`mode` 对该 profile 内的会话生效。续跑次数按**会话和回合**分别计算。即使两个会话同时处于第 12 轮，满足条件时也各自可以续跑一次。每个会话独立处理判定、取消和回合结束。

续跑只写入触发它的会话自己的下一步队列。跨会话的派单、投递和审批仍由现有工具处理。排查并发时先按 `session_id` 和 `turn` 筛选日志，再用 `message_id` 跟踪同一条续跑消息的入队和领取。不同宿主或重启前后的日志放在一起时，可以用 `instance_id` 区分插件实例。

## 安装

在 DSH 宿主，用实际的 profile 名称替换下面的 `recovery-test`。

```sh
dsh plugin --profile recovery-test add github:cyh1995/dsh-turn-recovery#v0.1.0
```

仓库根目录就是 DSH bundle，已包含可加载的 `.mjs`，沿用宿主的 `@deepseek-ai/dsh-llm`。若要从本地压缩包安装，在仓库根目录运行 `npm pack --ignore-scripts`，再用 `dsh plugin --profile recovery-test add "file:<压缩包绝对路径>"`。若已装其他续跑插件，试点时只启用一个续跑规则。 [DSH 包安装说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md)

在 profile 的 `cordis.patch.yml` 加同 ID 配置。以下是观察模式和 Windows 日志路径示例。macOS 改成本机绝对路径。

```yaml
- id: dsh-turn-recovery
  config:
    mode: observe
    traceDir: 'D:/dsh-logs/turn-recovery'
    judgeTimeoutMs: 8000
```

重启所选 DSH profile，查找 `plugin/ready`。未配置 `traceDir` 时，结构化记录进入 DSH 宿主日志。配置目录后，插件按 UTC 日期追加到 `turn-recovery-YYYY-MM-DD.jsonl`。本地文件写入失败会告警并回退到宿主日志。先在两个测试会话只读检查同一组临时文件，核对各自的收尾日志。随后可以设置 `mode: continue`，重载配置，再验证两条会话能否各自续跑。关闭续跑时改回 `observe`。卸载用 `dsh plugin --profile recovery-test remove dsh-turn-recovery`。

## 一次事故怎么取证

先写下 **出事的会话 ID、回合号、时间和正在做的任务 ID**，记下 DSH 宿主、客户端和插件版本。用 `session_id`、`turn` 找收尾和结束记录；有的队列事件没有回合号，再通过同一条 `message_id` 关联。下面以已知会话和回合为例，可在 Windows 的 PowerShell 中读取本地日志。

```powershell
$session = '<会话 ID>'
$date = '<UTC 日期 yyyy-MM-dd>'
Get-Content "D:/dsh-logs/turn-recovery/turn-recovery-$date.jsonl" |
  ForEach-Object { $_ | ConvertFrom-Json } |
  Where-Object { $_.session_id -eq $session } |
  Select-Object at, type, turn, step, seq, attempt_id, call_id, message_id, reason, decision
```

| 先对哪里 | 需要保存什么 | 能区分的情况 |
| --- | --- | --- |
| 模型输出进入宿主 | `adapter/start`、`adapter/end`、`assistant/message` 或 `assistant/attempt`，带 `attempt_id`、事件 `seq` 和结束原因。 | 宿主只收到正常文本，还是收到了工具调用片段。出现完整工具块但组装后的消息缺失时，查适配和消息组装。 |
| 宿主接手工具 | 同一 `call_id` 的 `assistant/message`、`tool/call`、`tool/result`；需要人工许可时加 `approval/asked` 与 `approval/decided`。 | 有调用请求后，实际派发、被拒、报错、结果不明各有对应记录。 |
| 续跑是否真的被调度 | 依次核对 `recovery/decision` 的 `steer_requested`、`inbox/queued` 的 `target: next-step`、同 ID 的 `inbox/claimed`，再看下一条 `step/start` 或 `turn/end`。 | 第一条只是提出。实际入队仍可能被取消或丢弃。有领取并进入新步骤才说明循环继续。入队后无取消、无新步骤却直接结束时，带同次事件去查 Loop。 |
| 客户端 | 同一会话和回合的截图与宿主 `turn/end`。 | 宿主记载中断或错误时，能核对客户端是否错误显示正常结束。 |

### 原始内容从哪拿

插件的 JSONL 是**本地索引**，只写关联 ID、事件类型、结构化状态和耗时。任务文字、推理内容、工具参数与结果正文、请求头和凭据由索引排除。查看同一个 `session_id` 和 `seq` 的原生 DSH 会话事件。若 profile 已提供授权的 `session_event_read`，可传 `{"session_id":"…","seq":123,"before":2,"after":4}` 读取单条原事件和上下文。若未挂载该查询工具，从实际 profile 的 session persistence 或管理端导出同一段会话日志。物理文件位置和压缩格式以实际 provider 配置为准。截图、口头自述和 `tool/call` 总数可以辅助定位。 [原生会话事件](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/session.md) · [事件读取工具](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/tool-catalog.md#session_event_read) · [持久化方式](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md)

`assistant/message.stream` 保存的是 **Provider 适配器交给 DSH 的规范化流**。若要验证「供应商的 HTTP 响应里确实有完整工具请求，但 DSH 在转换时丢了它」，需要在供应商日志或已授权的本地代理上，用一条专用测试请求保留原始响应事件。关联供应商请求 ID（若有）、时间、目标模型、工具调用 ID 和完成原因；截取相关字段即可。DSH 的规范化流和本插件无法补录适配前已经丢掉的 HTTP 内容。 [流的边界和类型](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/llm-streaming.md)

如果本次回合启动了外部作业，可带上作业 ID、对应工具调用和最终状态。提交问题时，保留经核对的时间线和必要的脱敏片段，原始会话日志留在本地。

## 验证

`npm test` 使用替身宿主和判定，不调用真实模型。已覆盖两个同号会话并行、零工具承诺、审批与取消、判定超时、工具片段未组装、日志字段关联及正文排除。真实 profile 上的加载、来源标记持久化和同回合领取仍要按上面的步骤验收。
