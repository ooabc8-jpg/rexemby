<p align="center"><img src="assets/icon.svg" width="160" alt="RexEmby 图标"></p>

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
- 猫源视频（CatPawOpen）：支持**整包 `.md5` 链接订阅**（像墨白一样贴 `…/dist/index.js.md5`，自动下载校验 MD5 + 源仓 `sources/`、6 小时自动检查更新、整包跑在独立子进程且只监听 127.0.0.1），也保留单文件 JS 单源添加；每个启用的站是一个「猫源 · 名称」Emby 视频库（库 → 分类 → 影片/剧集 → 选集 → 播放），m3u8 由服务端代理并重写分片/子清单/密钥地址，支持 Range 透传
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

镜像由 GitHub Actions 在推 `main` 时自动构建（linux/amd64 + linux/arm64），也有版本号标签如 `ghcr.io/shanelilili/rexemby:0.7.26`。

### 方式二：Docker Compose

```bash
git clone https://github.com/shanelIlIlI/rexemby.git
cd rexemby
docker compose up -d --build
```

默认端口 `8097`。端口被占就改 `docker-compose.yml` 里的端口映射，例如 `"18097:8097"`。

### 方式三：直接跑 Node

需要 Node >= 22，先装依赖：

```bash
git clone https://github.com/shanelIlIlI/rexemby.git
cd rexemby
npm install --omit=dev
node src/supervisor.js
```

环境变量：`PORT`（默认 8097）、`HOST`、`DATA_DIR`（默认 `./data`）、`PANEL_PASSWORD`（不设则首次启动自动生成，存 `data/panel-password.txt`）、`BUNDLE_MD5_URL` / `BUNDLE_ENC_URL` / `BUNDLE_DECRYPT_URL` / `BUNDLE_TOKEN`（模块包地址与授权码，全部可选：不填就用内置默认包，装上即用；想换自己的包或以后上锁时再填，面板里填也可以）。

支持 amd64 和 arm64，NAS、树莓派都能装。

## 面板教程

1. 浏览器打开 `http://服务器IP:8097/panel`，用面板密码登录（首次自动生成的在 `data/panel-password.txt` 里看）。
2. 进「账号」页改掉默认播放账号 `admin/admin`，也可以新建账号给家人用。面板密码在账号页最下面改。
3. 模块包：内置默认包，装上即用——仓库里不放明文模块，xn·Music、番茄畅听、喜马拉雅、播客走内置默认加密包地址，首次启动自动拉取、内存加载，不用填地址、不用授权码；之后每 6 小时自动检查更新，失败保留旧版。听友FM、悦听吧、275听书、猫耳FM 启动时自动从 hub 拉取安装，之后每 6 小时检查更新。想换自己的包或以后上锁，可在「媒体库」页「模块包 → 高级：包地址与授权码配置」里填 bundle.md5 地址、bundle.enc 地址、解密服务地址和授权码（授权码保存后不回显，留空不改，清空地址保存即恢复内置默认），也可以用环境变量 `BUNDLE_MD5_URL` / `BUNDLE_ENC_URL` / `BUNDLE_DECRYPT_URL` / `BUNDLE_TOKEN`，或在 `data/bundle-defaults.json`（建议权限 0600）里写 `{"md5Url":"…","encUrl":"…","decryptUrl":"…","token":"…"}` 预置；优先级：面板填的 > 环境变量/默认文件 > 内置默认包。
4. 进「模块管理」页：点模块名字可以改名（留空恢复原名）；模块开关、参数（音质、LX 音源链接等）在这里改；页面下方「账号登录」区点平台图标扫码登录网易云 / QQ / 酷狗 / 咪咕 / 哔哩哔哩（需配置本地 CK 登录服务地址和 Key），酷我 / 汽水 / YouTube 走模块登录页，也可以直接粘贴 Cookie。登录成功图标下会显示「已登录」。
5. 组合建库、缓存清理在「媒体库」页；播放慢、没声音先看「播放诊断」和「日志」。
6. 更新在「在线更新」页点「检查更新」，有新版点「立即更新」自动完成。更新分两个通道，默认「正式版」（读仓库 `update.json`，测好的版本才推送）；切到「测试版」（读 `update-beta.json`）会先收到作者还在测试的新版，可能不稳定，作者自己先切测试版验证、测好再把同一版本同步到正式版清单，正式版用户才看到更新：更新包带 SHA256 校验（Release 附 `SHA256SUMS`），更新前自动备份被覆盖的文件（只留 3 份），重启后守护脚本轮询 `/healthz`，新版起不来会自动回滚旧版。容器需 `--restart unless-stopped`。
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

## 猫源视频（CatPawOpen）

