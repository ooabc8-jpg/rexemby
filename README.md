# RexEmby 音乐版

把 Rex 音乐 / 有声书 / 播客模块伪装成 Emby 服务器，Emby 兼容客户端（Emby 官方端、Symfonium 等）添加服务器即可浏览、搜索、播放，不用装模块。

第一版内置四个模块（夏恩自有）：

| 模块 | 库 | 内容 |
|---|---|---|
| xn·Music（xiaen.music） | 音乐 | 网易/QQ/酷我/酷狗/咪咕/汽水/B站/YouTube 聚合，内置聚合取址链，可选 LX 音源 |
| xn·番茄畅听 | 有声书 | 番茄免费有声书 |
| xn·喜马拉雅 | 有声书 | 喜马拉雅专辑（填 Cookie 后付费/订阅可用） |
| xn·播客 | 播客 | Apple Podcasts 目录 + RSS 单集 |

## 启动

需要 Node >= 22，零依赖。

```bash
node src/server.js
# 默认端口 8097，面板 http://服务器IP:8097/panel
```

环境变量：`PORT`（默认 8097）、`HOST`、`DATA_DIR`（默认 `./data`）、`PANEL_PASSWORD`（不设则首次启动自动生成，存 `data/panel-password.txt`）。

Docker Compose：

```yaml
services:
  rexemby:
    build: .
    container_name: rexemby
    restart: unless-stopped
    ports:
      - "8097:8097"
    environment:
      TZ: Asia/Shanghai
      # PANEL_PASSWORD: "改成你自己的面板密码"
    volumes:
      - ./data:/data
```

## 使用

1. 打开面板 `http://服务器IP:8097/panel`，用面板密码登录。
2. 所有需要登录的都在面板「模块管理」页下方「账号登录」区统一管理：平台官方图标三列排布，点图标打开登录界面，扫码登录各平台（网易云/QQ/酷狗/咪咕/哔哩哔哩走本地 CK 登录服务，地址/Key 也在该区配置；酷我/汽水/YouTube 走模块登录页）、退出/同步登录状态、喜马拉雅等各模块 Cookie 粘贴/清除；默认音质、LX 音源链接等非登录参数在「模块管理」的模块参数里填。Cookie 只存本地 `data/config.json`（0600），面板不回显明文。
3. 面板里创建/修改 Emby 账号（默认 `admin/admin`，务必改掉）。
4. 客户端添加 Emby 服务器 `http://服务器IP:8097`，用 Emby 账号登录，即可看到音乐 / 有声书 / 播客三个库。

库内结构：库根目录是模块的分区入口（精选歌单、榜单、分类等文件夹），点进去是专辑/歌单/歌曲，专辑详情是曲目列表。搜索走各模块自己的 search。

## 实现的 Emby 端点

```
/System/Info/Public  /System/Info  /System/Ping
/Users/Public  /Users/AuthenticateByName  /Users/{id}
/Users/{id}/Views  /Library/MediaFolders  /Library/VirtualFolders
/Users/{id}/Items（ParentId / IncludeItemTypes / SearchTerm / 分页 / IsFavorite）
/Items/{id}  /Items/{id}/PlaybackInfo  /Items/{id}/Images/*
/Audio/{id}/stream（302 直连；带防盗链头时代理转发并透传 Range）
/Search/Hints
/Users/{id}/FavoriteItems/{id}  /Users/{id}/PlayedItems/{id}
/Sessions/Playing*  /Sessions/Capabilities
/Artists /MusicGenres（暂返回空，见限制）
```

条目 ID 由模块 id + link 哈希生成，映射落盘 `data/items.json`，收藏/播放记录落盘 `data/userdata.json`，模块 storage 按模块隔离落盘 `data/storage/`。

## 模块沙箱

模块在 `node:vm` 沙箱里运行，宿主提供 `Widget.http`（返回 `{data, statusCode, headers}`，非 2xx 抛错，与 Rex 语义一致）、`Widget.storage`、`Widget.sharedCache`、定时器、`crypto.subtle`；`Widget.openWebView/alert` 为空实现（扫码登录走面板「模块管理」页下方「账号登录」区的 CK 登录服务，也可粘贴 Cookie）；`Widget.html`（cheerio）暂不支持。沙箱内不暴露 `require/process/fs`。

注意：`node:vm` 不是强安全边界。只跑自己信得过的模块；面板不要直接暴露公网，内网或 Tailscale 里用，公网请套 HTTPS 反向代理。

## 已知限制

- 无转码，只 DirectPlay；源是什么格式客户端就得能解什么（FLAC 需客户端支持）。
- `/Artists`、`/MusicGenres` 暂为空：歌手/流派浏览还没做全量索引，歌手信息在歌曲条目的 Artists 字段里。
- 歌词接口未接（模块有 loadSubtitle，后续补 `/Audio/{id}/Lyrics`）。
- 音乐库根目录是分区文件夹，不是平铺专辑墙；部分客户端对 Folder 类型的展示不佳。
- 播放地址现解析、缓存 60 秒；签名过期后客户端需重新请求 PlaybackInfo。
- 多用户共用同一份模块配置（Cookie 等），暂未做每用户独立 globalParams。
- 番茄畅听个别集（如扉页/版权页）本身无音频，取址返回空属正常。

## 在线更新（一键检查更新）

面板「在线更新」页点「检查更新」，服务会拉一份更新清单 `update.json` 和当前版本比对；有新版会显示版本号和更新说明，点「立即更新」自动下载更新包、备份旧版 `server.js` 到 `data/backups/` 并重启（容器需 `--restart unless-stopped` 且代码目录挂载，见 docker-compose.yml）。

更新源地址在面板里可改，保存在 `data/config.json` 的 `updateManifestUrl`。默认预留 GitHub raw 形式：

```
https://raw.githubusercontent.com/用户名/rexemby/main/update.json
```

以后项目放上 GitHub：把仓库根目录的 `update.json` 一起提交，面板里把「用户名」换成自己的 GitHub 账号即可。清单格式（仓库根目录已附示例 `update.json`）：

```json
{
  "version": "0.3.0",
  "url": "https://github.com/用户名/rexemby/releases/download/v0.3.0/rexemby-v0.3.0.tgz",
  "notes": "这一版改了什么，面板里会显示"
}
```

发新版流程：

1. 改代码，`src/server.js` 的 `APP_VERSION` 和 `package.json` 的 `version` 一起升版。
2. 打更新包：`tar -czf rexemby-vX.Y.Z.tgz src/server.js src/runtime.js`（包内只允许 `src/`、`modules/` 下的 `.js`，https 下载，≤20MB；坏包/语法错误会被拒绝，不落地）。
3. 更新包传到 GitHub Release（或任何 https 地址），把 `update.json` 的 `version`/`url`/`notes` 改成新版并提交到 main。
4. 各部署点面板「检查更新」→「立即更新」即可；手动填包地址在「高级选项」里保留。

## 自测

```bash
node test/e2e.js        # 登录→Views→入口→详情→搜索→PlaybackInfo→stream 全链路
node test/probe-music.js # 沙箱直接跑 xiaen.music 列表/搜索/详情/取址
```
