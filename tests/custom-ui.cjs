// Run with playwright-core and its Chromium installed: node --test tests/custom-ui.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright-core');

const src = name => fs.readFileSync(__dirname + '/../src/' + name, 'utf8');
const html = src('custom.html')
  .replace('/*SHELL_CSS*/', () => src('shell.css'))
  .replace('/*HLS_JS*/', () => src('shell.js'));
const artists = [2, 3].map(id => ({ kind: 'user', id, urn: 'soundcloud:users:' + id, username: 'Artist ' + id, permalink: 'artist' + id }));
const tracks = [11, 12, 13].map((id, i) => ({
  kind: 'track', id, user: artists[i < 2 ? 0 : 1], title: 'Track ' + id, duration: 90000,
  permalink_url: 'https://soundcloud.com/artist2/song' + id, likes_count: 24, reposts_count: 2,
  media: { transcodings: [{ url: '/stream-test', format: { protocol: 'progressive' } }] },
}));

const cors = { 'access-control-allow-origin': 'https://soundcloud.com', 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'authorization, content-type' };
// webpack modules shaped like SoundCloud's: css-loader's runtime, a stylesheet, the icon list
const bundle = `(window.webpackJsonp=window.webpackJsonp||[]).push([[1],{
  1:function(e){e.exports=function(){return[]}},
  2:function(e,t,n){(e.exports=n(1)(!1)).push([e.i,".playControls{height:48px}",""])},
  3:function(e,t,n){t.AddToNextUp=t.PlaybackNext=t.Play=function(){return{type:"svg",props:{viewBox:"0 0 8 8",children:{type:"path",props:{d:"M0 0"}}}}}}}]);`;

// A first launch whose styles can't be collected (every other request fails): sign-in must not need them.
test('first launch shows the sign-in page', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(3500);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/__app') return route.fulfill({ contentType: 'text/html', body: html });
    if (path === '/signin') return route.fulfill({ contentType: 'text/html', body: '<button>Continue</button>' });
    return route.abort();
  });
  await page.addInitScript(() => {
    if (window.top !== window) return;
    Object.defineProperty(navigator, 'platform', { value: 'Win32' });
    window.ipc = { postMessage: msg => { if (msg === 'sc:refresh-keys') setTimeout(() => __scKeys({ clientId: 'fixture', css: [] })); } };
  });
  await page.goto('https://soundcloud.com/__app');
  await page.waitForSelector('.pocEmbed', { state: 'attached' });
  assert.equal(await page.textContent('#tabPath'), 'signin');
  const box = await page.evaluate(() => { const { x, y, width, height } = document.querySelector('.pocEmbed').getBoundingClientRect(); return { x, y, width, height }; });
  assert.deepEqual(box, { x: 0, y: 32, width: 1200, height: 768 }, 'everything under the title bar');
  await page.frameLocator('.pocEmbed').getByText('Continue').click();
  for (const id of ['#app > header', '#playControls']) assert.ok(await page.isHidden(id), id);
  await page.waitForSelector('.pocEmbed.pocReady', { timeout: 1000 }); // on load, not by the 3 s animation
  assert.deepEqual(errors, []);
});

// The form is another site's page in a frame, white until its styles are in.
test('the sign-in form is unseen until it has loaded', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3500);
  let finish;
  const styles = new Promise(r => { finish = r; });
  await page.route('**/*', async route => {
    const { host, pathname } = new URL(route.request().url()), html_ = body => route.fulfill({ contentType: 'text/html', body });
    if (pathname === '/__app') return html_(html);
    // as soundcloud.com does it: the frame is added empty, then sent to the form
    if (pathname === '/signin') return html_('<body><script>const f = document.body.appendChild(document.createElement("iframe")); setTimeout(() => { f.src = "https://secure.soundcloud.com/web-auth"; }, 50);</script>');
    if (pathname === '/web-auth') return html_('<link rel="stylesheet" href="/form.css"><button>Continue</button>');
    if (host === 'secure.soundcloud.com') { await styles; return route.fulfill({ contentType: 'text/css', body: '' }); }
    return route.abort();
  });
  await page.addInitScript(() => {
    if (window.top !== window) return;
    window.ipc = { postMessage: msg => { if (msg === 'sc:refresh-keys') setTimeout(() => __scKeys({ clientId: 'fixture', css: [] })); } };
  });
  await page.goto('https://soundcloud.com/__app');
  const form = page.frameLocator('.pocEmbed').locator('iframe[src*="/web-auth"]'), opacity = () => form.evaluate(f => getComputedStyle(f).opacity);
  await form.waitFor({ state: 'attached' });
  await page.waitForTimeout(300);
  assert.equal(await opacity(), '0');
  finish();
  await form.contentFrame().getByText('Continue').waitFor();
  await page.waitForTimeout(100);
  assert.equal(await opacity(), '1');
});

