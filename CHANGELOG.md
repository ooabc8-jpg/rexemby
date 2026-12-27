# Changelog

## v0.7.20

- 新增 `.dockerignore`、`LICENSE`（MIT）、GitHub Actions 自动构建多架构镜像并推 `ghcr.io/shanelilili/rexemby`（linux/amd64 + linux/arm64）；README 补 `docker pull` 部署方式。
- 在线更新加固：独立守护脚本 `src/supervisor.js`（Docker/Compose 默认入口），更新包 SHA256 校验（Release 附 `SHA256SUMS`，清单 `update.json` 带 `sha256`），更新前备份被覆盖文件（只留 3 份），重启后轮询 `/healthz`，新版起不来自动回滚。顺带修好面板「立即更新」按钮的转义问题。
- SSRF 校验：代理封面/音频流/下载缓存/歌词时拦截内网、环回、链路本地与云元数据地址（169.254.169.254），含 DNS 解析与重定向每一跳；`ALLOW_PRIVATE_UPSTREAM=1` 可放行内网自建源。
- 密码哈希：面板密码与播放账号密码只存 scrypt 哈希，旧明文配置启动时自动迁移；Subsonic t+s token 鉴权因此停用，客户端请用 p/enc: 方式。默认 `admin/admin` 未改时面板概览页黄色提醒。
- py 源总开关：模块管理页可一键停用全部 TVBox Python 爬虫源（停用后不运行 python、不能导入新的 py 源）。
- `docker-compose.yml` 不再挂载整个 `./:/app`，只挂 `data/` 与 `modules/`。
- 新增轻量冒烟测试 `test/smoke.js`（起服务查 `/healthz` 与 Emby/Subsonic/ABS 基础接口），`npm test` 包含语法检查 + 冒烟测试。
- 手机端模块管理改单列横向卡片（图标左、名字中、开关右）。
- 代码拆分：`src/server.js` 拆出 `panel.js`（管理面板）、`cache.js`（内存缓存）、`updater.js`（在线更新）、`ssrf.js`、`auth.js`、`supervisor.js`。

## v0.7.19

- py 源检测详情默认收起，点标题行箭头展开/收回。

## v0.7.18

- 模块可点名字改名，全局生效。

## v0.7.17

- 加密包授权码加固：包地址不再内置，面板/环境变量填地址 + 授权码。

## v0.7.16

- TVBox Python 爬虫源兼容，导入自动失效检测。

## v0.7.15

- 导入歌单可自己起名字；定时备份排版整理。

## v0.7.14

- 下载缓存、定时备份、播放统计、断点续播同步、歌单导入导出。

## v0.7.13

- 歌词接口、Emby 歌手/流派接口、安全加固（登录限流等）。

## v0.7.12

- 有更新时「更多」小红点提示。

## v0.7.11

- 去掉模块标识，换官方图标。
