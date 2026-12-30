# Enplay（并行试用部署说明）

Enplay 是 RexEmby 作者 shanelIlIlI 的 Go 重构版，**闭源二进制发布**（仓库不含源码），
本目录只记录部署方法，不存放二进制、不存放任何密码。
官方仓库：https://github.com/shanelIlIlI/Enplay

与现有服务并行运行，互不影响：

| 服务 | 端口 | 说明 |
|---|---|---|
| RexEmby（Node） | 8097 | 音乐 / 有声书，本仓库 `src/` |
| catvod-emby | 8098 | 影视，本仓库 `catvod-emby/` |
| live-emby | 8099 | 直播，本仓库 `live-emby/` |
| Enplay（Go） | 28097 | 音乐 / 听书 / 影视三合一，无直播 |

## 安装（Linux ARM64）

```bash
sudo mkdir -p /opt/enplay/data
cd /tmp
curl -L -o enplay.gz https://github.com/shanelIlIlI/Enplay/releases/latest/download/enplay-linux-arm64.gz
curl -L -o update.json https://github.com/shanelIlIlI/Enplay/releases/latest/download/update.json
sha256sum enplay.gz   # 与 update.json 里 linux-arm64 的 sha256 核对
gunzip -c enplay.gz | sudo tee /opt/enplay/enplay >/dev/null
sudo chmod +x /opt/enplay/enplay
```

amd64 机器把包名换成 `enplay-linux-amd64.gz`。

## systemd 自启

`/etc/systemd/system/enplay.service`：

```ini
[Unit]
Description=Enplay Media Aggregator (Go)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/enplay
ExecStart=/opt/enplay/enplay
Restart=always
RestartSec=3
Environment=PORT=28097
Environment=DATA_DIR=/opt/enplay/data
Environment=ENPLAY_WATCHDOG_RESTART=1
Environment=ENPLAY_UPDATE_BASE=https://github.com/shanelIlIlI/Enplay/releases/latest/download

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now enplay
curl -s http://127.0.0.1:28097/healthz
```

## 端口放行

云服务器安全组 + 机器内 iptables 都要放行 28097（REJECT 规则之前插入）：

```bash
sudo iptables -I INPUT <REJECT行号> -p tcp --dport 28097 -j ACCEPT
sudo netfilter-persistent save
```

## 首次配置

1. 浏览器打开 `http://<服务器IP>:28097/panel`，默认面板密码 `admin`，
   **立即在面板里改掉**（不要把默认密码面板暴露公网）。
2. 面板「账号」里改播放账号 `admin` 的密码。
3. 影视：面板里订阅主 / 附加双猫源（填猫源 `index.js.md5` 订阅链接），
   等站点加载完成；异常站点可一键重试 / 屏蔽。
4. 音乐登录：面板支持 B站 / 网易云 / QQ 扫码、粘贴 CK、短信登录，
   登录后取址更快、失败更少（匿名取址慢且部分歌取不到）。
5. Rex 添加：同一地址 `http://<服务器IP>:28097`，
   音乐选 Navidrome、听书选 Audiobookshelf、影视选 Emby，账号同上，HTTPS 关。

## 更新

- 面板「更多 → 在线更新」指向
  `https://github.com/shanelIlIlI/Enplay/releases/latest/download`
  （0.5.0-go.12 起在线更新可自动匹配架构；更旧版本需手动下载替换一次）。
- 手动更新：按上面安装步骤下载新包覆盖 `/opt/enplay/enplay` 后
  `sudo systemctl restart enplay`，数据在 `/opt/enplay/data` 不受影响。

## 备份 / 恢复

- 面板自带脱敏备份导出与一键恢复。
- 手动备份：停服务后打包数据目录
  `sudo tar czf enplay-data-backup.tar.gz -C /opt/enplay data`
  恢复时解压回 `/opt/enplay/` 再启动。
- 注意：模块包仍由作者服务器下发（加密包），作者关服后新装可能拉不到音乐模块；
  已部署实例的 data 目录请妥善备份。

## 已知差异（2026-12-31 并行试用实测）

- 无直播功能，直播仍用 8099。
- 闭源：作者不维护后无法自行修补丁，现有 8097 的本地补丁/速度优化不适用。
- 影视猫源会带入网盘类站点（无网盘凭据时点开多为空），可在面板屏蔽。
