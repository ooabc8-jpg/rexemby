package com.ooabc8.tvplayer;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.AdapterView;
import android.widget.BaseAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.GridView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

// Live UI layout/function inspired by AngelLive tvOS (platform sidebar, room cards,
// favorites/history/search); no AngelLive code or assets copied.
public class MainActivity extends Activity {
    private static final int BG = 0xFF101418;
    private static final int CARD = 0xFF1C232B;
    private static final int ACCENT = 0xFF4FC3F7;
    private static final int TEXT = 0xFFECEFF1;
    private static final int MUTED = 0xFF90A4AE;

    private SharedPreferences prefs;
    private final ExecutorService io = Executors.newFixedThreadPool(3);
    private final Handler main = new Handler(Looper.getMainLooper());

    private FrameLayout root;
    private TextView status;
    private GridView grid;
    private PosterAdapter adapter;
    private EmbyClient film, live;
    private EmbyClient current;      // client for current grid
    private boolean liveMode = false;

    // navigation stack of screens (title + items + client)
    private static class Screen {
        String title;
        List<EmbyClient.Item> items;
        EmbyClient client;
        boolean live;
        Screen(String t, List<EmbyClient.Item> i, EmbyClient c, boolean l) {
            title = t; items = i; client = c; live = l;
        }
    }
    private final List<Screen> stack = new ArrayList<>();
    private TextView titleView;
    private Button btnFilm, btnLive;
    private LinearLayout sidebar;
    private ScrollView sidebarScroll;

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences("tvplayer", MODE_PRIVATE);
        root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        setContentView(root);
        if (prefs.getString("host", "").isEmpty()) {
            showSetup();
        } else {
            buildClients();
            showHome(false);
        }
    }

    private void buildClients() {
        String host = prefs.getString("host", "");
        String user = prefs.getString("user", "admin");
        String passFilm = prefs.getString("passFilm", "");
        String passLive = prefs.getString("passLive", "");
        if (passLive.isEmpty()) passLive = passFilm;
        film = new EmbyClient(host, 8098, user, passFilm);
        live = new EmbyClient(host, 8099, user, passLive);
    }

    private int dp(int v) { return (int) (v * getResources().getDisplayMetrics().density + 0.5f); }

    private Button tvButton(String text) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextSize(20);
        b.setTextColor(TEXT);
        b.setAllCaps(false);
        b.setFocusable(true);
        b.setBackgroundColor(CARD);
        b.setPadding(dp(24), dp(10), dp(24), dp(10));
        b.setOnFocusChangeListener(new View.OnFocusChangeListener() {
            @Override public void onFocusChange(View v, boolean f) {
                v.setBackgroundColor(f ? 0xFF1565C0 : CARD);
                ((Button) v).setTextColor(f ? Color.WHITE : TEXT);
            }
        });
        return b;
    }

    private EditText tvEdit(String hint, String value, boolean password) {
        EditText e = new EditText(this);
        e.setHint(hint);
        e.setText(value);
        e.setTextSize(20);
        e.setTextColor(TEXT);
        e.setHintTextColor(MUTED);
        e.setSingleLine(true);
        e.setBackgroundColor(CARD);
        e.setPadding(dp(16), dp(12), dp(16), dp(12));
        if (password) e.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        return e;
    }

    // ---------- setup ----------
    private void showSetup() {
        root.removeAllViews();
        ScrollView scroll = new ScrollView(this);
        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setPadding(dp(64), dp(40), dp(64), dp(40));
        scroll.addView(col);

        TextView t = new TextView(this);
        t.setText("影视直播 · 首次设置");
        t.setTextSize(32);
        t.setTextColor(TEXT);
        t.setTypeface(Typeface.DEFAULT_BOLD);
        col.addView(t);

        TextView tip = new TextView(this);
        tip.setText("填服务器地址（只要主机/IP，不用端口，影视8098和直播8099自动连）和账号密码，保存后下次不用再填。");
        tip.setTextSize(17);
        tip.setTextColor(MUTED);
        tip.setPadding(0, dp(8), 0, dp(20));
        col.addView(tip);

        final EditText host = tvEdit("服务器地址（主机或IP）", prefs.getString("host", ""), false);
        final EditText user = tvEdit("账号", prefs.getString("user", "admin"), false);
        final EditText passFilm = tvEdit("影视密码", prefs.getString("passFilm", ""), true);
        final EditText passLive = tvEdit("直播密码（和影视一样可留空）", prefs.getString("passLive", ""), true);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(14);
        col.addView(host, lp);
        col.addView(user, lp);
        col.addView(passFilm, lp);
        col.addView(passLive, lp);

        final TextView err = new TextView(this);
        err.setTextColor(0xFFEF9A9A);
        err.setTextSize(17);
        col.addView(err);

        Button save = tvButton("保存并连接");
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(dp(280), ViewGroup.LayoutParams.WRAP_CONTENT);
        blp.topMargin = dp(10);
        col.addView(save, blp);
        save.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                String h = host.getText().toString().trim();
                h = h.replaceFirst("^https?://", "");
                int slash = h.indexOf('/');
                if (slash >= 0) h = h.substring(0, slash);
                int colon = h.lastIndexOf(':');
                if (colon > 0) h = h.substring(0, colon);
                if (h.isEmpty()) { err.setText("地址不能为空"); return; }
                prefs.edit()
                        .putString("host", h)
                        .putString("user", user.getText().toString().trim().isEmpty()
                                ? "admin" : user.getText().toString().trim())
                        .putString("passFilm", passFilm.getText().toString())
                        .putString("passLive", passLive.getText().toString())
                        .apply();
                buildClients();
                err.setText("连接中…");
                io.execute(new Runnable() {
                    @Override public void run() {
                        try {
                            film.login();
                            main.post(new Runnable() {
                                @Override public void run() { showHome(false); }
                            });
                        } catch (final Exception e) {
                            main.post(new Runnable() {
                                @Override public void run() {
                                    err.setText("连不上影视服务：" + e.getMessage() + "（检查地址和密码）");
                                }
                            });
                        }
                    }
                });
            }
        });
        root.addView(scroll);
        host.requestFocus();
    }

    // ---------- home / browsing ----------
    private void showHome(final boolean liveFirst) {
        root.removeAllViews();
        stack.clear();
        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);

        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setPadding(dp(28), dp(18), dp(28), dp(6));
        bar.setGravity(Gravity.CENTER_VERTICAL);
        btnFilm = tvButton("影视");
        btnLive = tvButton("直播");
        Button btnSearch = tvButton("搜索");
        Button btnFav = tvButton("收藏");
        Button btnHistory = tvButton("历史");
        Button btnSettings = tvButton("设置");
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        blp.rightMargin = dp(14);
        bar.addView(btnFilm, blp);
        bar.addView(btnLive, blp);
        bar.addView(btnSearch, blp);
        bar.addView(btnFav, blp);
        bar.addView(btnHistory, blp);
        bar.addView(btnSettings, blp);
        titleView = new TextView(this);
        titleView.setTextSize(20);
        titleView.setTextColor(MUTED);
        titleView.setPadding(dp(16), 0, 0, 0);
        bar.addView(titleView);
        col.addView(bar);

        status = new TextView(this);
        status.setTextSize(18);
        status.setTextColor(MUTED);
        status.setPadding(dp(32), dp(4), dp(32), dp(4));
        col.addView(status);

        grid = new GridView(this);
        grid.setNumColumns(6);
        grid.setHorizontalSpacing(dp(16));
        grid.setVerticalSpacing(dp(16));
        grid.setPadding(dp(28), dp(10), dp(28), dp(28));
        grid.setClipToPadding(false);
        grid.setSelector(android.R.color.transparent);
        adapter = new PosterAdapter();
        grid.setAdapter(adapter);
        grid.setOnItemClickListener(new AdapterView.OnItemClickListener() {
            @Override public void onItemClick(AdapterView<?> p, View v, int pos, long id) {
                onItemClicked(adapter.items.get(pos));
            }
        });
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.HORIZONTAL);
        sidebar = new LinearLayout(this);
        sidebar.setOrientation(LinearLayout.VERTICAL);
        sidebar.setPadding(dp(20), dp(10), dp(6), dp(20));
        sidebarScroll = new ScrollView(this);
        sidebarScroll.addView(sidebar);
        sidebarScroll.setVisibility(View.GONE);
        body.addView(sidebarScroll, new LinearLayout.LayoutParams(dp(230),
                ViewGroup.LayoutParams.MATCH_PARENT));
        body.addView(grid, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.MATCH_PARENT, 1f));
        col.addView(body, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        root.addView(col);

        btnFilm.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { loadViews(false); }
        });
        btnLive.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { loadViews(true); }
        });
        btnSearch.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { showSearch(); }
        });
        btnSettings.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { showSetup(); }
        });
        btnFav.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { showStored("收藏主播", "favLive"); }
        });
        btnHistory.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { showStored("观看历史", "histLive"); }
        });
        grid.setOnItemLongClickListener(new AdapterView.OnItemLongClickListener() {
            @Override public boolean onItemLongClick(AdapterView<?> p, View v, int pos, long id) {
                if (!liveMode) return false;
                toggleFav(adapter.items.get(pos));
                return true;
            }
        });
        loadViews(liveFirst);
        (liveFirst ? btnLive : btnFilm).requestFocus();
    }

    private void setStatus(String s) { if (status != null) status.setText(s); }

    private void showScreen(Screen s, boolean push) {
        if (push) stack.add(s);
        current = s.client;
        liveMode = s.live;
        titleView.setText(s.title);
        grid.setNumColumns(s.live ? 4 : 6);
        adapter.setItems(s.items, s.client, s.live);
        boolean liveRoot = s.live && stack.size() <= 1;
        if (sidebarScroll != null) {
            sidebarScroll.setVisibility(liveRoot ? View.VISIBLE : View.GONE);
            if (liveRoot) buildSidebar(s.items);
        }
        setStatus(s.items.isEmpty() ? "这里是空的"
                : (liveRoot ? "左侧选平台 · 长按房间收藏 · 共 " : "共 ") + s.items.size() + " 个，返回键回上一级");
        if (!s.items.isEmpty()) grid.setSelection(0);
    }

    private interface Loader { List<EmbyClient.Item> load() throws Exception; }

    private void loadAsync(final String title, final EmbyClient client, final boolean live,
                           final Loader loader) {
        setStatus("加载中…");
        io.execute(new Runnable() {
            @Override public void run() {
                try {
                    final List<EmbyClient.Item> items = loader.load();
                    main.post(new Runnable() {
                        @Override public void run() {
                            showScreen(new Screen(title, items, client, live), true);
                            if (!items.isEmpty()) grid.requestFocus();
                        }
                    });
                } catch (final Exception e) {
                    main.post(new Runnable() {
                        @Override public void run() {
                            setStatus("加载失败：" + e.getMessage());
                            Toast.makeText(MainActivity.this, "加载失败：" + e.getMessage(),
                                    Toast.LENGTH_LONG).show();
                        }
                    });
                }
            }
        });
    }

    private void loadViews(final boolean live) {
        stack.clear();
        final EmbyClient client = live ? this.live : film;
        loadAsync(live ? "直播" : "影视", client, live, new Loader() {
            @Override public List<EmbyClient.Item> load() throws Exception { return client.views(); }
        });
    }

    private void onItemClicked(final EmbyClient.Item item) {
        final EmbyClient client = current;
        final boolean live = liveMode;
        if ("Series".equals(item.type) && !live) {
            showDetail(item, client);
        } else if (item.isFolder || "CollectionFolder".equals(item.type)
                || "Folder".equals(item.type) || "Playlist".equals(item.type)) {
            loadAsync(item.name, client, live, new Loader() {
                @Override public List<EmbyClient.Item> load() throws Exception {
                    return client.children(item.id);
                }
            });
        } else {
            // playable: episode / movie / live room
            List<EmbyClient.Item> siblings = adapter.items;
            play(item, siblings, client, live);
        }
    }

    // ---------- live: sidebar / favorites / history ----------
    private void buildSidebar(List<EmbyClient.Item> platforms) {
        sidebar.removeAllViews();
        TextView h = new TextView(this);
        h.setText("直播平台");
        h.setTextSize(19);
        h.setTextColor(MUTED);
        h.setPadding(dp(10), 0, 0, dp(10));
        sidebar.addView(h);
        for (final EmbyClient.Item pf : platforms) {
            if (!pf.isFolder) continue;
            Button b = tvButton(pf.name);
            b.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            lp.bottomMargin = dp(8);
            sidebar.addView(b, lp);
            b.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) {
                    loadAsync(pf.name, live, true, new Loader() {
                        @Override public List<EmbyClient.Item> load() throws Exception {
                            return live.children(pf.id);
                        }
                    });
                }
            });
        }
    }

    private List<EmbyClient.Item> storedItems(String key) {
        List<EmbyClient.Item> out = new ArrayList<>();
        try {
            JSONArray arr = new JSONArray(prefs.getString(key, "[]"));
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.getJSONObject(i);
                EmbyClient.Item it = new EmbyClient.Item();
                it.id = o.optString("id");
                it.name = o.optString("name");
                it.overview = o.optString("overview");
                it.type = "Movie";
                if (!it.id.isEmpty()) out.add(it);
            }
        } catch (Exception ignored) { }
        return out;
    }

    private void saveStored(String key, List<EmbyClient.Item> items) {
        try {
            JSONArray arr = new JSONArray();
            for (EmbyClient.Item it : items) {
                JSONObject o = new JSONObject();
                o.put("id", it.id);
                o.put("name", it.name);
                o.put("overview", it.overview == null ? "" : it.overview);
                arr.put(o);
            }
            prefs.edit().putString(key, arr.toString()).apply();
        } catch (Exception ignored) { }
    }

    private void toggleFav(EmbyClient.Item item) {
        if (item.isFolder) return;
        List<EmbyClient.Item> favs = storedItems("favLive");
        for (int i = 0; i < favs.size(); i++) {
            if (favs.get(i).id.equals(item.id)) {
                favs.remove(i);
                saveStored("favLive", favs);
                Toast.makeText(this, "已取消收藏", Toast.LENGTH_SHORT).show();
                return;
            }
        }
        favs.add(0, item);
        saveStored("favLive", favs);
        Toast.makeText(this, "已收藏，长按可取消", Toast.LENGTH_SHORT).show();
    }

    private void showStored(String title, String key) {
        stack.clear();
        List<EmbyClient.Item> items = storedItems(key);
        showScreen(new Screen(title, items, live, true), true);
        if (items.isEmpty()) setStatus(title + "是空的（直播房间长按收藏）");
        else grid.requestFocus();
    }

    private void recordHistory(EmbyClient.Item item) {
        List<EmbyClient.Item> hist = storedItems("histLive");
        for (int i = hist.size() - 1; i >= 0; i--) {
            if (hist.get(i).id.equals(item.id)) hist.remove(i);
        }
        hist.add(0, item);
        while (hist.size() > 50) hist.remove(hist.size() - 1);
        saveStored("histLive", hist);
    }

    // ---------- detail (lines + episodes) ----------
    private void showDetail(final EmbyClient.Item series, final EmbyClient client) {
        setStatus("加载详情…");
        io.execute(new Runnable() {
            @Override public void run() {
                try {
                    final EmbyClient.Item detail = client.detail(series.id);
                    final List<EmbyClient.Item> seasons = client.seasons(series.id);
                    main.post(new Runnable() {
                        @Override public void run() { renderDetail(detail, seasons, client); }
                    });
                } catch (final Exception e) {
                    main.post(new Runnable() {
                        @Override public void run() { setStatus("详情加载失败：" + e.getMessage()); }
                    });
                }
            }
        });
    }

    private void renderDetail(final EmbyClient.Item detail,
                              final List<EmbyClient.Item> seasons,
                              final EmbyClient client) {
        root.removeAllViews();
        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setPadding(dp(40), dp(28), dp(40), dp(28));

        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.HORIZONTAL);
        ImageView poster = new ImageView(this);
        poster.setScaleType(ImageView.ScaleType.CENTER_CROP);
        head.addView(poster, new LinearLayout.LayoutParams(dp(180), dp(270)));
        ImageLoader.get().load(client.coverUrl(detail.id), poster);

        LinearLayout texts = new LinearLayout(this);
        texts.setOrientation(LinearLayout.VERTICAL);
        texts.setPadding(dp(28), 0, 0, 0);
        TextView name = new TextView(this);
        name.setText(detail.name);
        name.setTextSize(32);
        name.setTextColor(TEXT);
        name.setTypeface(Typeface.DEFAULT_BOLD);
        texts.addView(name);
        TextView overview = new TextView(this);
        overview.setText(detail.overview == null ? "" : detail.overview);
        overview.setTextSize(17);
        overview.setTextColor(MUTED);
        overview.setMaxLines(6);
        overview.setPadding(0, dp(10), 0, 0);
        texts.addView(overview);
        head.addView(texts, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        col.addView(head);

        // line (season) buttons
        LinearLayout lineBar = new LinearLayout(this);
        lineBar.setOrientation(LinearLayout.HORIZONTAL);
        lineBar.setPadding(0, dp(20), 0, dp(6));
        final GridView epGrid = new GridView(this);
        epGrid.setNumColumns(6);
        epGrid.setHorizontalSpacing(dp(14));
        epGrid.setVerticalSpacing(dp(14));
        epGrid.setSelector(android.R.color.transparent);
        final PosterAdapter epAdapter = new PosterAdapter();
        epGrid.setAdapter(epAdapter);
        epGrid.setOnItemClickListener(new AdapterView.OnItemClickListener() {
            @Override public void onItemClick(AdapterView<?> p, View v, int pos, long id) {
                play(epAdapter.items.get(pos), epAdapter.items, client, false);
            }
        });

        if (seasons.isEmpty()) {
            TextView none = new TextView(this);
            none.setText("这个片源没有可播放资源，换一个站试试");
            none.setTextSize(19);
            none.setTextColor(MUTED);
            lineBar.addView(none);
        }
        for (int i = 0; i < seasons.size(); i++) {
            final EmbyClient.Item season = seasons.get(i);
            Button b = tvButton(season.name.isEmpty() ? "线路" + (i + 1) : season.name);
            LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            blp.rightMargin = dp(12);
            lineBar.addView(b, blp);
            b.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) {
                    loadEpisodes(detail, season, client, epAdapter, epGrid);
                }
            });
        }
        col.addView(lineBar);
        col.addView(epGrid, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        root.addView(col);
        detailBack = new Runnable() {
            @Override public void run() { restoreBrowse(); }
        };
        if (!seasons.isEmpty()) {
            loadEpisodes(detail, seasons.get(0), client, epAdapter, epGrid);
            lineBar.getChildAt(0).requestFocus();
        }
    }

    private Runnable detailBack;

    private void loadEpisodes(final EmbyClient.Item detail, final EmbyClient.Item season,
                              final EmbyClient client, final PosterAdapter epAdapter,
                              final GridView epGrid) {
        io.execute(new Runnable() {
            @Override public void run() {
                try {
                    final List<EmbyClient.Item> eps = client.episodes(detail.id, season.id);
                    main.post(new Runnable() {
                        @Override public void run() {
                            epAdapter.setItems(eps, client, false);
                            if (eps.isEmpty()) {
                                Toast.makeText(MainActivity.this, "这条线路没有集数",
                                        Toast.LENGTH_SHORT).show();
                            }
                        }
                    });
                } catch (final Exception e) {
                    main.post(new Runnable() {
                        @Override public void run() {
                            Toast.makeText(MainActivity.this, "集数加载失败：" + e.getMessage(),
                                    Toast.LENGTH_LONG).show();
                        }
                    });
                }
            }
        });
    }

    private void restoreBrowse() {
        detailBack = null;
        boolean wasLive = liveMode;
        List<Screen> saved = new ArrayList<>(stack);
        showHome(wasLive);
        // rebuild stack screens without reload: showHome cleared it, restore last
        stack.clear();
        stack.addAll(saved);
        if (!stack.isEmpty()) showScreen(stack.get(stack.size() - 1), false);
    }

    // ---------- search ----------
    private void showSearch() {
        root.removeAllViews();
        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setPadding(dp(40), dp(28), dp(40), dp(28));
        TextView t = new TextView(this);
        t.setText("搜索");
        t.setTextSize(30);
        t.setTextColor(TEXT);
        t.setTypeface(Typeface.DEFAULT_BOLD);
        col.addView(t);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setPadding(0, dp(18), 0, dp(14));
        final EditText input = tvEdit("片名", "", false);
        row.addView(input, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button go = tvButton("搜索");
        LinearLayout.LayoutParams glp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        glp.leftMargin = dp(14);
        row.addView(go, glp);
        final Button modeBtn = tvButton("影视");
        LinearLayout.LayoutParams mlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        mlp.leftMargin = dp(14);
        row.addView(modeBtn, mlp);
        col.addView(row);
        final boolean[] searchLive = {false};
        modeBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                searchLive[0] = !searchLive[0];
                modeBtn.setText(searchLive[0] ? "直播" : "影视");
                input.setHint(searchLive[0] ? "主播或房间名" : "片名");
            }
        });

        final TextView hint = new TextView(this);
        hint.setText("影视多站一起搜；直播搜主播/房间，可能要等十几秒");
        hint.setTextSize(16);
        hint.setTextColor(MUTED);
        col.addView(hint);

        final GridView resultGrid = new GridView(this);
        resultGrid.setNumColumns(4);
        resultGrid.setHorizontalSpacing(dp(16));
        resultGrid.setVerticalSpacing(dp(16));
        resultGrid.setSelector(android.R.color.transparent);
        final PosterAdapter resultAdapter = new PosterAdapter();
        resultGrid.setAdapter(resultAdapter);
        resultGrid.setOnItemClickListener(new AdapterView.OnItemClickListener() {
            @Override public void onItemClick(AdapterView<?> p, View v, int pos, long id) {
                EmbyClient.Item item = resultAdapter.items.get(pos);
                if (resultAdapter.live) {
                    current = live; liveMode = true;
                    play(item, resultAdapter.items, live, true);
                } else {
                    current = film; liveMode = false;
                    if ("Series".equals(item.type)) showDetail(item, film);
                    else play(item, resultAdapter.items, film, false);
                }
            }
        });
        col.addView(resultGrid, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        root.addView(col);
        detailBack = new Runnable() {
            @Override public void run() { restoreBrowse(); }
        };
        go.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                final String term = input.getText().toString().trim();
                if (term.isEmpty()) return;
                hint.setText("搜索中…");
                io.execute(new Runnable() {
                    @Override public void run() {
                        try {
                            final List<EmbyClient.Item> items = searchLive[0] ? live.search(term) : film.search(term);
                            main.post(new Runnable() {
                                @Override public void run() {
                                    resultAdapter.setItems(items, searchLive[0] ? live : film, searchLive[0]);
                                    hint.setText(items.isEmpty() ? "没搜到" : "共 " + items.size() + " 个结果");
                                    if (!items.isEmpty()) resultGrid.requestFocus();
                                }
                            });
                        } catch (final Exception e) {
                            main.post(new Runnable() {
                                @Override public void run() { hint.setText("搜索失败：" + e.getMessage()); }
                            });
                        }
                    }
                });
            }
        });
        input.requestFocus();
    }

    // ---------- play ----------
    private void play(EmbyClient.Item item, List<EmbyClient.Item> siblings,
                      EmbyClient client, boolean live) {
        if (live) recordHistory(item);
        Intent i = new Intent(this, PlayerActivity.class);
        i.putExtra("host", prefs.getString("host", ""));
        i.putExtra("port", live ? 8099 : 8098);
        i.putExtra("user", prefs.getString("user", "admin"));
        i.putExtra("pass", live
                ? (prefs.getString("passLive", "").isEmpty()
                    ? prefs.getString("passFilm", "") : prefs.getString("passLive", ""))
                : prefs.getString("passFilm", ""));
        i.putExtra("live", live);
        ArrayList<String> ids = new ArrayList<>();
        ArrayList<String> names = new ArrayList<>();
        ArrayList<String> overs = new ArrayList<>();
        int index = 0;
        for (int k = 0; k < siblings.size(); k++) {
            EmbyClient.Item s = siblings.get(k);
            if (s.isFolder) continue;
            if (s.id.equals(item.id)) index = ids.size();
            ids.add(s.id);
            names.add(s.name);
            overs.add(s.overview == null ? "" : s.overview);
        }
        if (ids.isEmpty()) { ids.add(item.id); names.add(item.name); index = 0; }
        i.putStringArrayListExtra("ids", ids);
        i.putStringArrayListExtra("names", names);
        i.putStringArrayListExtra("overs", overs);
        i.putExtra("index", index);
        startActivity(i);
    }

    @Override public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            if (detailBack != null) {
                Runnable r = detailBack;
                detailBack = null;
                r.run();
                return true;
            }
            if (stack.size() > 1) {
                stack.remove(stack.size() - 1);
                showScreen(stack.get(stack.size() - 1), false);
                grid.requestFocus();
                return true;
            }
        }
        return super.onKeyDown(keyCode, event);
    }

    // ---------- poster grid ----------
    private class PosterAdapter extends BaseAdapter {
        List<EmbyClient.Item> items = new ArrayList<>();
        EmbyClient client;
        boolean live;

        void setItems(List<EmbyClient.Item> items, EmbyClient client, boolean live) {
            this.items = items;
            this.client = client;
            this.live = live;
            notifyDataSetChanged();
        }

        @Override public int getCount() { return items.size(); }
        @Override public Object getItem(int p) { return items.get(p); }
        @Override public long getItemId(int p) { return p; }

        @Override public View getView(int pos, View convert, ViewGroup parent) {
            LinearLayout cell;
            ImageView img;
            TextView label;
            if (convert instanceof LinearLayout) {
                cell = (LinearLayout) convert;
                img = (ImageView) cell.getChildAt(0);
                label = (TextView) cell.getChildAt(1);
            } else {
                cell = new LinearLayout(MainActivity.this);
                cell.setOrientation(LinearLayout.VERTICAL);
                cell.setPadding(dp(6), dp(6), dp(6), dp(6));
                cell.setBackgroundColor(CARD);
                cell.setFocusable(true);
                img = new ImageView(MainActivity.this);
                img.setScaleType(ImageView.ScaleType.CENTER_CROP);
                label = new TextView(MainActivity.this);
                label.setTextSize(16);
                label.setTextColor(TEXT);
                label.setMaxLines(2);
                label.setPadding(0, dp(6), 0, 0);
                cell.addView(img);
                cell.addView(label);
                cell.setOnFocusChangeListener(new View.OnFocusChangeListener() {
                    @Override public void onFocusChange(View v, boolean f) {
                        v.setBackgroundColor(f ? 0xFF1565C0 : CARD);
                        v.setScaleX(f ? 1.05f : 1f);
                        v.setScaleY(f ? 1.05f : 1f);
                    }
                });
            }
            EmbyClient.Item item = items.get(pos);
            int imgH = live ? dp(150) : dp(230);
            img.setLayoutParams(new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, imgH));
            if (live && !item.isFolder) {
                String name = item.name == null ? "" : item.name;
                String streamer = "", title = name;
                int sep = name.indexOf(" · ");
                if (sep > 0) { streamer = name.substring(0, sep); title = name.substring(sep + 3); }
                String pop = "";
                if (item.overview != null && item.overview.startsWith("人气 ")) {
                    int end = item.overview.indexOf(" · ");
                    pop = end > 0 ? item.overview.substring(0, end) : item.overview;
                }
                label.setText(title + (streamer.isEmpty() ? "" : "\n" + streamer)
                        + (pop.isEmpty() ? "" : "  ·  " + pop));
            } else {
                label.setText(item.name);
            }
            if (client != null) ImageLoader.get().load(client.coverUrl(item.id), img);
            return cell;
        }
    }
}
