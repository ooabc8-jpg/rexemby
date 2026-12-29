# catvod-emby

把 catvod 影视源转成 Emby 服务器，供 Rex 播放器添加。每站一库、分类文件夹、收藏/播放列表、HLS 代理。

- `server.js` Emby 接口层（端口 8098，ADMIN_PASSWORD 环境变量或 data/password.txt）
- `runner.js` catvod 宿主注入运行器
- catvod 源包（src1/src2）为第三方，不在此仓库，需自行放入
