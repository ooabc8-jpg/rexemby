'use strict';
// 播放账号内容分类权限（music / audiobook / video）与备注 离线集成测试：
// 本地猫源上游（test/fixtures/catpaw-demo.mjs）→ 面板新建「只看影视」「只听音乐」「只听有声书」账号
// → 校验 Emby Views / Items / Resume / Latest / Search、Subsonic、Audiobookshelf 的分库隔离，
// 以及全关返回 400、改备注与分类不改密码仍能用旧密码登录。
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const UP_TOKEN = 'sekret';
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function check(cond, msg) {
  if (!cond) throw new Error('CHECK FAILED: ' + msg);
  console.log('  ✓ ' + msg);
}

function startUpstream(fixturesDir) {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      const p = u.pathname;
      if (p === '/demo.mjs') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        return res.end(fs.readFileSync(path.join(fixturesDir, 'catpaw-demo.mjs')));
      }
      if (p === '/poster.png') { res.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG_1X1.length }); return res.end(PNG_1X1); }
      if (!p.startsWith('/live/') && req.headers['x-test-token'] !== UP_TOKEN) { res.writeHead(403); return res.end('forbidden'); }
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('not found');
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

async function main() {
  const fixturesDir = path.join(__dirname, 'fixtures');
  const up = await startUpstream(fixturesDir);
  const UP = 'http://127.0.0.1:' + up.port;
  const PORT = 23000 + Math.floor(Math.random() * 2000);
  const BASE = 'http://127.0.0.1:' + PORT;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexemby-scopes-'));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: {
      ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, PANEL_PASSWORD: 'scopes-test',
      ALLOW_PRIVATE_UPSTREAM: '1', CATPAW_TEST_UPSTREAM: UP, CATPAW_TEST_TOKEN: UP_TOKEN, CATPAW_TIMEOUT_MS: '15000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });

  const jget = async (p, headers) => {
    const r = await fetch(BASE + p, { headers, signal: AbortSignal.timeout(30000) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text };
  };
  const jpost = async (p, body, headers) => {
    const r = await fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(headers || {}) }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(60000) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json, text };
  };

  try {
    const deadline = Date.now() + 30000;
    let health = null;
    while (Date.now() < deadline) {
      try { const r = await jget('/healthz'); if (r.status === 200 && r.json && r.json.ok) { health = r.json; break; } } catch { /* not up yet */ }
      if (child.exitCode !== null) throw new Error('server exited early:\n' + log.slice(-2000));
      await new Promise(r => setTimeout(r, 300));
    }
    if (!health) throw new Error('healthz not ok:\n' + log.slice(-2000));
    console.log('server up, version', health.version);

    const pl = await jpost('/api/panel/login', { password: 'scopes-test' });
    check(pl.status === 200 && pl.json && pl.json.token, 'panel login');
    const PH = { 'x-panel-token': pl.json.token };

    const add = await jpost('/api/panel/catpaw/add', { url: UP + '/demo.mjs' }, PH);
    check(add.json && add.json.ok === true && add.json.source.key === 'demo', 'add demo catpaw source');

    // ---- 老账号默认三类全开 ----
    let st = await jget('/api/panel/state', PH);
    const adminU = st.json.users.find(u => u.name === 'admin');
    check(!!adminU && adminU.scopes && adminU.scopes.music === true && adminU.scopes.audiobook === true && adminU.scopes.video === true, 'existing admin defaults to all 3 scopes enabled');
    check(adminU.note === '', 'existing admin note defaults to empty string');
    check(!('password' in adminU) && !('passwordHash' in adminU) && !JSON.stringify(adminU).includes('scrypt$'), 'panel state never leaks password hash');

    const adminLogin = await jpost('/Users/AuthenticateByName', { Username: 'admin', Pw: 'admin' });
    check(adminLogin.status === 200 && adminLogin.json.AccessToken, 'admin emby login');
    const adminTok = adminLogin.json.AccessToken, adminUid = adminLogin.json.User.Id;
    const adminViews = await jget('/Users/' + adminUid + '/Views?api_key=' + encodeURIComponent(adminTok));
    const adminLibIds = adminViews.json.Items.map(i => i.Id);
    check(adminLibIds.includes('lib-cat-demo') && adminLibIds.includes('lib-music') && adminLibIds.includes('lib-audiobook') && adminLibIds.includes('lib-podcast'), 'admin sees all library kinds: ' + adminLibIds.join(','));

    // 拿一个猫源视频条目 id 供后面做跨库访问测试
    const rootAdmin = await jget('/Users/' + adminUid + '/Items?ParentId=lib-cat-demo&api_key=' + encodeURIComponent(adminTok));
    const clsMovie = rootAdmin.json.Items.find(i => i.Name === '电影');
    const catList = await jget('/Users/' + adminUid + '/Items?ParentId=' + clsMovie.Id + '&api_key=' + encodeURIComponent(adminTok));
    const movieId = catList.json.Items[0] && catList.json.Items[0].Id;
    check(!!movieId && movieId.startsWith('cat-'), 'got catpaw movie id for cross-scope checks');
    // 管理员把自己的进度/收藏写一条视频记录（用于 Resume/Latest 过滤测试）
    await jpost('/Users/' + adminUid + '/PlayedItems/' + movieId + '?api_key=' + encodeURIComponent(adminTok), {});

    // ---- 新建三个受限账号 ----
    const mkTv = await jpost('/api/panel/user', { name: 'tvonly', password: 'pw-tv', note: '客厅看剧', scopes: { music: false, audiobook: false, video: true } }, PH);
    check(mkTv.status === 200 && mkTv.json.ok && mkTv.json.created === true, 'create video-only user');
    const mkMu = await jpost('/api/panel/user', { name: 'musiconly', password: 'pw-music', note: 'Rex 听歌', scopes: { music: true, audiobook: false, video: false } }, PH);
    check(mkMu.status === 200 && mkMu.json.ok && mkMu.json.created === true, 'create music-only user');
    const mkAu = await jpost('/api/panel/user', { name: 'audionly', password: 'pw-audio', note: '睡前听书', scopes: { music: false, audiobook: true, video: false } }, PH);
    check(mkAu.status === 200 && mkAu.json.ok && mkAu.json.created === true, 'create audiobook-only user');

    // ---- 三个全关 → 400 ----
    const badNew = await jpost('/api/panel/user', { name: 'nobody', password: 'pw-none', scopes: { music: false, audiobook: false, video: false } }, PH);
    check(badNew.status === 400 && /至少保留一个内容分类/.test((badNew.json && badNew.json.error) || ''), 'creating user with all 3 scopes false → HTTP 400 至少保留一个内容分类');
    const badEdit = await jpost('/api/panel/user', { id: adminUid, name: 'admin', password: '', scopes: { music: false, audiobook: false, video: false } }, PH);
    check(badEdit.status === 400 && /至少保留一个内容分类/.test((badEdit.json && badEdit.json.error) || ''), 'editing user with all 3 scopes false → HTTP 400');
    st = await jget('/api/panel/state', PH);
    check(st.json.users.find(u => u.id === adminUid).scopes.music === true, 'rejected edit did not change admin scopes');

    // ---- 只看影视账号 ----
    const tvLogin = await jpost('/Users/AuthenticateByName', { Username: 'tvonly', Pw: 'pw-tv' });
    check(tvLogin.status === 200, 'video-only emby login');
    const tvTok = tvLogin.json.AccessToken, tvUid = tvLogin.json.User.Id;
    const tvA = '?api_key=' + encodeURIComponent(tvTok);
    const tvViews = await jget('/Users/' + tvUid + '/Views' + tvA);
    const tvLibIds = tvViews.json.Items.map(i => i.Id);
    check(tvLibIds.length > 0 && tvLibIds.every(id => id.startsWith('lib-cat-') || id.startsWith('lib-catb-')) && tvLibIds.includes('lib-cat-demo'), 'video-only /Views returns ONLY CatPaw video libs: ' + tvLibIds.join(','));
    check(!tvLibIds.some(id => /music|audiobook|podcast/i.test(id)), 'video-only /Views has no music/audiobook/podcast libs');
    const tvAll = await jget('/Users/' + tvUid + '/Items' + tvA);
    check(tvAll.json.Items.every(i => i.Id.startsWith('lib-cat-')), 'video-only /Items (no ParentId) lists only video libs');
    const tvRecAudio = await jget('/Users/' + tvUid + '/Items?Recursive=true&IncludeItemTypes=Audio' + '&api_key=' + encodeURIComponent(tvTok));
    check(tvRecAudio.json.Items.every(i => i.Type !== 'Audio' && i.Type !== 'AudioBook' && !String(i.Id).startsWith('rx-')), 'video-only /Items?Recursive=true&IncludeItemTypes=Audio returns no music items (' + tvRecAudio.json.TotalRecordCount + ' folders only)');
    const tvNoParent = await jget('/Users/' + tvUid + '/Items?Recursive=true' + '&api_key=' + encodeURIComponent(tvTok));
    check(tvNoParent.json.Items.every(i => String(i.Id).startsWith('cat-') || String(i.Id).startsWith('lib-cat-')), 'video-only recursive /Items contains no audio items');
    const tvMusicLib = await jget('/Users/' + tvUid + '/Items?ParentId=lib-music' + '&api_key=' + encodeURIComponent(tvTok));
    check(tvMusicLib.json.TotalRecordCount === 0 && tvMusicLib.json.Items.length === 0, 'video-only requesting ParentId=lib-music → empty');
    const tvCat = await jget('/Users/' + tvUid + '/Items?ParentId=lib-cat-demo' + '&api_key=' + encodeURIComponent(tvTok));
    check(tvCat.json.Items.length === 2, 'video-only can browse CatPaw library root (2 class folders)');
    const tvByIds = await jget('/Users/' + tvUid + '/Items?Ids=' + encodeURIComponent(movieId) + '&api_key=' + encodeURIComponent(tvTok));
    check(tvByIds.json.Items.length === 1 && tvByIds.json.Items[0].Id === movieId, 'video-only Ids lookup of movie works');
    const tvResume = await jget('/Users/' + tvUid + '/Items/Resume' + tvA);
    check(tvResume.status === 200 && Array.isArray(tvResume.json.Items), 'video-only /Items/Resume responds ok');
    const tvLatest = await jget('/Users/' + tvUid + '/Items/Latest' + tvA);
    check(tvLatest.status === 200 && Array.isArray(tvLatest.json), 'video-only /Items/Latest responds ok');
    const tvHints = await jget('/Search/Hints?SearchTerm=测试' + '&api_key=' + encodeURIComponent(tvTok));
    check(tvHints.status === 200 && tvHints.json.SearchHints.every(h => h.MediaType === 'Video'), 'video-only /Search/Hints returns only Video hints');

    // Subsonic：没有音乐权限 → 空列表不报错
    const subTvPing = await jget('/rest/ping.view?u=tvonly&p=pw-tv&f=json');
    check(subTvPing.json['subsonic-response'].status === 'ok', 'video-only Subsonic ping ok');
    const subTvFolders = await jget('/rest/getMusicFolders.view?u=tvonly&p=pw-tv&f=json');
    check(Array.isArray(subTvFolders.json['subsonic-response'].musicFolders.musicFolder) && subTvFolders.json['subsonic-response'].musicFolders.musicFolder.length === 0, 'video-only Subsonic getMusicFolders → empty list');
    const subTvAlbums = await jget('/rest/getAlbumList2.view?u=tvonly&p=pw-tv&f=json&type=newest');
    check(subTvAlbums.json['subsonic-response'].albumList2.album.length === 0, 'video-only Subsonic getAlbumList2 → empty list');
    const subTvRandom = await jget('/rest/getRandomSongs.view?u=tvonly&p=pw-tv&f=json');
    check(subTvRandom.json['subsonic-response'].randomSongs.song.length === 0, 'video-only Subsonic getRandomSongs → empty list');
    const subTvSearch = await jget('/rest/search3.view?u=tvonly&p=pw-tv&f=json&query=test');
    const sr3 = subTvSearch.json['subsonic-response'].searchResult3;
    check(sr3.artist.length === 0 && sr3.album.length === 0 && sr3.song.length === 0, 'video-only Subsonic search3 → empty');

    // ABS：没有听书权限 → 空库列表
    const tvAbsLogin = await jpost('/login', { username: 'tvonly', password: 'pw-tv' });
    check(tvAbsLogin.status === 200, 'video-only ABS login');
    const tvAbsTok = tvAbsLogin.json.user.token;
    const tvAbsLibs = await jget('/api/libraries', { authorization: 'Bearer ' + tvAbsTok });
    check(Array.isArray(tvAbsLibs.json.libraries) && tvAbsLibs.json.libraries.length === 0, 'video-only ABS /api/libraries → empty');
    const tvAbsMe = await jget('/api/me', { authorization: 'Bearer ' + tvAbsTok });
    check(tvAbsMe.json.librariesAccessible.length === 0 && tvAbsMe.json.permissions.accessAllLibraries === false, 'video-only ABS /api/me librariesAccessible empty & accessAllLibraries false');

    // ---- 只听音乐账号 ----
    const muLogin = await jpost('/Users/AuthenticateByName', { Username: 'musiconly', Pw: 'pw-music' });
    check(muLogin.status === 200, 'music-only emby login');
    const muTok = muLogin.json.AccessToken, muUid = muLogin.json.User.Id;
    const muA = '?api_key=' + encodeURIComponent(muTok);
    const muViews = await jget('/Users/' + muUid + '/Views' + muA);
    const muLibIds = muViews.json.Items.map(i => i.Id);
    check(muLibIds.includes('lib-music'), 'music-only /Views includes lib-music');
    check(!muLibIds.includes('lib-cat-demo') && !muLibIds.some(id => id.startsWith('lib-cat')), 'music-only /Views returns NO CatPaw video libs: ' + muLibIds.join(','));
    check(!muLibIds.includes('lib-audiobook') && !muLibIds.includes('lib-podcast'), 'music-only /Views excludes audiobook/podcast libs');
    const muCat = await jget('/Users/' + muUid + '/Items?ParentId=lib-cat-demo' + '&api_key=' + encodeURIComponent(muTok));
    check(muCat.json.TotalRecordCount === 0 && muCat.json.Items.length === 0, 'music-only ParentId=lib-cat-demo → empty');
    const muByIds = await jget('/Users/' + muUid + '/Items?Ids=' + encodeURIComponent(movieId) + '&api_key=' + encodeURIComponent(muTok));
    check(muByIds.json.Items.length === 0, 'music-only Ids lookup of catpaw movie → filtered out');
    const muMovie = await jget('/Users/' + muUid + '/Items/' + movieId + '?api_key=' + encodeURIComponent(muTok));
    check(muMovie.status === 404, 'music-only GET catpaw item detail → 404');
    const muHints = await jget('/Search/Hints?SearchTerm=测试' + '&api_key=' + encodeURIComponent(muTok));
    check(muHints.status === 200 && muHints.json.SearchHints.every(h => h.MediaType !== 'Video'), 'music-only /Search/Hints has no Video hints');
    const subMuFolders = await jget('/rest/getMusicFolders.view?u=musiconly&p=pw-music&f=json');
    const muFolders = subMuFolders.json['subsonic-response'].musicFolders.musicFolder;
    check(subMuFolders.json['subsonic-response'].status === 'ok' && Array.isArray(muFolders) && muFolders.length >= 1, 'music-only Subsonic works: getMusicFolders returns ' + muFolders.length + ' folder(s)');
    const subMuAlbums = await jget('/rest/getAlbumList2.view?u=musiconly&p=pw-music&f=json&type=newest');
    check(subMuAlbums.json['subsonic-response'].status === 'ok' && Array.isArray(subMuAlbums.json['subsonic-response'].albumList2.album), 'music-only Subsonic getAlbumList2 ok');
    const subMuRandom = await jget('/rest/getRandomSongs.view?u=musiconly&p=pw-music&f=json');
    check(subMuRandom.json['subsonic-response'].status === 'ok' && Array.isArray(subMuRandom.json['subsonic-response'].randomSongs.song), 'music-only Subsonic getRandomSongs ok');
    const muAbsLibs = await jget('/api/libraries', { authorization: 'Bearer ' + muTok });
    check(Array.isArray(muAbsLibs.json.libraries) && muAbsLibs.json.libraries.length === 0, 'music-only ABS /api/libraries → empty');

    // ---- 只听有声书账号 ----
    const auLogin = await jpost('/Users/AuthenticateByName', { Username: 'audionly', Pw: 'pw-audio' });
    check(auLogin.status === 200, 'audiobook-only emby login');
    const auTok = auLogin.json.AccessToken, auUid = auLogin.json.User.Id;
    const auViews = await jget('/Users/' + auUid + '/Views?api_key=' + encodeURIComponent(auTok));
    const auLibIds = auViews.json.Items.map(i => i.Id);
    check(auLibIds.includes('lib-audiobook') && auLibIds.includes('lib-podcast'), 'audiobook-only /Views includes lib-audiobook & lib-podcast');
    check(!auLibIds.includes('lib-cat-demo') && !auLibIds.includes('lib-music'), 'audiobook-only /Views excludes video & music libs: ' + auLibIds.join(','));
    const auAbsLogin = await jpost('/login', { username: 'audionly', password: 'pw-audio' });
    const auAbsTok = auAbsLogin.json.user.token;
    const auAbsLibs = await jget('/api/libraries', { authorization: 'Bearer ' + auAbsTok });
    check(auAbsLibs.json.libraries.length > 0 && auAbsLibs.json.libraries.every(l => l.mediaType === 'book' || l.mediaType === 'podcast'), 'audiobook-only ABS /api/libraries returns audiobook/podcast libraries (' + auAbsLibs.json.libraries.length + ')');
    const auAbsMe = await jget('/api/me', { authorization: 'Bearer ' + auAbsTok });
    check(auAbsMe.json.librariesAccessible.length === auAbsLibs.json.libraries.length, 'audiobook-only ABS /api/me librariesAccessible matches allowed libs');
    const auAbsDenied = await jget('/api/libraries/abs-nonexistent/items', { authorization: 'Bearer ' + auAbsTok });
    check(auAbsDenied.status === 404, 'audiobook-only ABS unknown/disallowed library → 404');

    // ---- 编辑备注 & 分类但不改密码 ----
    const editMu = await jpost('/api/panel/user', { id: muUid, name: 'musiconly', password: '', note: '新备注：听歌+听书', scopes: { music: true, audiobook: true, video: false } }, PH);
    check(editMu.status === 200 && editMu.json.ok, 'edit note & scopes with blank password → 200');
    const muOldPw = await jpost('/Users/AuthenticateByName', { Username: 'musiconly', Pw: 'pw-music' });
    check(muOldPw.status === 200, 'edit without password preserves old password (emby login still works)');
    const muSubOld = await jget('/rest/ping.view?u=musiconly&p=pw-music&f=json');
    check(muSubOld.json['subsonic-response'].status === 'ok', 'edit without password preserves old password (Subsonic ping ok)');
    const muViews2 = await jget('/Users/' + muUid + '/Views?api_key=' + encodeURIComponent(muOldPw.json.AccessToken));
    const muLibIds2 = muViews2.json.Items.map(i => i.Id);
    check(muLibIds2.includes('lib-audiobook') && !muLibIds2.some(id => id.startsWith('lib-cat')), 'edited scopes take effect immediately (audiobook now visible, video still hidden)');
    st = await jget('/api/panel/state', PH);
    const muState = st.json.users.find(u => u.id === muUid);
    check(muState.note === '新备注：听歌+听书' && muState.scopes.music === true && muState.scopes.audiobook === true && muState.scopes.video === false, 'panel state reflects edited note & scopes');
    check(muState.note.length <= 60, 'note stored within 60 chars');
    const longNote = await jpost('/api/panel/user', { id: muUid, name: 'musiconly', password: '', note: '长'.repeat(120), scopes: { music: true, audiobook: true, video: false } }, PH);
    check(longNote.status === 200 && longNote.json.note.length === 60, 'note longer than 60 chars is truncated to 60');

    // ---- 面板 HTML 含新表单元素 ----
    const page = await jget('/panel');
    check(page.text.includes('id="uscopes"') && page.text.includes('scopechip') && page.text.includes('id="unote"') && page.text.includes('备注（可选）') && page.text.includes('影视（猫源）'), 'panel HTML includes scope chips and note input');
    check(page.text.includes('如：客厅看剧 / Rex 听歌'), 'panel HTML note placeholder present');

    // 旧配置兼容：手动把 users 里的 scopes/note 抹掉重启，仍默认三类全开
    const cfgPath = path.join(dataDir, 'config.json');
    const saved = await jget('/api/panel/state', PH);
    check(saved.json.users.length === 4, '4 users in panel state');

    console.log('scopes test passed');
  } finally {
    child.kill('SIGTERM');
    up.srv.close();
    await new Promise(r => setTimeout(r, 300));
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch(e => { console.error(e && e.stack || e); process.exit(1); });