[CatPawOpen](https://github.com/woleigedouer/CatPawOpen) 的整包或单文件 JS 源都可以接进 RexEmby，在 Emby 客户端里看电视。

### 整包订阅（`.md5` / `index.js` 链接，推荐）

面板「媒体库」页 →「猫源视频（CatPawOpen）」→「整包订阅（.md5 / index.js）」：

1. 填整包订阅链接，例如 `https://raw.githubusercontent.com/woleigedouer/CatPawOpen/main/dist/index.js.md5`（填 `…/dist/index.js` 也可以，会自动推导 `.md5` 和同级 `index.config.js`），点「订阅 / 更新」。
2. RexEmby 会：
   - 用带 SSRF 校验的 `safeFetch` 下载 `index.js` 并与 `.md5` 校验（不一致直接拒绝）；
   - 下载 `index.config.js` 并校验它的 `.md5`（没有则用最小默认配置）；
   - 从同仓 `sources/index.json` 下载全部视频源（`sources/*.js`）到 `data/catpaw-bundle/custom-spiders/`，逐个校验 `sha256` 前 16 位 `revision`，失败的单源记告警并跳过（有旧文件就沿用旧文件）；
   - 把整包作为**独立 Node 子进程**（`src/catpaw-bundle-runner.js`）跑在 `127.0.0.1` 随机端口上（整包原本会监听 `0.0.0.0` + 弹幕端口 `9321`，运行器内强制所有 `listen` 只绑 `127.0.0.1`，不会暴露到局域网/公网）；
   - 通过回环 HTTP `POST /spider/<key>/3/<home|category|detail|play|search>` 调用各站，接进 RexEmby 既有的 Emby 视频层：每个已加载的站一个 `lib-catb-<key>` 视频库「猫源 · 名称」。
3. 每 6 小时自动比对 `.md5` 与 `sources/index.json` 指纹，有变化就下载到 `staging/` 校验 → 停旧子进程 → 换文件 → 起新子进程确认 `/full-config` 正常；**新版本起不来就自动回滚旧版并恢复运行**。面板也有「检查更新」「重启」「移除」和总开关；「站点列表」里可单独启停某个站（停用的站不建库）。
4. 未订阅或总开关关闭时**完全不启动子进程**，纯音频用户零额外内存开销。
5. **配置中心入口**：整包运行后，「整包订阅」卡片里会出现「打开配置中心」按钮（新标签页打开），在面板登录保护下直接使用 CatPawOpen 自带的 `/website` 配置中心：网盘扫码 / Cookie（夸克、UC、115、阿里、百度、迅雷等）、TG、弹幕、站源参数、备份等都在里面改，**不用给整包多开任何公网端口**。RexEmby 把它反向代理到 `127.0.0.1:<随机端口>/website`（代理前缀 `/api/panel/catpaw-bundle/ui/`，外加 `/api/panel/catpaw-bundle/full-config` 只读别名），**每个请求（含 POST/PUT/DELETE）都校验 RexEmby 面板登录**，未登录返回 401；整包未订阅 / 已停用 / 未运行时返回 503 友好提示；只代理 `/website` 配置界面与配置 API，不代理 `/spider/...` 播放接口。整包自己的 `catpaw_panel` Cookie 会被收窄到代理前缀，名为 `panel` 的 Cookie 一律不转发（不会覆盖 RexEmby 面板会话）。

**内存提示（2GB 级小内存 NAS，如 H618 2.34GB）**：CatPawOpen 整包子进程空载约 325MB RSS，加载 59 个视频源后约 370–395MB RSS（Node 22 实测），加上 RexEmby 主进程请预留 ≥ 600MB 余量；内存紧张时可以不订阅整包，或在面板关闭整包开关 / 用单源模式只添加常用的几个源。

**整包已知限制**：
- 整包内置的部分站依赖登录 / Cookie / TG 配置（TG搜、TG搜²、TGFileBot、TG视频、全盘搜、PanSou、123社区、我的等），默认未配置时可能搜不到或播放失败；这类配置现在在「打开配置中心」里改（见上）。
- 配置中心是整包自带的 `/website` 前端（React / antd 脚本从 `https://lib.baomitu.com` CDN 加载，浏览器需能访问该 CDN）；RexEmby 只代理配置界面与配置 API，整包里的播放/主题等其它页面不走这个代理。OAuth 授权回调（123 网盘 OpenList / LitePan）回到代理前缀时同样要求 RexEmby 面板登录 Cookie 在浏览器里。
- 只有 `sources/index.json` 里的 type=3 站会下载并建成 Emby 视频库（type=4 的推送源不建库）；`sources/index.json` 缺失或某些单源下载失败时会回退旧文件并在面板显示告警。
- 整包日志取子进程最近输出显示在面板状态里；子进程意外退出会自动重启最多 3 次（2s/5s/15s 退避），之后需手动点「重启」。
- 数据都在 `data/catpaw-bundle/`：`index.js`、`index.config.js`、`custom-spiders/*.js`、`default.db.json`（整包自身配置/收藏）、`state.json`（订阅状态与站点启停）；移除订阅会清空该目录。

### 单源模式

1. 面板「媒体库」页最下方「猫源视频（CatPawOpen）」→「猫源视频（单源）」：填源的 raw 地址（例如 `https://raw.githubusercontent.com/woleigedouer/CatPawOpen/main/sources/金牌.js`）或直接粘贴单源 JS 源码，点「＋ 添加猫源」。
2. 启用的猫源会在 Emby 里出现一个「猫源 · 名称」媒体库（`CollectionType: movies`）：库根是源 `/home` 的分类文件夹，点进分类拉 `/category`（带 StartIndex/Limit 分页），影片/剧集进 `/detail`，多集做成 Series → Season 1 → Episode，播放走 `/play`。
3. 播放：`/emby/Videos/{id}/stream` 代理上游，m3u8 会被拉下来重写成走本服务 `/emby/Videos/{id}/proxy`，再把源的 header（Referer / UA / Cookie 等）带给上游；mp4 等直链按 Range 透传。
4. 面板里可以看每个源的状态（可用 / init 异常 / 不兼容 / 已停用）、最近错误，点「更新」按地址重新拉源码，「重试」重新加载，「删除」移除。

已知限制：依赖 `@catpaw/*` 私有包的网盘源（约 26 个）和其它未随包安装的 npm 依赖不加载，面板标「不兼容」；多线路（`$$$`）只取第一条有内容的线路；需要网页解析的线路（`parse: 1` 且不是直链）暂不支持；TVBox 源未做。单源源码和缓存在 `data/catpaw/`（`<key>.mjs`、`<key>.db.json`、`items.json`）。

## 健康检查

`GET /healthz` 返回版本、运行时长与模块加载数，Docker / Compose 已配 healthcheck。

## 常见问题

- **面板打不开**：确认容器在跑 `docker ps`，端口没被占，防火墙放行。
- **模块包没加载**：媒体库页看模块包卡片的错误提示，点「检查模块包更新」重试；内置默认包不用填授权码，只有自己换了带授权码的包、提示 401 时才需要在「模块包 → 高级」里填对授权码（或清空地址恢复内置默认）；解密服务挂了模块加载不出来，稍后再点检查。
- **扫码登录失败**：服务器 IP 容易被平台风控（尤其网易云），失败就粘贴 Cookie。
- **播放一直加载**：第一次取址要几秒，预加载和缓存后会快；看播放诊断页。
- **收藏没同步**：部分客户端收藏只存本地，不发服务端，属客户端行为。

## 安全提醒

面板别直接暴露公网，内网或 Tailscale 里用；要公网访问请套 HTTPS 反向代理。模块在 `node:vm` 沙箱里运行，只跑信得过的模块。整包订阅（CatPawOpen `.md5`）会下载并运行订阅链接指向的 JS 代码（和墨白整包订阅同理），虽在独立 Node 子进程里、只监听 `127.0.0.1`、不暴露端口，但它以容器用户身份运行（能读写 data 目录），请只订阅可信来源。整包配置中心（`/api/panel/catpaw-bundle/ui/`）也全部走面板登录校验（含 Cookie / `X-Panel-Token`，未登录 401），只反代到本机 `127.0.0.1` 的整包端口，不开放任意 URL 代理。代理封面/音频流/歌词时有 SSRF 校验，拦截内网与云元数据地址（含重定向每一跳）；自建源确实在内网时可设环境变量 `ALLOW_PRIVATE_UPSTREAM=1` 放行（公网部署不推荐）。模块包是内置默认包、装上即用（同短剧 FAKEMBY 模式）：解密服务只解当前官方包 md5、按 IP 限流，包明文只在服务端内存加载、不落盘；这防的是拿到加密包文件看源码，不防能连上解密服务的人。如需上锁，可给解密服务开启授权码校验（`BUNDLE_REQUIRE_TOKEN=1` + 授权码列表），客户端在面板/环境变量里填 `BUNDLE_TOKEN` 即可，授权码只存本地配置、面板不回显。

## 已知限制

- 无转码，只 DirectPlay，源是什么格式客户端就得能解什么（FLAC 需客户端支持）
- 多用户共用同一份模块配置（Cookie 等）

## 本 Fork 的改动

在原版 RexEmby（8097，音乐/有声书/播客）基础上：

- `src/server.js` 合入 9 个本地补丁：Subsonic t+s 鉴权、有声书 MusicAlbum 类型、AlbumIds 章节查询、媒体库封面、收藏/播放列表、音乐分区封面、音乐总库封面、6 个听书平台独立库、Audiobookshelf 书签收藏同步。
- 新增 `catvod-emby/`：影视子服务（默认 8098），catvod 源转 Emby 媒体库，一站一库、分类文件夹、HLS 代理。catvod 第三方源包需自行放入，见其 README。
- 新增 `live-emby/`：直播子服务（默认 8099），Angel Live 插件目录转 Emby 媒体库，一平台一库，纯 FLV 平台经 ffmpeg 转 HLS。

原项目与作者署名见上方及 LICENSE（MIT）。

## License

MIT
