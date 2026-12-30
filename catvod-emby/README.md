# catvod-emby

把 catvod 影视源转成 Emby 服务器，供 Rex 播放器添加。每站一库、分类文件夹、收藏/播放列表、HLS 代理。

- `server.js` Emby 接口层（端口 8098，ADMIN_PASSWORD 环境变量或 data/password.txt）
- `runner.js` catvod 宿主注入运行器
- catvod 源包（src1/src2）为第三方，不在此仓库，需自行放入
## 自动更新源

启动时及每 24 小时检查两个源的 index.js.md5（Darklessing/catvod、woleigedouer/CatPawOpen），md5 变化才下载新 index.js（校验 md5）替换并重启对应 catvod 子进程，随后按规则重新筛站（去重、排除网盘/搜索/音频/直播、只启用能返回列表的影视站）；失败自动回滚旧包。本地 index.config.js 不随更新覆盖（网盘凭据保持清空）。
