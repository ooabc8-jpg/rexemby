package com.ooabc8.tvplayer;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.os.Handler;
import android.os.Looper;
import android.util.LruCache;
import android.widget.ImageView;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Tiny poster loader with memory cache. */
public class ImageLoader {
    private static final ImageLoader INSTANCE = new ImageLoader();
    private final LruCache<String, Bitmap> cache = new LruCache<String, Bitmap>(24 * 1024 * 1024) {
        @Override protected int sizeOf(String k, Bitmap v) { return v.getByteCount(); }
    };
    private final ExecutorService pool = Executors.newFixedThreadPool(4);
    private final Handler main = new Handler(Looper.getMainLooper());

    public static ImageLoader get() { return INSTANCE; }

    public void load(final String url, final ImageView view) {
        view.setTag(url);
        Bitmap hit = cache.get(url);
        if (hit != null) { view.setImageBitmap(hit); return; }
        view.setImageBitmap(null);
        view.setBackgroundColor(0xFF263238);
        pool.execute(new Runnable() {
            @Override public void run() {
                Bitmap bmp = null;
                try {
                    HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                    c.setConnectTimeout(10000);
                    c.setReadTimeout(20000);
                    c.setRequestProperty("User-Agent", "TvPlayer/1.0");
                    InputStream in = c.getInputStream();
                    bmp = BitmapFactory.decodeStream(in);
                    in.close();
                } catch (Exception ignored) { }
                if (bmp != null) {
                    // downscale huge covers to keep TV memory sane
                    if (bmp.getWidth() > 480) {
                        int h = Math.max(1, bmp.getHeight() * 480 / bmp.getWidth());
                        bmp = Bitmap.createScaledBitmap(bmp, 480, h, true);
                    }
                    cache.put(url, bmp);
                }
                final Bitmap result = bmp;
                main.post(new Runnable() {
                    @Override public void run() {
                        if (url.equals(view.getTag()) && result != null) {
                            view.setBackgroundColor(0x00000000);
                            view.setImageBitmap(result);
                        }
                    }
                });
            }
        });
    }
}
