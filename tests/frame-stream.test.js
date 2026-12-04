const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once, EventEmitter } = require('node:events');
const { createServer } = require('node:http');
const { loadConfig, applyToProcessEnv } = require('../src/config');
const { MEDIA_TYPE, framePreset, framePacer, frameRecord, serveFrames, withSetupDeadline } = require('../src/browser/frame-stream');
const { BrowserEngine } = require('../src/browser/browser-engine');

test('frame packets and bitrate reject malformed presets, byte bursts, and queued writes', () => {
  const wire = frameRecord(Buffer.from([1, 2, 3]));
  assert.equal(wire.readUInt32BE(0), 3);
  assert.deepEqual([...wire.subarray(4)], [1, 2, 3]);
  assert.equal(framePreset('__proto__'), framePreset('adaptive'));
  assert.deepEqual([framePreset('adaptive').width, framePreset('adaptive').height], [960, 576]);
  assert.ok(framePreset('sharp').width > framePreset('responsive').width);
  assert.deepEqual([framePreset('sharp').width, framePreset('sharp').height], [1365, 820]);
  let clock = 0;
  const permit = framePacer(framePreset('responsive'), () => clock);
  assert.equal(permit(760_000), true);
  assert.equal(permit(1), false);
  clock = 40;
  assert.equal(permit(24_000, true), false);
  assert.equal(permit(100_000), false);
  clock = 1000;
  assert.equal(permit(100_000), true);
});

test('512 MB config defaults disable warm Chromium and honor explicit overrides', () => {
  const previous = process.env.MEMORY_LIMIT_MB;
  process.env.MEMORY_LIMIT_MB = '512';
  try {
    const cfg = loadConfig({ env: { VEYRA_PLAN: 'free' }, file: '/nonexistent/veyra-test-config.json' });
    assert.equal(cfg.envDefaults.BROWSER_KEEP_WARM, 'false');
    assert.equal(cfg.envDefaults.BROWSER_WARM_IDLE_MS, '60000');
    const overridden = applyToProcessEnv(cfg, { BROWSER_KEEP_WARM: 'true', BROWSER_WARM_IDLE_MS: '900000' });
    assert.equal(overridden.applied.BROWSER_KEEP_WARM, undefined);
    assert.equal(overridden.overriddenByEnv.BROWSER_KEEP_WARM, true);
    assert.equal(overridden.overriddenByEnv.BROWSER_WARM_IDLE_MS, true);
    const largerPlanOn512Mb = loadConfig({ env: { VEYRA_PLAN: 'standard' }, file: '/nonexistent/veyra-test-config.json' });
    assert.equal(largerPlanOn512Mb.detected.ramMb, 512);
    assert.equal(largerPlanOn512Mb.envDefaults.BROWSER_KEEP_WARM, 'false');
    assert.equal(largerPlanOn512Mb.envDefaults.BROWSER_WARM_IDLE_MS, '60000');
  } finally {
    if (previous === undefined) delete process.env.MEMORY_LIMIT_MB;
    else process.env.MEMORY_LIMIT_MB = previous;
  }
});

test('browser session summaries expose navigation readiness for safe cookie handoff', () => {
  const browser = new BrowserEngine({}, async () => {});
  const summary = browser.summary({ id: 'handoff', page: null, canonicalUrl: 'https://chatgpt.com/', title: 'ChatGPT', status: 'NORMAL', navigationActive: true });
  assert.equal(summary.status, 'NORMAL');
  assert.equal(summary.navigationActive, true);
  const ready = browser.summary({ id: 'handoff', page: null, canonicalUrl: 'https://chatgpt.com/', title: 'ChatGPT', status: 'NORMAL', navigationActive: false });
  assert.equal(ready.navigationActive, false);
});

