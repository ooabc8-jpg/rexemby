# live-emby

把 Angel Live 直播插件转成 Emby 服务器，供 Rex 播放器添加。13 平台每平台一库，分类文件夹，FLV 转 HLS。

- `server.js` Emby 接口层（端口 8099，ADMIN_PASSWORD 环境变量或 data/password.txt）
- `live.js` Angel Live 插件运行器（自动拉取 plugins.xcliu.me）
