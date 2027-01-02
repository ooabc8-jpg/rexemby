# 影视直播电视版 (TvPlayer)

Android TV 播放器，接自建 Emby 服务：影视 8098（catvod-emby）+ 直播 8099（live-emby）。
遥控器 D-pad 操作，大字海报墙；首次启动填服务器主机/IP + 账号密码（只填主机，8098/8099 自动派生），保存在本机。

功能：影视/直播切换、库→分类→海报、详情选线路/选集、影视搜索、全屏播放
（Media3 ExoPlayer，HLS；左右快退/快进10秒，上下换集/换台，确定暂停/播放，播完自动下一集）。
直播走 DirectStreamUrl（/videos/{id}/stream），服务端把 FLV 转封装 HLS，ExoPlayer 不能直播 FLV。

兼容：minSdk 21（Android 5.0+），纯 Java 无 native 库，32 位（armeabi-v7a）盒子可装。

构建：`python3 fetch_deps.py` 下载 Media3 等依赖到 deps/，然后 `./build-manual.sh`
（aapt2+javac+d8+zipalign+apksigner 手动构建，不依赖 Gradle 联网；
工具链路径见脚本，图标 PNG 在 app/src/main/res/drawable-xhdpi/，未随源码快照推送）。
也有标准 Gradle 工程文件（settings.gradle / app/build.gradle），网络正常时可直接 assembleDebug。
