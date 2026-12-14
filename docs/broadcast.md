# 四刊汇总与永久导航

## 正式频道由 Cloudflare Worker 推送

北京时间每天 10:11 只读检查四刊目录，周日 18:00 再检查。仅当有新增、正式频道已绑定且置顶、机器人与管理员权限复核通过时，逐期静默推送。每期单独展示封面、刊名、刊期、本周序号和本期按钮。只分段读取 EPUB 中声明的封面，缺图或 Telegram 明确拒绝图片时本期用文字。发送结果不明时暂停，不盲目补发。无定时私聊。测试环境保留查新和清理，周推送已关闭。两套环境的配置与基线见 [部署说明](deployment.md)。

应用所有 D1 迁移后，`week_plan` 固定本周最多 20 期，超出顺延，每批最多 3 期。已有计划只在当周索引版本匹配时续发。`test_digest` 兼容历史整周记录和逐期编号，每一期使用独立的消息回执和下载链接标识。

`GITHUB_READ_TOKEN` 只需公开仓库只读权限。令牌返回 401 时尝试匿名访问一次，403 或 429 按限流规则处理。周日 18:00 漏跑、查新或验权临时失败时可在当晚指定时点补试，详见 [周日推送与故障恢复](deployment.md#周日推送与故障恢复)。日常查新不会触发补发。

测试模板未配置周日触发器。测试推送需单独授权，绑定私密测试频道、配置周日触发器并启用 `DIRECT_SCAN` 和 `CHANNEL_WEEKLY`。仅关闭 CHANNEL_WEEKLY 可保留查新。管理员可在「服务状态」查看最近结果，「更新索引」只查新。config/test-baseline.json 固定首次上线时的 172 期，更新 data/index.json 时不要覆盖它。D1 的 test_digest 逐期记录发送结果，回执不明会暂停，请先人工核对频道，避免重复发帖。

执行 0009 迁移后，可在忽略的测试本机配置设置 `PRODUCTION_LINK_ORIGIN` 为已核实的正式源地址，同时将 `CHANNEL_LINK_ORIGIN` 设置为不同的测试 Worker HTTPS 源地址（两者均不含结尾斜杠），在每期下按实际格式展示 GitHub Raw 链接。Worker 只为已发布周报的随机链接和索引中校验通过的文件返回 302，不代理文件。禁发期次不生成链接。转发链接也可访问，公开前需核对分发许可。未启用时仅 GRANTS 已批准的格式通过 Bot 交付。

「下载统计」按北京时间今日、本周、本月分别展示 GitHub 链接访问及 Bot 请求。链接按天和格式累计，不保存访问者身份，无法排除管理员或所有预取。Bot 读者及管理员自测分开统计，超时标为未确认。两种数据都无法证明已保存到本地。

以下 Python 工具仅用于独立演练。不要与 Worker 对同一个频道同时启用。

## 先预览

在仓库根目录运行 `python -m scripts.broadcast_weekly`。首次运行只用每刊最新一期展示排版。建立基线后，预览显示本次待发内容。两种预览都不会调用 Telegram。

脚本根据 `data/index.json` 里尚未登记的期次生成周汇总。日期范围采用北京时间本周一至周日，补录的旧刊也会显示原期刊日期。每页最多 20 期，同刊多期共用一个期刊入口。没有新增时不发消息。不从上游取封面或文件。只有经人工核准的封面才能由密钥配置 `BROADCAST_COVERS_JSON` 提供，格式为期次 ID 到该 Bot 已拥有的 Telegram 图片 file_id 的 JSON 映射。默认只发文字。

## 独立测试频道

- 配置 `BROADCAST_ENV=test`、`BOT_USERNAME=PeriodicalLibraryTest_bot` 和私密测试频道的数字 `CHANNEL_ID`。脚本仅在实际对 Telegram 操作时读取 `BOT_TOKEN`。使用独立密钥，不在命令行、文件或日志中写入 Token。
- 首先成功运行 `python -m scripts.update_index`。确认测试 Bot 能从该版索引打开对应期次，再执行以下操作。索引刷新失败时停止，保留旧索引供检索。不能用旧索引判定本周没有新增。
- `python -m scripts.broadcast_weekly --baseline` 把现有全部期次标记为历史数据，不联网、不发消息。已有状态时拒绝覆盖。
- `python -m scripts.broadcast_weekly --pin` 主动创建并置顶导航。重复执行复用已记录的消息。不会自动取消任何旧置顶。
- `python -m scripts.broadcast_weekly --send` 仅发送基线之后尚未发送的期次。程序发消息前校验 Token 对应的 Bot 用户名、频道 ID、类型及测试频道的私密状态。

默认检查点是 `data/broadcast.json`，可用 `--state 路径` 选择独立文件。父目录须存在。程序记录目标绑定摘要、期次 ID、置顶进度、待核对批次和最近广播时间。测试和正式环境不得共享检查点或密钥。同一台机器的相同状态文件用独占锁保护，异地并发还需要统一调度。

## 可选的测试工作流

[weekly.yml.disabled](workflows/weekly.yml.disabled) 是未启用的示例。仅在获得测试环境授权之后按下列步骤启用。

1. 在隔离的测试仓库使用已审核的 V2 代码，保持 V1 定时任务禁用，不导入任何生产密钥。创建专用状态分支 `periodical-v2-test-state`。初始分支可以只有说明文件。允许 GitHub Actions 写入该分支，保护默认分支并限制环境只能由审核过的默认分支访问。
2. 在 `periodical-test` 环境中设置 `TEST_CHANNEL_ID`、`TEST_BOT_TOKEN`。密钥仅供私密测试频道使用。将模板复制为测试仓库默认分支下的 `.github/workflows/weekly-test.yml`。检查环境保护规则后，将**仓库变量** `PERIODICAL_TEST_BROADCAST_ENABLED` 设为 `yes`。关闭时清除该变量并等待当前任务完成。
3. 依次手动选择 `preview`、`baseline`、`pin`，然后根据需要手动选择 `send`。初次建基线前的定时发送会被拒绝。模板默认每周日北京时间 19:07 尝试发送，可调整 UTC cron。调度时间不保证准点。可参阅 [GitHub 工作流语法](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax)。
4. 每次运行先刷新本次作业的索引，失败或与默认分支所存索引有差异时停止。可使用[停用的索引模板](workflows/v2-index.yml.disabled)在隔离环境中 更新测试仓库索引，确认测试 Bot 已同步，再重新运行。模板不会发布 Worker。工作流串行运行，从状态分支读取最新检查点，在线操作前先提交预留标记。成功后原子提交新检查点及解除标记。失败时尝试保存局部进度并保留标记。请勿在其他机器同时发送。

## 故障处理

每页发送前先将待确认操作写入本地状态。仅当 Telegram 返回消息 ID 后才记录该页成功。限流时最多按服务器要求等待 30 秒并重试一次。网络超时或其他异常时禁止盲目重发。

- 暂停调度，确认没有作业运行，取回最新状态分支。检查频道消息、作业日志、`pending` 和 `data/broadcast-inflight.txt` 对应的运行编号。
- 如果 `pending` 非空且已经找到对应消息，运行 `python -m scripts.broadcast_weekly --confirm-sent 消息ID`。确认完全没有发出时才可使用 `--confirm-unsent`。这两个操作只处理指定检查点，不调用 Telegram。使用自定义路径时仍须加同一个 `--state`。
- 若任务被中止或最终 Git 提交失败，远端可能只有预留标记，没有 `pending`。先从可用的本地状态恢复，逐页对照频道补齐已发期次和导航消息 ID，由负责人复核。无法确认时继续暂停。Telegram 成功与 Git 提交之间没有跨系统事务，仍可能重复发送。
- 完成核对后，在同一状态分支提交修复后的检查点并移除该次预留标记。若是本机异常中断，同样确认无进程持锁后才清除残留的同名 `.lock`。先预览，再恢复调度。

## 正式环境

正式频道由 Worker 独立推送，保留 V1 工作流和状态文件供回退。禁止同时运行 Python 广播器。请按 [部署说明](deployment.md) 核对正式基线及发送回执，勿复制测试回执或用最新索引覆盖基线。
