# 外刊图书馆部署

## 正式环境

正式入口为 [外刊图书馆](https://t.me/Economist_push_bot)，频道为 [外刊图书馆 每周更新](https://t.me/the_econimist_weekly)。保留原 Bot 用户名，显示名独立设置。正式 Worker 和数据库均名为 `periodical-library`，测试环境使用 `-test` 后缀，两边不可共享数据库、Bot 或回执。正式库中 `test_channel` 和 `test_digest` 是沿用的表名。

1. 从 `worker/wrangler.production.toml` 复制出被 Git 忽略的 `worker/wrangler.production.local.toml`，填写正式数据库 UUID、已通过 Telegram 验证的数字频道 ID，并将 `PRODUCTION_LINK_ORIGIN` 与 `CHANNEL_LINK_ORIGIN` 同时设置为从 Cloudflare 控制台核实的现有正式 HTTPS 源地址（不含路径和末尾斜杠）。两项必须完全一致；占位值会拒绝运行。旧本机配置在下次部署前也须补填 `PRODUCTION_LINK_ORIGIN`。真实域名只保留在已忽略的本机配置中，不提交 Git。下文所有正式 Wrangler 命令均显式指定 `--config worker/wrangler.production.local.toml`，默认模板是测试环境。
2. 先执行 `wrangler d1 migrations apply periodical-library --remote --config worker/wrangler.production.local.toml`，在关闭周报的状态下部署。用 Worker Secrets 配置 BOT_TOKEN、ADMIN_USER_ID、WEBHOOK_SECRET、ANALYTICS_HMAC_SECRET 和 GITHUB_READ_TOKEN。管理员绑定频道创建者的数字账号。公开目录只读令牌到期前更新使用该令牌的 Worker 密钥，不写入仓库。
3. 核验原机器人身份、正式频道用户名、发布及编辑权限。检查旧任务没有运行并停用 GitHub Actions 的 monitor.yml。将 Telegram Webhook 指向正式 Worker 的 /webhook，设置匹配的 secret_token。通过管理面板刷新索引，绑定并静默置顶导航，核对 Telegram 和 D1 回执。已置顶时不要再发。
4. 正式基线 `config/production-baseline.json` 含 170 期，排除了切换时需要推送的两期。已发送期次由正式库回执去重。上线后不得用最新索引覆盖基线。核实后只在正式本机配置开启 CHANNEL_WEEKLY 并重新部署。
5. 北京时间每日 00:17 清理，10:11 查新，周日 18:00 开始推送。查询 task_status、week_plan 和 test_digest 检查计划、发送回执与空回执。若首触发缺失或频道核验失败且没有计划，先检查触发器和权限并核对已发记录。不要直接重跑旧版任务。

回滚时先关闭正式 CHANNEL_WEEKLY 并部署。保留数据库与导航记录，核对旧版 last_issue.txt、catalog_msg_ids.txt、source_state.txt 和正式回执后，才可考虑恢复旧任务。旧版没有接收消息的 Webhook。停用周报不会自动移除 Webhook 或撤回频道消息。

### 周日推送与故障恢复

- 保留原有定时任务。北京时间周日 18:00 查新并按期次发送。如果首次任务没有启动，18:03、18:08、18:10、18:20、18:30、18:40、18:50、19:10 中最早实际运行的时点可补跑。各时点共享同一周的启动记录，同一分钟的重复触发不会再消费一批。
- 正式频道只把至少有一个可用下载按钮的期次列入计划。上游只有目录、文件路径不匹配、大小无效或已禁用时，跳过该期并保留已发送记录。后续周日查到可用文件时，尚未发送的期次仍可入选。缺封面时仍发带链接的文字卡片。
- 建立计划前，Telegram 验权遇到网络异常、408、429 或服务端临时错误时会安排补试。每次补试都重新查新、核验频道及权限，并遵守服务端返回的等待时间。明确的身份或权限不符不会触发此类补试。已有计划按原规则续发。发送结果不明时继续暂停，人工核对回执后再处理。
- 只读令牌被 GitHub 拒绝（HTTP 401）时，仅向同一公开目录再请求一次，不带凭据。管理面板「服务状态」显示本次查新结果和令牌提示。公开接口也失败时保留旧索引，周日不使用旧索引推送。遇到 403 或 429 不切换身份，按已有规则处理限流。公开接口额度有限，仍需及时更新只读令牌。

离线验收可运行 `node --test worker/tests/weekly-recovery.test.mjs worker/tests/digest.test.mjs worker/tests/upstream.test.mjs worker/tests/schedule.test.mjs`。上线后核对 Worker 版本、触发器与 D1 中的 `task_status`、`week_plan`、`test_digest`。无需向正式频道发送测试消息。

### 正式 Bot 私聊下载

正式环境开启 `READER_LINKS = "enabled"` 后，私聊卡片会为上游目录中可用的格式显示下载按钮和大小。未在频道推送的往期也可查阅。有 EPUB 时尽量展示封面，提取失败仍显示按钮。管理员个人直发和已配置的 Telegram 授权文件仍沿用原有权限。

`/r/` 链接按期次和格式签名，可转发。打开时重新核对当前索引、文件路径和禁用状态，再跳转到与频道相同的 GitHub 原文件。线上快照缺失或读取失败时仅保留基础检索。频道 `/d/` 链接仍需发送回执。关闭 `READER_LINKS` 并重新部署会停止生成私聊链接，并让已发出的私聊跳转失效。更换 `ANALYTICS_HMAC_SECRET` 也会使旧签名失效。读者需重新打开该期获取新卡片。

### 域名变更与回滚

修改公开模板不改变已部署的 Worker。未验证新域名和旧链接兼容性前，沿用现有正式源地址，不修改 Telegram Webhook。生产校验与下载入口仍只接受配置中的精确源地址。若需迁移域名，应另行验证新 HTTPS 入口、旧 `/r/` 与 `/d/` 链接的兼容方案以及 Webhook；保留 D1、签名密钥和回执。切换失败时恢复原域名的两项本机配置、Worker 版本及原 Webhook，不重置数据库或签名密钥。不得仅替换公开模板中的域名并直接部署。

## 测试环境

1. 在仓库根目录运行 [离线测试](../README.md#本地测试)，使用 Wrangler 4 登录并确认账户。测试模板绑定 `PeriodicalLibraryTest_bot`，只定时查新和清理。其他实例需同步调整身份校验，勿复用正式 Bot、频道或密钥。
2. 准备独立 D1 `periodical-library-test`，将 `worker/wrangler.toml` 复制为已忽略的 `worker/wrangler.local.toml` 并填写测试数据库 UUID。若启用测试下载链接，额外填入已核实的正式 `PRODUCTION_LINK_ORIGIN` 和不同的测试 `CHANNEL_LINK_ORIGIN`；未配置下载链接时无需填域名。获得测试部署授权后依次执行以下命令。

```sh
wrangler deploy --config worker/wrangler.local.toml --dry-run
wrangler d1 migrations apply periodical-library-test --remote --config worker/wrangler.local.toml
wrangler deploy --config worker/wrangler.local.toml
```

3. 核对全部迁移已应用。通过 Worker Secrets 安全输入 `BOT_TOKEN`、`ADMIN_USER_ID`、`WEBHOOK_SECRET` 和 `ANALYTICS_HMAC_SECRET`。后两项使用独立随机值。按需配置仅可读取公开目录的 `GITHUB_READ_TOKEN`。勿把密钥写入命令历史、日志或仓库。
4. 用 `getMe` 核对测试 Bot，用 `getWebhookInfo` 确认端点归属。通过 `setWebhook` 注册测试 Worker 的 HTTPS 地址加 `/webhook`，`secret_token` 与 `WEBHOOK_SECRET` 一致，`allowed_updates` 仅含 `message` 和 `callback_query`。
5. 分别用管理员和普通账号验证找刊、帮助、反馈及管理入口。普通账号不能访问 `/admin` 或个人直发。读者链接需另行配置测试域名和 `READER_LINKS`，私密测试频道见 [频道说明](broadcast.md)。

## 文件与索引边界

- `PERSONAL_READING` 仅供绑定管理员按需读取上游文件。已核实许可的直发使用 `GRANTS` 按期次配置 `approved` 和格式对应的 Telegram `file_id`。文件编号不能跨 Bot 复用。撤销配置无法撤回已送达的文件。
- Worker 直接读取公开目录，无需 GitHub 写权限。[索引工作流样例](workflows/v2-index.yml.disabled) 仅供隔离演练，正式环境保持停用。退出测试参见 [回退说明](rollback.md)。