test('bootstrap sessions skip the navigation screenshot and report a handoff-ready contract', async () => {
  const browser = new BrowserEngine({ browserNavigationTimeoutMs: 1000, browserPageTimeoutMs: 100 }, async () => {});
  browser.assertPublicUrl = async () => {};
  browser.detectVerification = async () => null;
  let captures = 0;
  browser.capture = async () => { captures += 1; };
  const makeSession = () => {
    const page = { url: () => 'https://chatgpt.com/', goto: async () => ({ status: () => 200 }), waitForLoadState: async () => {}, title: async () => 'ChatGPT' };
    const session = {
      id: 'bootstrap', page, status: 'LOADING', navigationActive: false, console: [], network: [], downloads: [],
      pages: new Set([page]), canonicalUrl: '', title: '', error: '', screenshot: null, screenshotAt: 0,
      createdAt: Date.now(), lastUsed: Date.now(), vpnProfileId: null, proxySessionId: ''
    };
    browser.sessions.set('bootstrap', session);
    return session;
  };

  const skipped = await browser.navigateSession(makeSession(), 'https://chatgpt.com/', { capture: false });
  assert.equal(captures, 0, 'a bootstrap session must not pay for a JPEG encode');
  assert.equal(skipped.navigationActive, false);
  assert.equal(skipped.navigationFailed, false);
  assert.equal(skipped.readyForHandoff, true);

  const captured = await browser.navigateSession(makeSession(), 'https://chatgpt.com/', {});
  assert.equal(captures, 1, 'ordinary navigations still capture a screenshot');
  assert.equal(captured.readyForHandoff, true);

  const failed = browser.public({ id: 'x', page: null, status: 'ERROR', error: 'net::ERR', console: [], network: [], downloads: [], navigationActive: false, createdAt: Date.now(), lastUsed: Date.now() });
  assert.equal(failed.navigationFailed, true);
  assert.equal(failed.readyForHandoff, false);
  const summary = browser.summary({ id: 'x', page: null, status: 'LOADING', navigationActive: true });
  assert.equal(summary.navigationActive, true);
  assert.equal(summary.readyForHandoff, false);
});

test('a stalled CDP attach is bounded and a failed attach releases the lease', async () => {
  const hung = withSetupDeadline(new Promise(() => {}), 20, 'Attaching the Chromium stream');
  await assert.rejects(hung, { code: 'FRAME_STREAM_SETUP_TIMEOUT' });
  const page = new EventEmitter();
  page.context = () => ({ newCDPSession: async () => { throw new Error('Target closed'); } });
  const res = new EventEmitter();
  res.set = () => {};
  res.flushHeaders = () => { res.headersSent = true; };
  res.write = () => true;
  res.end = () => { res.writableEnded = true; };
  const session = { page };
  await assert.rejects(serveFrames(res, session, framePreset('adaptive'), () => {}));
  assert.equal(session.frameLease, null, 'a failed attach must not keep the frame lease');
});