// WebKitGTK has ManagedMediaSource, which hls.js attaches as <source type="video/mp4">: refused without an H.264 decoder.
test('Linux streams do not need a video decoder', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(3500);
  const hlsTrack = { ...tracks[0], media: { transcodings: [{ url: '/stream-test', format: { protocol: 'hls', mime_type: 'audio/mp4; codecs="mp4a.40.2"' } }] } };
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/__app') return route.fulfill({ contentType: 'text/html', body: html });
    if (url.origin !== 'https://api-v2.soundcloud.com') return route.abort();
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    return route.fulfill({ headers: cors, json: url.pathname === '/me' ? { id: 1, username: 'Listener' } : url.pathname === '/stream-test' ? { url: 'https://example.invalid/a.m3u8' } : { collection: [] } });
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { value: 'Linux x86_64' });
    window.ManagedMediaSource = class extends MediaSource {};
    document.cookie = 'oauth_token=fixture';
    localStorage.setItem('scpoc:clientId', '"fixture"');
    window.ipc = { postMessage() {} };
  });
  await page.goto('https://soundcloud.com/__app');
  await page.waitForFunction(() => window.__poc);
  await page.addScriptTag({ content: src('../vendor/hls.min.js') });
  await page.evaluate(t => { __poc.addNext([t]); __poc.play(0); }, hlsTrack);
  await page.waitForFunction(() => document.querySelector('#audio').src.startsWith('blob:') || document.querySelector('#audio source'));
  assert.equal(await page.locator('#audio source').count(), 0);
});

// The whole first run: gray, the form, signing in, the styled app. The player is never on screen without its styles.
test('signing in on a fresh install opens the styled app', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url()), html_ = body => route.fulfill({ contentType: 'text/html', body });
    if (url.pathname === '/__app') return html_(html);
    if (url.pathname === '/signin') return html_(`<button onclick="document.cookie = 'oauth_token=fixture; path=/'">Continue</button>`);
    if (url.pathname === '/discover') return html_('<script src="https://a-v2.sndcdn.com/assets/1-a.js"></script>');
    if (url.host === 'a-v2.sndcdn.com') { await new Promise(r => setTimeout(r, 400)); return route.fulfill({ contentType: 'text/javascript', headers: cors, body: bundle }); }
    if (url.origin !== 'https://api-v2.soundcloud.com') return route.abort();
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    return route.fulfill({ headers: cors, json: url.pathname === '/me' ? { id: 1, username: 'Listener' } : { collection: [] } });
  });
  await page.addInitScript(() => {
    if (window.top !== window) return;
    localStorage.setItem('scpoc:clientId', '"fixture"');
    localStorage.setItem('scpoc:assets', '{"css":[]}');
    window.ipc = { postMessage: msg => { if (msg === 'reload') location.reload(); } };
    const watch = () => {
      const h = document.getElementById('playControls')?.getBoundingClientRect().height || 0;
      if (h > 48) sessionStorage.setItem('unstyled', h);
      requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
  });
  await page.goto('https://soundcloud.com/__app');
  await page.frameLocator('.pocSignIn').getByText('Continue').click();
  await page.waitForSelector('#playControls', { state: 'visible' });
  assert.ok(await page.isVisible('#app > header'));
  assert.equal(await page.locator('.pocSignIn').count(), 0);
  assert.equal(await page.textContent('#tabPath'), 'discover');
  assert.equal(await page.evaluate(() => sessionStorage.getItem('unstyled')), null);
  assert.deepEqual(errors, []);
});

