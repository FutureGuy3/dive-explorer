// Google ドライブ同期の自動テスト。node tests/sync.test.cjs(Playwright が要る)
// Google の応答だけを偽物にして、同じドライブを2台(2つのブラウザの環境)で使う。
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', png: 'image/png' };
const server = http.createServer((req, res) => {
  const file = path.join(ROOT, new URL(req.url, 'http://x').pathname.replace(/^\/dive-explorer\//, '') || 'index.html');
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file).slice(1)] || 'text/plain' }).end(fs.readFileSync(file));
});

function newDrive() { return { files: new Map(), n: 0, uploads: new Map(), account: 'swimmer@example.com', consents: 0 }; }
const live = (drive, kind) => [...drive.files.values()].filter((f) => !f.trashed && f.appProperties.kind === kind);

async function device(browser, drive) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, acceptDownloads: true });
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*', 'access-control-expose-headers': '*' };
  await context.route(/^https:/, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const m = req.method();
    const json = (body, status = 200, headers = {}) => route.fulfill({ status, headers: { ...cors, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    if (m === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...cors, 'access-control-allow-headers': 'authorization,content-type' } });
    if (url.hostname === 'accounts.google.com') {
      const q = url.searchParams;
      drive.consents += 1; drive.last = q;
      const p = drive.deny ? { error: 'access_denied', state: q.get('state') } : { access_token: 'tok', expires_in: '3599', scope: drive.noScope ? '' : q.get('scope'), state: q.get('state') };
      return route.fulfill({ contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(`${q.get('redirect_uri')}#${new URLSearchParams(p)}`)})</script>` });
    }
    if (req.headers().authorization !== 'Bearer tok' || drive.expired) return json({ error: {} }, 401);
    if (drive.failAfter !== undefined && drive.failAfter-- <= 0) return route.abort('failed');
    const p = url.pathname;
    if (p.endsWith('/about')) return json({ user: { emailAddress: drive.account, permissionId: drive.account } });
    if (p === '/drive/v3/files' && m === 'GET') return json({ files: [...drive.files.values()].filter((f) => !f.trashed).map(({ id, appProperties }) => ({ id, appProperties })) });
    if (p === '/drive/v3/files') { const id = `f${++drive.n}`; drive.files.set(id, { id, ...req.postDataJSON() }); return json({ id }); }
    if (p.startsWith('/upload/')) {
      if (m !== 'PUT') { const u = `u${++drive.n}`; drive.uploads.set(u, { id: p.split('/files/')[1], meta: req.postDataJSON() }); return json({}, 200, { location: `https://www.googleapis.com/upload/drive/v3/files?upload_id=${u}` }); }
      const { id = `f${++drive.n}`, meta } = drive.uploads.get(url.searchParams.get('upload_id'));
      drive.files.set(id, { ...(drive.files.get(id) || {}), ...meta, id, data: req.postData() });
      return json({ id });
    }
    const f = drive.files.get(p.split('/').pop());
    if (m === 'PATCH') { Object.assign(f, req.postDataJSON()); return json({ id: f.id }); }
    return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: f.data });
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => { throw e; });
  page.on('dialog', (d) => { (page.dialogs ||= []).push(d.message()); (page.answers?.length ? page.answers.shift() : true) ? d.accept() : d.dismiss(); });
  await page.goto(server.url); await page.locator('#syncBtn').waitFor();
  return page;
}

const html = (n, size = 100) => ({ name: `DA_${n}.html`, mimeType: 'text/html', buffer: Buffer.from(`<script type="application/json" id="da-export-data">${JSON.stringify({
  appVersion: 'v140c', exportedAt: `2026-01-0${n}T00:00:00.000Z`, videoFileName: `v${n}.mp4`, resultCopyLines: [`2026/1/${n}　選手${n}@メモ　60kg`, '離台時の水平速度: 4.10 m/s'],
  state: { swimmerMemo: `選手${n}@メモ` }, trajectoryImageDataUrl: `data:image/png;base64,${'A'.repeat(size)}` })}</script>`) });
