package com.ooabc8.tvplayer;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/** Minimal Emby client for the film (8098) / live (8099) services. */
public class EmbyClient {
    public final String base; // http://host:port
    private final String user;
    private final String pass;
    private String token;

    public EmbyClient(String host, int port, String user, String pass) {
        this.base = "http://" + host + ":" + port;
        this.user = user;
        this.pass = pass;
    }

    public static class Item {
        public String id, name, type, overview, parentId;
        public boolean isFolder;
        public double aspect = 0.66;
    }

    private String request(String method, String path, JSONObject body, boolean auth) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(base + path).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(60000);
        c.setRequestMethod(method);
        c.setRequestProperty("Accept", "application/json");
        c.setRequestProperty("X-Emby-Authorization",
                "MediaBrowser Client=\"TvPlayer\", Device=\"AndroidTV\", DeviceId=\"tvplayer\", Version=\"1.0\"");
        if (auth && token != null) c.setRequestProperty("X-Emby-Token", token);
        if (body != null) {
            byte[] b = body.toString().getBytes(StandardCharsets.UTF_8);
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            c.setFixedLengthStreamingMode(b.length);
            OutputStream os = c.getOutputStream();
            os.write(b);
            os.close();
        }
        int code = c.getResponseCode();
        InputStream in = code >= 200 && code < 300 ? c.getInputStream() : c.getErrorStream();
        StringBuilder sb = new StringBuilder();
        if (in != null) {
            BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8));
            String line;
            while ((line = r.readLine()) != null) sb.append(line);
            r.close();
        }
        if (code < 200 || code >= 300) throw new Exception("HTTP " + code + " " + path);
        return sb.toString();
    }

    public void login() throws Exception {
        JSONObject b = new JSONObject();
        b.put("Username", user);
        b.put("Pw", pass);
        b.put("Password", pass);
        JSONObject j = new JSONObject(request("POST", "/Users/AuthenticateByName", b, false));
        token = j.getString("AccessToken");
    }

    private List<Item> parseItems(String json) throws Exception {
        List<Item> out = new ArrayList<>();
        JSONArray arr = new JSONObject(json).optJSONArray("Items");
        if (arr == null) return out;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.getJSONObject(i);
            Item it = new Item();
            it.id = o.optString("Id");
            it.name = o.optString("Name");
            it.type = o.optString("Type");
            it.overview = o.optString("Overview");
            it.parentId = o.optString("ParentId");
            it.isFolder = o.optBoolean("IsFolder", false);
            it.aspect = o.optDouble("PrimaryImageAspectRatio", 0.66);
            if (!it.id.isEmpty()) out.add(it);
        }
        return out;
    }

    private List<Item> getItems(String path) throws Exception {
        if (token == null) login();
        try {
            return parseItems(request("GET", path, null, true));
        } catch (Exception e) {
            if (e.getMessage() != null && e.getMessage().startsWith("HTTP 401")) {
                login();
                return parseItems(request("GET", path, null, true));
            }
            throw e;
        }
    }

    public List<Item> views() throws Exception {
        return getItems("/Users/admin/Views");
    }

    public List<Item> children(String parentId) throws Exception {
        return getItems("/Users/admin/Items?ParentId=" + enc(parentId) + "&Recursive=false&Fields=Overview");
    }

    public List<Item> seasons(String seriesId) throws Exception {
        return getItems("/Shows/" + enc(seriesId) + "/Seasons");
    }

    public List<Item> episodes(String seriesId, String seasonId) throws Exception {
        String p = "/Shows/" + enc(seriesId) + "/Episodes";
        if (seasonId != null && !seasonId.isEmpty()) p += "?SeasonId=" + enc(seasonId);
        return getItems(p);
    }

    public List<Item> search(String term) throws Exception {
        return getItems("/Users/admin/Items?SearchTerm=" + enc(term) + "&Recursive=true&Fields=Overview");
    }

    public Item detail(String id) throws Exception {
        if (token == null) login();
        JSONObject o = new JSONObject(request("GET", "/Users/admin/Items/" + enc(id), null, true));
        Item it = new Item();
        it.id = o.optString("Id", id);
        it.name = o.optString("Name");
        it.type = o.optString("Type");
        it.overview = o.optString("Overview");
        it.isFolder = o.optBoolean("IsFolder", false);
        it.aspect = o.optDouble("PrimaryImageAspectRatio", 0.66);
        return it;
    }

    public static class Playback {
        public String url;
        public String container;
    }

    /**
     * PlaybackInfo (minimal single-source). Live must prefer DirectStreamUrl
     * (/videos/{id}/stream): the raw Path can be FLV, which ExoPlayer cannot
     * play; the server remuxes FLV to HLS on the /videos route.
     */
    public Playback playback(String itemId, boolean preferDirectStream) throws Exception {
        if (token == null) login();
        JSONObject j;
        try {
            j = new JSONObject(request("POST", "/Items/" + enc(itemId) + "/PlaybackInfo", new JSONObject(), true));
        } catch (Exception e) {
            if (e.getMessage() != null && e.getMessage().startsWith("HTTP 401")) {
                login();
                j = new JSONObject(request("POST", "/Items/" + enc(itemId) + "/PlaybackInfo", new JSONObject(), true));
            } else throw e;
        }
        JSONArray ms = j.optJSONArray("MediaSources");
        if (ms == null || ms.length() == 0) throw new Exception("无播放源");
        JSONObject s = ms.getJSONObject(0);
        String path = preferDirectStream ? s.optString("DirectStreamUrl") : s.optString("Path");
        if (path.isEmpty()) path = preferDirectStream ? s.optString("Path") : s.optString("DirectStreamUrl");
        if (path.isEmpty()) throw new Exception("无播放地址");
        Playback pb = new Playback();
        pb.container = s.optString("Container");
        pb.url = (path.startsWith("http://") || path.startsWith("https://"))
                ? path : base + (path.startsWith("/") ? path : "/" + path);
        return pb;
    }

    public String coverUrl(String itemId) {
        return base + "/Items/" + enc(itemId) + "/Images/Primary?maxWidth=420&quality=85";
    }

    static String enc(String s) {
        try {
            return URLEncoder.encode(s, "UTF-8").replace("+", "%20");
        } catch (Exception e) {
            return s;
        }
    }
}