test('stream accepts the first frame during CDP startup and releases a per-session lease', async () => {
  const bytes = Buffer.from([255, 216, 255, 217]);
  const cdp = new EventEmitter();
  const page = new EventEmitter(), res = new EventEmitter();
  const calls = [], writes = [];
  cdp.send = async (command, params) => {
    calls.push([command, params]);
    if (command.endsWith('startScreencast')) cdp.emit('Page.screencastFrame', { sessionId: 23, data: bytes.toString('base64') });
  };
  cdp.detach = async () => calls.push(['detach']);
  page.context = () => ({ newCDPSession: async () => cdp });
  res.set = () => {};
  res.flushHeaders = () => { res.headersSent = true; };
  res.write = buffer => { writes.push(buffer); return true; };
  res.end = () => { res.writableEnded = true; };
  const session = { page };
  const streaming = serveFrames(res, session, framePreset('adaptive'), () => {});
  await assert.rejects(serveFrames(res, session, framePreset('sharp'), () => {}), { code: 'FRAME_STREAM_BUSY' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.frameLease.active, true);
  assert.equal(writes[0].readUInt32BE(), 0);
  assert.deepEqual(writes[1].subarray(4), bytes);
  assert.deepEqual(calls.find(([name]) => name.endsWith('Ack'))[1], { sessionId: 23 });
  assert.deepEqual(calls.find(([name]) => name.endsWith('startScreencast'))[1], {
    format: 'jpeg', quality: 62, maxWidth: 960, maxHeight: 576, everyNthFrame: 2
  });
  res.emit('close');
  await streaming;
  assert.equal(session.frameLease, null);
  assert.equal(cdp.listenerCount('Page.screencastFrame'), 0);
  assert.ok(calls.some(([name]) => name === 'Page.stopScreencast'));
  assert.ok(calls.some(([name]) => name === 'detach'));
});

test('each new frame stream records its first frame, including reconnects on the same session', async () => {
  const bytes = Buffer.from([255, 216, 255, 217]);
  const cdp = new EventEmitter();
  const page = new EventEmitter(), session = { page };
  const callbacks = [];
  cdp.send = async command => {
    if (command.endsWith('startScreencast')) cdp.emit('Page.screencastFrame', { sessionId: 1, data: bytes.toString('base64') });
  };
  cdp.detach = async () => {};
  page.context = () => ({ newCDPSession: async () => cdp });
  for (let streamIndex = 0; streamIndex < 2; streamIndex++) {
    const res = new EventEmitter();
    res.set = () => {};
    res.flushHeaders = () => { res.headersSent = true; };
    res.write = () => true;
    res.end = () => { res.writableEnded = true; };
    const streaming = serveFrames(res, session, framePreset('adaptive'), () => {}, null, (ms, owner) => {
      callbacks.push({ ms, owner });
    });
    await new Promise(resolve => setImmediate(resolve));
    res.emit('close');
    await streaming;
  }
  assert.equal(callbacks.length, 2);
  assert.ok(callbacks.every(item => item.owner === session && item.ms >= 0));
});

test('live input returns without a screenshot; metadata and verification are checked independently', async () => {
  const browser = new BrowserEngine({}, async () => {});
  const pressed = [];
  const page = { url: () => 'https://example.org', title: async () => 'New page', keyboard: { press: async key => pressed.push(key) } };
  const session = { id: 'live', page, status: 'NORMAL', frameLease: { active: true } };
  browser.sessions.set('live', session);
  browser.capture = async () => assert.fail('live input must not request a screenshot');
  browser.detectVerification = async () => ({ title: 'Verification' });
  const input = await browser.input('live', { type: 'key', key: 'ArrowLeft' }, { interactive: true });
  assert.equal(input.status, 'NORMAL');
  assert.deepEqual(pressed, ['ArrowLeft']);
  assert.equal(session.checkAfterInput, true);
  await browser.refreshInteractive(session);
  assert.equal(session.status, 'VERIFICATION_REQUIRED');
});

test('real Chromium delivers multiple JPEGs without screenshot polling', { skip: !process.env.VEYRA_TEST_CHROMIUM_EXECUTABLE, timeout: 15000 }, async () => {
  const { chromium } = require('playwright');
  const engine = await chromium.launch({ executablePath: process.env.VEYRA_TEST_CHROMIUM_EXECUTABLE, headless: true, args: ['--no-sandbox'] });
  const context = await engine.newContext({ viewport: { width: 1365, height: 820 } });
  const page = await context.newPage();
  await page.setContent('<style>div{width:400px;height:300px;background:#00f;animation:m .5s infinite alternate linear}@keyframes m{to{transform:translateX(700px);background:#f00}}</style><div></div>');
  const session = { page };
  const server = createServer((_req, res) => {
    res.set = headers => Object.entries(headers).forEach(([name, value]) => res.setHeader(name, value));
    serveFrames(res, session, framePreset('sharp'), () => {}).catch(() => res.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const ctl = new AbortController();
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}`, { signal: ctl.signal });
    assert.equal(response.headers.get('content-type'), MEDIA_TYPE);
    let stash = Buffer.alloc(0);
    const frames = [];
    const start = performance.now();
    const reader = response.body.getReader();
    for (let waiting = true; waiting;) {
      const { value, done } = await reader.read();
      if (done) break;
      stash = Buffer.concat([stash, Buffer.from(value)]);
      while (stash.length >= 4) {
        const size = stash.readUInt32BE();
        if (stash.length < size + 4) break;
        if (size) {
          assert.equal(stash.readUInt16BE(4), 0xffd8);
          frames.push(performance.now() - start);
        }
        stash = stash.subarray(4 + size);
      }
      waiting = frames.length < 20;
    }
    assert.ok(frames.length >= 20);
    assert.ok(frames.at(-1) < 2500, `20 frames must arrive without the old status polling path (${Math.round(frames.at(-1))} ms)`);
    console.log(`Controlled local Chromium test: ${frames.length} JPEG frames received in ${Math.round(frames.at(-1))} ms.`);
  } finally {
    ctl.abort();
    server.closeAllConnections();
    server.close();
    await engine.close();
  }
});
