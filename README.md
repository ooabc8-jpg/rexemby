# RexEmby

Rex 音频模块转 Emby / Navidrome (OpenSubsonic) / Audiobookshelf 服务端。音乐、有声书、播客在 Rex 里原生浏览播放，不用切模块。

代码自己写的，面板参考过短剧 FAKEMBY 的布局思路。

## 功能

- 音乐：xn·Music 58 个分区一排一个库，排序和模块一致；网易 / QQ / 酷我 / 酷狗 / 咪咕 / 汽水 / B站 / YouTube / Spotify / Apple Music 聚合
- 有声书：番茄畅听、喜马拉雅、听友FM、悦听吧、275听书、猫耳FM，每平台一排，分类、继续收听
- 播客：xn·播客（Apple Podcasts 目录 + RSS 单集）
- 三接口同一地址：Emby、Navidrome Subsonic、Audiobookshelf
- 播放：取址缓存、下一首 / 下一集预加载、连播、封面缓存、收藏、同步歌词（Subsonic / Emby 歌词接口）
- 下载缓存：播放过的歌曲/章节后台下载到服务器本地（默认上限 2GB，面板可改/清空），再播走本地文件
- 断点续播同步：进度存服务端，Emby / Navidrome / Audiobookshelf 换设备接着听
- 播放统计：总次数/时长、今日、最常听与近 14 天（播放诊断页）
- 定时备份：默认每天自动备份配置、账号、收藏、进度、歌单、统计与模块登录状态，保留 7 份，面板可下载/恢复（备份含凭据，别外传）
- 歌单导入导出：面板媒体库页导出 JSON / M3U，导入时可自己起歌单名字，换机导入恢复
- py 源兼容（模块管理页有总开关，关掉后所有 py 源停用且不能导入新的）：TVBox Python 爬虫源（.py）可在面板「模块管理」导入，自动变成有声书库；导入时自动失效检测（分类/列表/章节/播放逐项测），面板显示可用 / 部分失效 / 已失效及原因（检测详情默认收起，点标题行箭头展开 / 收回），每天自动复测。只导入自己信任的源；老部署需用新 Dockerfile 重建镜像才有 python3
- 面板：模块管理、组合建库、账号登录、缓存统计、播放诊断、日志、在线更新
- 模块走加密包自动更新，失败保留旧版；面板一键更新

## 部署教程

### 方式一：直接拉镜像（最简单）

```bash
docker pull ghcr.io/shanelilili/rexemby:latest
docker run -d --name rexemby --restart unless-stopped \
  -p 8097:8097 -e TZ=Asia/Shanghai \
  -v ./data:/data ghcr.io/shanelilili/rexemby:latest
```

镜像由 GitHub Actions 在推 `main` 时自动构建（linux/amd64 + linux/arm64），也有版本号标签如 `ghcr.io/shanelilili/rexemby:0.7.23`。

### 方式二：Docker Compose

```bash
git clone https://github.com/shanelIlIlI/rexemby.git
cd rexemby
docker compose up -d --build
```

默认端口 `8097`。端口被占就改 `docker-compose.yml` 里的端口映射，例如 `"18097:8097"`。

### 方式三：直接跑 Node

需要 Node >= 22，零依赖：

```bash
git clone https://github.com/shanelIlIlI/rexemby.git
cd rexemby
node src/supervisor.js
```

环境变量：`PORT`（默认 8097）、`HOST`、`DATA_DIR`（默认 `./data`）、`PANEL_PASSWORD`（不设则首次启动自动生成，存 `data/panel-password.txt`）、`BUNDLE_MD5_URL` / `BUNDLE_ENC_URL` / `BUNDLE_DECRYPT_URL` / `BUNDLE_TOKEN`（模块包地址与授权码，可选，面板里填也可以）。

支持 amd64 和 arm64，NAS、树莓派都能装。

## 面板教程

