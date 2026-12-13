# 外刊图书馆

[打开 Telegram 机器人](https://t.me/Economist_push_bot) · [订阅「外刊图书馆 每周更新」](https://t.me/the_econimist_weekly)

这里可以查找《经济学人》（The Economist）、《纽约客》（The New Yorker）、《大西洋月刊》（The Atlantic）和《连线》（WIRED）。无需订阅频道就能在机器人里查刊。

## 怎么找刊

- **看最新一期**　点「🆕 最新期刊」，或从「📚 期刊首页」选刊名、月份和具体日期。
- **找往期**　直接发 `WIRED 2026-10`、`经济学人 2026年12月` 或 `Economist 2026-12-05`。
- **下载**　点封面下的格式按钮。PDF、EPUB、MOBI、AZW3 以当期实际提供的格式为准，缺封面时显示文字卡片。
- **反馈**　链接打不开时点「🚩 报告本期问题」，机器人会带上刊名和日期。其他建议可发到「💬 意见反馈」。

频道每周日 **18:00（北京时间）** 开始更新。有新刊且有下载链接才发，每期一张卡片，静默发布。机器人不会给读者群发私信。

## 运行与维护

正式版用 **Cloudflare Workers + D1** 接收 Telegram Webhook、更新索引和记录发送回执。北京时间每天 00:17 清理过期数据，10:11 查新，周日推送前再查一次。GitHub 同步代码不会自动部署 Worker。旧版 `monitor.yml` 保留供回退，请保持停用。

下载按钮跳转到[上游仓库](https://github.com/hehonghui/awesome-english-ebooks)提供的文件。各期内容的版权归原权利人所有，分发前请单独核实授权。管理面板和个人文件直发仅对绑定的管理员开放。

统计使用去标识化的用户编号，不保存搜索原文。频道和私聊分别统计链接访问，转发的私聊链接仍归于原卡片。访问可能包含预取，无法确认读者是否保存文件。为转达回复，反馈正文与 Telegram 数字会话标识单独存储。原始事件与反馈按 90 天清理，Telegram 聊天记录由各端管理。

## 本地测试

使用 Python 3.12 和 Node.js 24，在仓库根目录安装依赖后运行离线测试。

```sh
python -m pip install -r requirements.txt
python -m unittest discover -s tests
node --test worker/tests/*.test.mjs
```

默认配置连接测试环境，仓库里的两套模板均关闭频道推送。部署时使用独立的 Bot、D1 和 Worker Secrets，勿提交本地配置或令牌。

[部署与验收](docs/deployment.md) · [频道推送](docs/broadcast.md) · [统计口径](docs/analytics.md) · [回退](docs/rollback.md) · [旧版文档](docs/legacy-v1.md)