// Signed in, before SoundCloud's CSS and icons are here: plain gray, never our unstyled player and its giant icons.
test('first launch stays gray until the styles are collected', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(3500);
  let release;
  const held = new Promise(r => { release = r; });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/__app') return route.fulfill({ contentType: 'text/html', body: html });
    if (url.pathname === '/discover') return route.fulfill({ contentType: 'text/html', body: '<script src="https://a-v2.sndcdn.com/assets/1-a.js"></script>' });
    if (url.host === 'a-v2.sndcdn.com') { await held; return route.fulfill({ contentType: 'text/javascript', headers: cors, body: bundle }); }
    if (url.pathname === '/me') return route.fulfill({ json: { id: 1, username: 'Listener' }, headers: cors });
    return route.abort();
  });
  await page.addInitScript(() => {
    if (window.top !== window) return;
    document.cookie = 'oauth_token=fixture';
    localStorage.setItem('scpoc:clientId', '"fixture"');
    localStorage.setItem('scpoc:assets', '{"css":[]}');
    window.sent = [];
    window.ipc = { postMessage: msg => sent.push(msg) };
  });
  await page.goto('https://soundcloud.com/__app');
  await page.waitForTimeout(300);
  for (const id of ['#app > header', '#playControls', '.tab-title']) assert.ok(await page.isHidden(id), id);
  assert.equal((await page.textContent('#content')).trim(), '');
  release();
  await page.waitForSelector('#playControls', { state: 'visible' });
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.playControls')).height), '48px');
  const saved = JSON.parse((await page.evaluate(() => sent.find(s => s.startsWith('styles:')))).slice(7));
  assert.equal(saved.icons.play, '<svg viewBox="0 0 8 8" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M0 0"></path></svg>');
});

// Repaints during playback, even the clock's once a second, keep about 100 MB in the GPU process.
test('a playing track repaints nothing', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 850 } });
  page.setDefaultTimeout(3500);
  const track = { ...tracks[0], waveform_url: 'https://wave.sndcdn.com/a.png', created_at: '2026-01-01T00:00:00Z' };
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/__app') return route.fulfill({ contentType: 'text/html', body: html });
    if (url.pathname === '/a.json') return route.fulfill({ headers: cors, json: { height: 140, samples: Array.from({ length: 1800 }, (_, i) => 20 + i % 120) } });
    if (url.origin !== 'https://api-v2.soundcloud.com') return route.abort();
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const json = { '/me': { id: 1, username: 'Listener' }, '/resolve': track, '/tracks/11': track }[url.pathname] || { collection: [] };
    return route.fulfill({ headers: cors, json });
  });
  await page.addInitScript(rev => {
    document.cookie = 'oauth_token=fixture';
    localStorage.setItem('scpoc:clientId', '"fixture"');
    localStorage.setItem('scpoc:assets', '{"css":[]}');
    window.__scStylesVersion = rev;
    window.__scIcons = { play: '<svg></svg>' };
    window.ipc = { postMessage() {} };
    Object.defineProperty(HTMLMediaElement.prototype, 'src', { set() {} });
    HTMLMediaElement.prototype.play = async function () { this.dispatchEvent(new Event('play')); };
  }, html.match(/const HARVEST_REV = '([^']+)'/)[1]);
  await page.goto('https://soundcloud.com/__app');
  await page.waitForFunction(() => window.__poc);
  await page.evaluate(() => __poc.go('artist2/song11'));
  await page.click('.pocTrackHero__play');
  await page.evaluate(() => {
    const from = performance.now(), audio = document.getElementById('audio');
    Object.defineProperties(audio, { duration: { value: 90 }, paused: { value: false }, currentTime: { get: () => 8 + (performance.now() - from) / 1000 } });
    audio.dispatchEvent(new Event('playing'));
  });
  await page.waitForSelector('.pocTrackHero__wave .pocPlayed', { state: 'attached' });
  const shown = () => page.evaluate(() => {
    const wave = document.querySelector('canvas[data-track-hero]').getBoundingClientRect(), clip = document.querySelector('.pocPlayed').getBoundingClientRect();
    // what each clock's window shows of its strips
    const clock = id => [...document.getElementById(id).childNodes].map(n => n.nodeType === 3 ? n.data : Math.round((n.getBoundingClientRect().y - n.firstChild.getBoundingClientRect().y) / n.getBoundingClientRect().height)).join('');
    return { at: __poc.audio.currentTime, played: (clip.right - wave.left) / wave.width, clocks: [clock('passed'), clock('trackWaveAt')] };
  });
  await page.waitForTimeout(700);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.pocScroll')).opacity === '0'); // it shows as a page opens
  await page.waitForTimeout(200);
  await browser.startTracing(page, { categories: ['devtools.timeline'] });
  await page.waitForTimeout(2500);
  const { traceEvents } = JSON.parse((await browser.stopTracing()).toString());
  const s = await shown(), text = '0:' + String(Math.floor(s.at)).padStart(2, '0');
  assert.ok(s.at > 10, 'the clock went from 9 to two new digits');
  assert.deepEqual(s.clocks, [text, text]);
  assert.ok(Math.abs(s.played - s.at / 90) < 0.005, `played ${s.played} at ${s.at / 90}`);
  assert.deepEqual(traceEvents.filter(e => e.name === 'Paint').map(e => e.args.data?.nodeName), []);
});

