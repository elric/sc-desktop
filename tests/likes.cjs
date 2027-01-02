// Run with playwright-core and its Chromium installed: node --test tests/likes.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright-core');

const src = name => fs.readFileSync(__dirname + '/../src/' + name, 'utf8');
const html = src('custom.html')
  .replace('/*SC_STYLES*/', '.badgeList>ul{display:flex;flex-wrap:wrap;justify-content:space-between;margin:0;padding:0;list-style:none} .badgeList__item{width:180px;height:232.6px;overflow:hidden}')
  .replace('/*SHELL_CSS*/', () => src('shell.css'))
  .replace('/*HLS_JS*/', () => src('shell.js'));
const user = { kind: 'user', id: 2, username: 'Artist', permalink: 'artist', avatar_url: '' };
const media = { transcodings: [{ url: '/stream-test', format: { protocol: 'progressive' } }] };
const like = (id, minute) => ({
  kind: 'like', created_at: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString().replace('.000', ''),
  track: { kind: 'track', id, user, title: 'Track ' + id, duration: 90000, permalink_url: 'https://soundcloud.com/artist/' + id, track_authorization: 'expires', media },
});

test('liked tracks are all there at once, from the saved list', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 850 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  // newest first: ids 1450 … 1001
  let likes = Array.from({ length: 450 }, (_, i) => like(1450 - i, 450 - i));
  let asked = [], hold = null, gate = null, gone = new Set();
  await page.route('**/*', async route => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (path === '/__app') return route.fulfill({ contentType: 'text/html', body: html });
    if (url.origin !== 'https://api-v2.soundcloud.com') return route.abort();
    const headers = { 'access-control-allow-origin': 'https://soundcloud.com', 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'authorization, content-type' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (url.searchParams.has('stale')) return route.fulfill({ status: 400, headers, json: {} });
    let json = { collection: [] };
    if (path === '/me') json = { id: 1, username: 'Listener' };
    else if (path === '/me/track_likes/ids') json.collection = likes.map(x => x.track.id);
    else if (path === '/users/1/track_likes') {
      const at = Number(url.searchParams.get('offset') || 0), n = Math.min(200, Number(url.searchParams.get('limit')));
      asked.push(at);
      if (hold?.(at)) await gate;
      json = { collection: likes.slice(at, at + n), next_href: at + n < likes.length ? `https://api-v2.soundcloud.com${path}?offset=${at + n}&limit=${n}` : null };
    } else if (path === '/tracks') json = likes.map(x => x.track).filter(x => !gone.has(x.id) && url.searchParams.get('ids').split(',').includes(String(x.id)));
    else if (path === '/stream-test') json = { url: 'https://example.invalid/silent' };
    await route.fulfill({ json, headers });
  });
  const holdPages = test => { let open; gate = new Promise(r => { open = r; }); hold = test; return () => { hold = null; open(); }; };
  await page.addInitScript(rev => {
    document.cookie = 'oauth_token=fixture';
    localStorage.setItem('scpoc:clientId', '"fixture"');
    localStorage.setItem('scpoc:assets', '{"css":[]}');
    window.__scStylesVersion = rev;
    window.__scIcons = { play: '<svg></svg>' };
    window.__initialPath = 'you/likes';
    window.sent = [];
    window.ipc = { postMessage: msg => sent.push(msg) };
    Object.defineProperty(HTMLMediaElement.prototype, 'src', { set() {} });
    let playing = false;
    Object.defineProperty(HTMLMediaElement.prototype, 'paused', { get: () => !playing });
    HTMLMediaElement.prototype.play = async function () { playing = true; this.dispatchEvent(new Event('play')); };
    HTMLMediaElement.prototype.pause = function () { playing = false; };
  }, html.match(/const HARVEST_REV = '([^']+)'/)[1]);
  const count = n => page.waitForFunction(n => __poc.queue.length === n, n);
  const saved = () => page.evaluate(() => new Promise((res, rej) => {
    const open = indexedDB.open('scpoc', 1);
    open.onsuccess = () => {
      if (!open.result.objectStoreNames.contains('likes')) return rej(new Error('nothing saved'));
      const get = open.result.transaction('likes').objectStore('likes').get(1);
      get.onsuccess = () => { open.result.close(); res(get.result && { n: get.result.items.length, more: !!get.result.next, media: get.result.items.some(x => x.track.media || x.track.track_authorization) }); };
    };
  }));
  const until = async (read, want) => {
    let got;
    for (let k = 0; k < 50; k++) { got = await read(); try { assert.deepEqual(got, want); return; } catch { await new Promise(r => setTimeout(r, 50)); } }
    assert.deepEqual(got, want);
  };
  // Every drawn tile sits where its place in the whole list puts it, and the window is covered.
  const layout = () => page.evaluate(() => {
    const ul = document.querySelector('#grid'), box = ul.getBoundingClientRect(), lis = [...ul.children];
    const rects = lis.map(li => li.getBoundingClientRect()), cols = rects.findIndex(r => r.top > rects[0].top + 1), row = rects[cols].top - rects[0].top;
    return {
      drawn: lis.length, cols, height: Math.round(box.height / row), rows: Math.ceil(__poc.queue.length / cols),
      placed: lis.every((li, k) => Math.abs(rects[k].top - box.top - Math.floor(li.dataset.i / cols) * row) < 2 && li.querySelector('.playableTile__mainHeading').textContent === __poc.queue[li.dataset.i].title),
      covered: rects[0].top <= Math.max(0, box.top) && (rects.at(-1).bottom >= Math.min(innerHeight, box.bottom) - 1),
    };
  });
  const checkLayout = async () => {
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const l = await layout();
    assert.ok(l.placed && l.covered && l.height === l.rows && l.drawn < 200, JSON.stringify(l));
    return l;
  };

  // First visit: the newest page shows while the rest loads; leaving keeps what came.
  let release = holdPages(at => at === 400);
  await page.goto('https://soundcloud.com/__app');
  await count(400);
  await checkLayout();
  await page.evaluate(() => { __poc.go('feed'); });
  release();
  await until(saved, { n: 450, more: false, media: false });

  // Partly loaded: goes on from there.
  await page.evaluate(() => new Promise(res => {
    const open = indexedDB.open('scpoc', 1);
    open.onsuccess = () => {
      const store = open.result.transaction('likes', 'readwrite').objectStore('likes'), get = store.get(1);
      get.onsuccess = () => { store.put({ items: get.result.items.slice(0, 200), next: 'https://api-v2.soundcloud.com/users/1/track_likes?offset=200&limit=200' }, 1).onsuccess = () => { open.result.close(); res(); }; };
    };
  }));
  asked = [];
  await page.evaluate(() => __poc.go('you/likes'));
  await count(450);
  assert.deepEqual(asked, [0, 200, 400]);
  await until(saved, { n: 450, more: false, media: false });

  // Anywhere in the list, at any width, without scrolling through it.
  for (const width of [1360, 1000, 1500]) {
    await page.setViewportSize({ width, height: 850 });
    for (const f of [0.5, 1, 0]) { await page.evaluate(f => scrollTo(0, f * document.documentElement.scrollHeight), f); await checkLayout(); }
  }
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await page.getByText('Track 1001', { exact: true }).waitFor();

  // Next launch: all of it before SoundCloud answers, then only what changed.
  likes = [like(2000, 900), ...likes.filter(x => ![1449, 1010].includes(x.track.id))]; // one liked, a recent and an old one unliked
  asked = [];
  release = holdPages(() => true);
  await page.reload();
  await count(450);
  await checkLayout();
  assert.equal(await page.evaluate(() => __poc.queue.some(x => x.media)), false);
  // Played from the saved list, as the list changes under it.
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await page.locator('li:has-text("Track 1001") .sc-button-play').click();
  await page.waitForFunction(() => __poc.current?.media);
  release();
  await count(449);
  assert.deepEqual(asked, [0]);
  assert.deepEqual(await page.evaluate(() => [__poc.queue[0].id, __poc.queue[1].id, __poc.queue[2].id, __poc.current.id, __poc.queue.some(x => x.id === 1010)]), [2000, 1450, 1448, 1001, false]);
  await checkLayout();
  assert.equal(await page.locator('.playableTile.m-playing').count(), 1);
  await until(saved, { n: 449, more: false, media: false });

  // A refresh reads every page again, for changed titles, with the list on screen meanwhile.
  likes = likes.map(x => ({ ...x, track: { ...x.track, title: 'New ' + x.track.id } }));
  asked = [];
  await page.evaluate(() => { scrollTo(0, 0); __poc.render('you/likes', true); });
  await page.getByText('New 2000', { exact: true }).waitFor();
  assert.deepEqual(asked, [0, 200, 400]);
  await until(saved, { n: 449, more: false, media: false });

  // Saved tracks deleted since: said so, and passed over either way.
  const at = i => page.waitForFunction(i => __poc.current?.media && __poc.current === __poc.queue[i], i);
  gone = new Set(await page.evaluate(() => [__poc.queue[301].id, __poc.queue[302].id]));
  await page.evaluate(() => { __poc.play(300); });
  await at(300);
  await page.evaluate(() => document.getElementById('audio').dispatchEvent(new Event('ended')));
  await at(303);
  assert.match(await page.textContent('.pocToast'), /no longer available/);
  await page.evaluate(() => document.querySelector('#playControls .playControls__prev, #playControls .skipControl__previous').click());
  await at(300);

  // A first load whose next page is refused: a refresh gets the whole list.
  await page.evaluate(() => { __poc.go('feed'); });
  await page.evaluate(() => new Promise(res => {
    const open = indexedDB.open('scpoc', 1);
    open.onsuccess = () => {
      const store = open.result.transaction('likes', 'readwrite').objectStore('likes'), get = store.get(1);
      get.onsuccess = () => { store.put({ items: get.result.items.slice(0, 200), next: 'https://api-v2.soundcloud.com/users/1/track_likes?stale=1' }, 1).onsuccess = () => { open.result.close(); res(); }; };
    };
  }));
  await page.evaluate(() => __poc.go('you/likes'));
  await count(200);
  await page.evaluate(() => __poc.render('you/likes', true));
  await count(449);
  await until(saved, { n: 449, more: false, media: false });
  assert.deepEqual(errors, []);
});
