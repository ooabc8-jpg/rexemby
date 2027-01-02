package com.ooabc8.tvplayer;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.TextView;

import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.ui.PlayerView;

import java.util.ArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class PlayerActivity extends Activity {
    private ExoPlayer player;
    private PlayerView playerView;
    private TextView overlay;
    private EmbyClient client;
    private ArrayList<String> ids, names, overs;
    private int index;
    private boolean live;
    private boolean retried;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable hideOverlay = new Runnable() {
        @Override public void run() { overlay.setVisibility(View.GONE); }
    };

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        String host = getIntent().getStringExtra("host");
        int port = getIntent().getIntExtra("port", 8098);
        String user = getIntent().getStringExtra("user");
        String pass = getIntent().getStringExtra("pass");
        live = getIntent().getBooleanExtra("live", false);
        ids = getIntent().getStringArrayListExtra("ids");
        names = getIntent().getStringArrayListExtra("names");
        overs = getIntent().getStringArrayListExtra("overs");
        index = getIntent().getIntExtra("index", 0);
        client = new EmbyClient(host, port, user, pass == null ? "" : pass);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        playerView = new PlayerView(this);
        playerView.setUseController(true);
        playerView.setControllerShowTimeoutMs(4000);
        root.addView(playerView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        overlay = new TextView(this);
        overlay.setTextColor(Color.WHITE);
        overlay.setTextSize(22);
        overlay.setBackgroundColor(0x99000000);
        overlay.setPadding(36, 18, 36, 18);
        FrameLayout.LayoutParams olp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        olp.gravity = Gravity.TOP | Gravity.START;
        olp.setMargins(36, 36, 36, 36);
        root.addView(overlay, olp);
        setContentView(root);

        player = new ExoPlayer.Builder(this).build();
        playerView.setPlayer(player);
        player.addListener(new Player.Listener() {
            @Override public void onPlayerError(PlaybackException error) {
                if (!retried) {
                    retried = true;
                    showOverlay("播放出错，重新取地址…");
                    loadCurrent();
                } else {
                    showOverlay("播放失败：" + error.getMessage() + "（返回键退出，换一集/换线路试试）");
                }
            }
            @Override public void onPlaybackStateChanged(int state) {
                if (state == Player.STATE_ENDED && !live && index + 1 < ids.size()) {
                    index++;
                    retried = false;
                    loadCurrent();
                }
            }
        });
        loadCurrent();
    }

    private void showOverlay(String text) {
        overlay.setText(text);
        overlay.setVisibility(View.VISIBLE);
        main.removeCallbacks(hideOverlay);
        main.postDelayed(hideOverlay, 5000);
    }

    private void loadCurrent() {
        if (ids == null || ids.isEmpty()) { finish(); return; }
        final String id = ids.get(index);
        final String name = names != null && index < names.size() ? names.get(index) : "";
        showOverlay("加载中… " + name);
        io.execute(new Runnable() {
            @Override public void run() {
                try {
                    final EmbyClient.Playback pb = client.playback(id, live);
                    main.post(new Runnable() {
                        @Override public void run() {
                            MediaItem.Builder b = new MediaItem.Builder().setUri(pb.url);
                            if ("mp4".equalsIgnoreCase(pb.container)) b.setMimeType(MimeTypes.VIDEO_MP4);
                            else b.setMimeType(MimeTypes.APPLICATION_M3U8);
                            player.setMediaItem(b.build());
                            player.prepare();
                            player.play();
                            String hint = live
                                    ? "上下键换台 · 确定键暂停/播放"
                                    : "左右键快退/快进10秒 · 上下键上/下一集 · 确定键暂停/播放";
                            String over = overs != null && index < overs.size() ? overs.get(index) : "";
                            showOverlay(name + (over.isEmpty() ? "" : "\n" + over) + "\n" + hint);
                        }
                    });
                } catch (final Exception e) {
                    main.post(new Runnable() {
                        @Override public void run() {
                            showOverlay("取播放地址失败：" + e.getMessage());
                        }
                    });
                }
            }
        });
    }

    @Override public boolean onKeyDown(int keyCode, KeyEvent event) {
        switch (keyCode) {
            case KeyEvent.KEYCODE_DPAD_CENTER:
            case KeyEvent.KEYCODE_ENTER:
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
                if (player.isPlaying()) player.pause(); else player.play();
                showOverlay(player.isPlaying() ? "播放" : "暂停");
                return true;
            case KeyEvent.KEYCODE_DPAD_LEFT:
            case KeyEvent.KEYCODE_MEDIA_REWIND:
                if (!live) player.seekTo(Math.max(0, player.getCurrentPosition() - 10000));
                return true;
            case KeyEvent.KEYCODE_DPAD_RIGHT:
            case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD:
                if (!live) player.seekTo(player.getCurrentPosition() + 10000);
                return true;
            case KeyEvent.KEYCODE_DPAD_UP:
            case KeyEvent.KEYCODE_CHANNEL_UP:
                if (index > 0) { index--; retried = false; loadCurrent(); }
                else showOverlay(live ? "已经是第一个台" : "已经是第一集");
                return true;
            case KeyEvent.KEYCODE_DPAD_DOWN:
            case KeyEvent.KEYCODE_CHANNEL_DOWN:
                if (index + 1 < ids.size()) { index++; retried = false; loadCurrent(); }
                else showOverlay(live ? "已经是最后一个台" : "已经是最后一集");
                return true;
            case KeyEvent.KEYCODE_MENU:
                playerView.showController();
                return true;
            default:
                return super.onKeyDown(keyCode, event);
        }
    }

    @Override protected void onStop() {
        super.onStop();
        if (player != null) player.pause();
    }

    @Override protected void onDestroy() {
        super.onDestroy();
        if (player != null) player.release();
        io.shutdownNow();
    }
}