test('custom window links, New Tracks and first messages', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 850 } });
  page.setDefaultTimeout(3500);
  const errors = [], writes = [];
  page.on('pageerror', err => errors.push(err.message));
  let existing = false, failSend = true, failLookup = true;
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (path === '/__app') return route.fulfill({ contentType: 'text/html', body: html });
    if (url.origin !== 'https://api-v2.soundcloud.com') return route.abort();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: {
      'access-control-allow-origin': 'https://soundcloud.com', 'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, PUT',
    } });
    let json = { collection: [] }, status = 200;
    if (req.method() !== 'GET') {
      writes.push([req.method(), path, req.postData()]);
      if (failSend) status = 503;
    }
    else if (path === '/me') json = { id: 1, username: 'Listener' };
    else if (path === '/me/artist-shortcuts') json.collection = artists.map(user => ({ user }));
    else if (path.startsWith('/me/artist-shortcuts/stories/')) json = {
      stories: (path.endsWith(':2') ? [11, 12] : [13]).map(id => ({
        target_urn: 'soundcloud:tracks:' + id,
        snippeted_track: id === 13 ? null : tracks.find(x => x.id === id),
      })),
    };
    else if (path === '/tracks') json = tracks.filter(x => url.searchParams.get('ids').split(',').includes(String(x.id))).reverse();
    else if (path === '/stream-test') json = { url: 'https://example.invalid/silent' };
    else if (path === '/resolve') json = artists[0];
    else if (path === '/users/1/conversations/2/messages') {
      if (failLookup) status = 502;
      else if (existing) json.collection = [{ user: artists[0], content: 'Hello' }];
    }
    else if (path === '/users/1/conversations/2') {
      if (!existing) status = 502;
      json = { id: '1:2', users: artists.slice(0, 1) };
    }
    else if (path === '/search') json.collection = tracks;
    await route.fulfill({ status, json, headers: { 'access-control-allow-origin': 'https://soundcloud.com', 'access-control-allow-credentials': 'true' } });
  });
  await page.addInitScript(rev => {
    Object.defineProperty(navigator, 'platform', { value: 'Win32' });
    document.cookie = 'oauth_token=fixture';
    localStorage.setItem('scpoc:clientId', '"fixture"');
    localStorage.setItem('scpoc:assets', '{"css":[]}');
    window.__scStylesVersion = rev;
    window.__scIcons = { play: '<svg></svg>' };
    window.__tabId = 4;
    window.sent = [];
    window.ipc = { postMessage: msg => sent.push(msg) };
    Object.defineProperty(HTMLMediaElement.prototype, 'src', { set() {} });
    HTMLMediaElement.prototype.play = async function () { this.dispatchEvent(new Event('play')); };
  }, html.match(/const HARVEST_REV = '([^']+)'/)[1]);
  await page.goto('https://soundcloud.com/__app');
  await page.waitForSelector('.artistShortcutTile__button');
  const feed = page.locator('a[data-href=feed]').first();
  await feed.click({ button: 'right' });
  await page.getByText('Open Link in New Tab', { exact: true }).click();
  await feed.dispatchEvent('click', { ctrlKey: true });
  await feed.click({ button: 'middle' });
  assert.equal(await page.evaluate(() => sent.filter(s => s === 'tab:open:https://soundcloud.com/feed').length), 3);
  assert.equal(await page.textContent('#tabPath'), 'discover');
  await page.evaluate(() => __tabs({ tabs: [{ id: 2, info: { title: 'Other' } }, { id: 4, info: {} }] }));
  await page.keyboard.press('Control+t');
  await page.keyboard.press('Control+Tab');
  assert.deepEqual(await page.evaluate(() => sent.slice(-2)), ['tab:new', 'tab:cycle:1']);
  await page.click('.tab-switch');
  await page.click('.tab.active .tab-close');
  assert.deepEqual(await page.evaluate(() => sent.slice(-2)), ['tab:switch:2', 'tab:close:4']);
  await feed.click({ button: 'right' });
  await page.getByText('Open Link', { exact: true }).click();
  await page.waitForSelector('#feed', { state: 'attached' });
  assert.equal(await page.textContent('#tabPath'), 'feed');
  assert.equal(page.url(), 'https://soundcloud.com/__app');
  assert.ok(await page.isVisible('#closeBtn'));

  await page.click('.artistShortcutTile__button');
  const story = id => page.waitForFunction(id => document.querySelector('#storyTitle a')?.textContent === 'Track ' + id
    && !document.querySelector('#storyPlay').disabled, id);
  await story(11);
  await page.evaluate(() => document.querySelector('#storyAudio').dispatchEvent(new Event('ended')));
  await story(12);
  assert.equal(await page.evaluate(() => __poc.queue.length), 0);
  await page.keyboard.press('ArrowRight');
  await story(13);
  assert.equal(await page.evaluate(() => __poc.current.id), 13);
  await page.click('#storyPrev');
  await story(12);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#pocStories').count(), 0);
  await page.evaluate(() => __poc.go('artist2'));
  await page.click('#profMessage');
  await page.waitForSelector('.pocToast');
  assert.equal(await page.locator('.pocNewMessage').count(), 0);
  failLookup = false;
  await page.click('#profMessage');
  await page.waitForSelector('#msgRecipient');
  assert.equal(await page.textContent('#tabPath'), 'artist2');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'msgText');
  assert.ok(await page.isDisabled('#msgSend'));
  await page.fill('#msgText', 'Test');
  await page.click('#msgAdd');
  await page.fill('#msgPicker input', 'Track');
  await page.locator('.msgChoice').first().click();
  assert.deepEqual(writes, []);
  const contents = 'Test\n' + tracks[0].permalink_url;
  await page.click('#msgSend');
  await page.waitForSelector('#msgError:not(:empty)');
  assert.equal(await page.inputValue('#msgText'), contents);
  failSend = false;
  await page.click('#msgSend');
  await page.waitForSelector('.pocNewMessage', { state: 'detached' });
  const send = ['POST', '/users/1/conversations/2', JSON.stringify({ contents })];
  assert.deepEqual(writes, [send, send]);
  existing = true;
  await page.click('#profMessage');
  await page.waitForSelector('#conv[data-other="2"]');
  assert.equal(await page.textContent('#tabPath'), 'messages/2');
  assert.deepEqual(errors, []);
});