const load = async (page, ...files) => { const before = (await all(page)).length; await page.setInputFiles('#importBox', files); await page.waitForFunction((n) => sessions.length === n, before + files.length); };
const all = (page) => page.evaluate(async () => (await dbGetAll()).sort((a, b) => a.order - b.order));
const settle = (page) => page.waitForTimeout(60);
async function sync(page) {
  await page.locator('#syncBtn').click();
  const connect = page.getByRole('button', { name: 'Google に接続して同期' });
  const close = page.locator('#syncDialog button', { hasText: '閉じる' });
  await connect.or(page.locator('#syncDialog')).first().waitFor();
  if (await connect.count()) await connect.click();
  await close.waitFor({ timeout: 30000 });
  const text = await page.locator('#syncDialog p').innerText();
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/de-sync.png` });
  await close.click();
  return text;
}

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.url = `http://localhost:${server.address().port}/dive-explorer/`;
  const browser = await chromium.launch();
  const tests = [];
  const test = (name, fn) => tests.push(async () => { const drive = newDrive(); const a = await device(browser, drive); const b = await device(browser, drive); await fn(a, b, drive); await a.context().close(); await b.context().close(); console.log('ok  ', name); });
  try {
    test('接続しなくても使える。2台目に中身がそのまま届く(10MB の画像も)', async (a, b, drive) => {
      await load(a, html(1, 10e6), html(2)); assert.equal(drive.consents, 0);
      await a.evaluate(() => { updateMemo(sessions[0].id, 'めも'); updateYoutubeUrl(sessions[1].id, 'https://youtu.be/abcdefghijk'); });
      assert.match(await sync(a), /2件を送りました/);
      assert.equal(drive.last.get('redirect_uri'), server.url); assert.equal(drive.last.get('scope'), 'https://www.googleapis.com/auth/drive.file');
      assert.equal(a.url(), server.url); assert.equal(live(drive, 'folder').length, 1);
      assert.match(await sync(b), /2件を受け取りました/);
      assert.deepEqual(await all(b), await all(a)); assert.equal((await all(b))[0].memo, 'めも');
      const n = drive.n; assert.equal(await sync(a), '同期が終わりました。'); assert.equal(drive.consents, 2); assert(drive.n - n <= 1, '変わらなければ中身は送らない');
    });
    test('別々の編集は両方残る。同じ項目は後の編集が勝つ', async (a, b) => {
      await load(a, html(1), html(2)); await sync(a); await sync(b);
      const [x, y] = (await all(a)).map((s) => s.id);
      await a.evaluate((id) => updateMemo(id, 'Aのメモ'), x); await b.evaluate((id) => renamePrimarySwimmer(id, '新しい名前'), x);
      await b.evaluate((id) => updateMemo(id, '先'), y); await b.waitForTimeout(500); await a.evaluate((id) => updateMemo(id, '後'), y); await a.waitForTimeout(500);
      await a.evaluate(() => saveTabOrder(['選手2', '選手1']));
      await sync(a); await sync(b); await sync(a);
      const [p, q] = [await all(a), await all(b)]; assert.deepEqual(p, q);
      const s = p.find((r) => r.id === x); assert.equal(s.memo, 'Aのメモ'); assert.equal(s.primarySwimmer, '新しい名前'); assert.equal(p.find((r) => r.id === y).memo, '後');
      assert.deepEqual(await b.evaluate(() => loadTabOrder()), ['選手2', '選手1']);
    });
    test('削除はもう1台にも届き、復活しない。ドライブではゴミ箱へ。後から編集したものは残る', async (a, b, drive) => {
      await load(a, html(1), html(2), html(3)); await sync(a); await sync(b);
      const ids = (await all(a)).map((s) => s.id);
      await a.evaluate(([x, y]) => { deleteOrUnreference(x); return dbDelete(y); }, ids); await settle(a);
      await b.evaluate((id) => updateMemo(id, 'まだ使う'), ids[1]); await b.waitForTimeout(500);
      await sync(a); assert.equal(live(drive, 'record').length, 1); assert.equal([...drive.files.values()].filter((f) => f.trashed).length, 2);
      assert.match(await sync(b), /1件を送りました。1件を、ほかの端末での削除/);
      assert.deepEqual((await all(b)).map((s) => s.id).sort(), ids.slice(1).sort());
      await sync(a); assert.deepEqual((await all(a)).map((s) => s.id).sort(), ids.slice(1).sort());
    });
    test('全データを削除:この端末だけなら次の同期で戻る。ドライブからも選べる。接続前の削除はドライブに及ばない', async (a, b, drive) => {
      await load(b, html(1)); await b.evaluate(() => deleteAllSessions()); assert.equal(b.dialogs.length, 1);
      await load(a, html(1), html(2)); await sync(a); assert.match(await sync(b), /2件を受け取りました/);
      b.answers = [true, false]; await b.evaluate(() => deleteAllSessions()); assert.equal((await all(b)).length, 0);
      await sync(b); assert.equal((await all(b)).length, 2);
      b.answers = [true, true]; await b.evaluate(() => deleteAllSessions()); await sync(b); await sync(a);
      assert.equal((await all(a)).length, 0); assert.equal(live(drive, 'record').length, 0);
    });
    test('端末のデータがブラウザに消されても、ドライブの分は消えずに戻る', async (a, b, drive) => {
      await load(a, html(1), html(2)); await sync(a);
      await a.evaluate(async () => { const db = await openDB(); await new Promise((r) => { const tx = db.transaction(STORE, 'readwrite'); tx.objectStore(STORE).clear(); tx.oncomplete = r; }); await reloadSessions(); });
      assert.match(await sync(a), /2件を受け取りました/); assert.equal(live(drive, 'record').length, 2);
    });
    test('2台で同じ html を読み込んでいても1件になり、両方のメモが残る。並び順の番号は重ならない', async (a, b, drive) => {
      await load(a, html(1), html(2)); await load(b, html(2), html(3));
      await a.evaluate(() => updateMemo(sessions.find((s) => s.sourceFileName === 'DA_2.html').id, 'Aで書いた'));
      await b.evaluate(() => updateMemo(sessions.find((s) => s.sourceFileName === 'DA_2.html').id, 'Bで書いた'));
      await b.waitForTimeout(500); await sync(a); await sync(b); await sync(a);
      const strip = (l) => l.map(({ importedAt, ...r }) => r); // 読み込んだ日時だけは、それぞれの端末のまま
      const [p, q] = [strip(await all(a)), strip(await all(b))]; assert.deepEqual(p, q); assert.equal(p.length, 3); assert.equal(live(drive, 'record').length, 3);
      assert.equal(p.find((s) => s.sourceFileName === 'DA_2.html').memo, 'Aで書いた\nBで書いた');
      assert.equal(new Set(p.map((s) => s.order)).size, 3);
    });
    test('途中で通信が切れても壊れず、次は続きから', async (a, b, drive) => {
      await load(a, html(1), html(2), html(3)); drive.failAfter = 6;
      assert.match(await sync(a), /通信が途切れました/); const sent = live(drive, 'record').length; assert(sent >= 1 && sent < 3); assert.equal((await all(a)).length, 3);
      delete drive.failAfter; assert.match(await sync(a), new RegExp(`${3 - sent}件を送りました`)); assert.equal(live(drive, 'record').length, 3);
      drive.failAfter = 6; await sync(b); delete drive.failAfter; await sync(b); assert.deepEqual(await all(b), await all(a));
    });
    test('許可の時間切れ・取りやめ・許可なし・別のアカウントでは、何も変えずに知らせる', async (a, b, drive) => {
      await load(a, html(1)); drive.deny = true; assert.match(await sync(a), /取りやめ/); drive.deny = false;
      drive.noScope = true; assert.match(await sync(a), /チェック/); drive.noScope = false; assert.equal(drive.files.size, 0);
      drive.expired = true; assert.match(await sync(a), /時間が切れました/); drive.expired = false;
      await sync(a); assert.equal(live(drive, 'record').length, 1);
      const n = drive.files.size; drive.account = 'other@example.com'; assert.match(await sync(a), /違う Google アカウント/); assert.equal(drive.files.size, n);
      await a.locator('#backupToggleBtn').click(); assert.match(await a.locator('#syncStatus').innerText(), /最後の同期.*swimmer@example\.com/);
      if (process.env.SHOT) await a.screenshot({ path: `${process.env.SHOT}/de-app.png` });
      await a.getByRole('button', { name: '接続を外す' }).click(); await a.locator('#syncStatus').waitFor({ state: 'hidden' }); assert.equal((await all(a)).length, 1);
    });
    test('バックアップの書き出しと読み込みは今までどおり', async (a, b) => {
      await load(a, html(1), html(2)); await a.locator('#backupToggleBtn').click();
      const [d] = await Promise.all([a.waitForEvent('download'), a.locator('#backupExportBtn').click()]);
      const o = JSON.parse(fs.readFileSync(await d.path(), 'utf8')); assert.deepEqual(o.sessions.sort((x, y) => x.order - y.order), await all(a));
      await sync(a); await b.setInputFiles('#backupImportBox', await d.path()); await b.waitForFunction(() => sessions.length === 2);
      await sync(b); assert.equal((await all(b)).length, 2);
    });
    test('表の作り直しが遅くても失敗しても、終わったことが分かり、閉じられる', async (a) => {
      await load(a, html(1)); await sync(a); await a.evaluate(() => { window.render = () => new Promise((_, no) => setTimeout(() => no(new Error('x')), 700)); });
      await a.locator('#syncBtn').click(); await a.locator('#syncDialog p', { hasText: '画面を更新しています' }).waitFor(); assert.equal(await a.locator('#syncDialog button').count(), 0);
      await a.locator('#syncDialog button', { hasText: '閉じる' }).waitFor(); assert.match(await a.locator('#syncDialog p').innerText(), /同期が終わりました[\s\S]*開き直して/);
    });
    // 互いに関係しないので、3つずつ並べて走らせる
    await Promise.all([0, 1, 2].map(async () => { while (tests.length) await tests.shift()(); }));
  } finally { await browser.close(); server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