1. 浏览器打开 `http://服务器IP:8097/panel`，用面板密码登录（首次自动生成的在 `data/panel-password.txt` 里看）。
2. 进「账号」页改掉默认播放账号 `admin/admin`，也可以新建账号给家人用。面板密码在账号页最下面改。
3. 模块包：仓库里不放明文模块，也不再内置包地址。进「媒体库」页「模块包 → 高级：包地址与授权码配置」，填作者给的 bundle.md5 地址、bundle.enc 地址、解密服务地址和授权码，保存后自动拉取加载 xn·Music、番茄畅听、喜马拉雅、播客；授权码保存后不回显，留空不改。听友FM、悦听吧、275听书、猫耳FM 启动时自动从 hub 拉取安装，之后每 6 小时检查更新。也可以用环境变量 `BUNDLE_MD5_URL` / `BUNDLE_ENC_URL` / `BUNDLE_DECRYPT_URL` / `BUNDLE_TOKEN`，或在 `data/bundle-defaults.json`（建议权限 0600）里写 `{"md5Url":"…","encUrl":"…","decryptUrl":"…","token":"…"}` 预置，面板里填的优先。
4. 进「模块管理」页：点模块名字可以改名（留空恢复原名）；模块开关、参数（音质、LX 音源链接等）在这里改；页面下方「账号登录」区点平台图标扫码登录网易云 / QQ / 酷狗 / 咪咕 / 哔哩哔哩（需配置本地 CK 登录服务地址和 Key），酷我 / 汽水 / YouTube 走模块登录页，也可以直接粘贴 Cookie。登录成功图标下会显示「已登录」。
5. 组合建库、缓存清理在「媒体库」页；播放慢、没声音先看「播放诊断」和「日志」。
6. 更新在「在线更新」页点「检查更新」，有新版点「立即更新」自动完成：更新包带 SHA256 校验（Release 附 `SHA256SUMS`），更新前自动备份被覆盖的文件（只留 3 份），重启后守护脚本轮询 `/healthz`，新版起不来会自动回滚旧版。容器需 `--restart unless-stopped`。
7. 下载缓存、定时备份、歌单导入导出在「媒体库」页；播放统计和续播进度在「播放诊断」页。

Cookie 和登录凭据只存本地 `data/config.json`（0600），面板不回显明文。面板密码与播放账号密码只存 scrypt 哈希（旧明文配置启动时自动迁移）；注意 Subsonic 的 t+s token 鉴权需要明文密码、已停用，客户端请用 p/enc: 方式。播放账号还是默认 `admin/admin` 时，面板概览页会有黄色提醒。

## Rex 添加教程

三种类型地址相同，都是 `http://服务器IP:8097`，账号用面板里建的播放账号。推荐音乐用 Navidrome、有声书用 Audiobookshelf，体验最好。

### 音乐（Navidrome）

1. Rex 里添加资源库，类型选 Navidrome / Subsonic。
2. 服务器地址填 `http://服务器IP:8097`，用户名密码填播放账号。
3. 保存后进库，58 个分区一排一个，收藏在第三排。

### 有声书 / 播客（Audiobookshelf）

1. Rex 里添加资源库，类型选 Audiobookshelf。
2. 地址、账号同上。
3. 保存后首页有继续收听、各平台一排，分类可筛选。

### Emby

1. Rex 里添加资源库，类型选 Emby。
2. 地址、账号同上。
3. 每个分区 / 平台是独立媒体库。

其他客户端也能连：Emby 官方端、Symfonium（Emby 音乐库）、任意 Subsonic 客户端、Audiobookshelf 官方端。

## 健康检查

`GET /healthz` 返回版本、运行时长与模块加载数，Docker / Compose 已配 healthcheck。

## 常见问题

- **面板打不开**：确认容器在跑 `docker ps`，端口没被占，防火墙放行。
- **模块包没加载**：媒体库页看模块包卡片的错误提示，点「检查模块包更新」重试；提示授权码不对（401）就是授权码没填或填错，在「模块包 → 高级」里重新填；解密服务挂了模块加载不出来。
- **扫码登录失败**：服务器 IP 容易被平台风控（尤其网易云），失败就粘贴 Cookie。
- **播放一直加载**：第一次取址要几秒，预加载和缓存后会快；看播放诊断页。
- **收藏没同步**：部分客户端收藏只存本地，不发服务端，属客户端行为。

## 安全提醒

面板别直接暴露公网，内网或 Tailscale 里用；要公网访问请套 HTTPS 反向代理。模块在 `node:vm` 沙箱里运行，只跑信得过的模块。代理封面/音频流/歌词时有 SSRF 校验，拦截内网与云元数据地址（含重定向每一跳）；自建源确实在内网时可设环境变量 `ALLOW_PRIVATE_UPSTREAM=1` 放行（公网部署不推荐）。模块包接口带授权码校验，授权码只存本地配置、面板不回显；授权码别外传，泄露了找作者换一个（作者可单独吊销）。

## 已知限制

- 无转码，只 DirectPlay，源是什么格式客户端就得能解什么（FLAC 需客户端支持）
- 多用户共用同一份模块配置（Cookie 等）

## License

MIT
