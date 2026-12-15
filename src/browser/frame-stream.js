const { performance } = require('node:perf_hooks');

const MEDIA_TYPE = 'application/vnd.veyra.jpeg-stream';
const MAX_FRAME_BYTES = 768 * 1024;
const PRESETS = Object.freeze({
  adaptive: { width: 960, height: 576, quality: 62, fps: 30, bytesPerSecond: 2_500_000 },
  responsive: { width: 960, height: 578, quality: 55, fps: 30, bytesPerSecond: 1_200_000 },
  sharp: { width: 1365, height: 820, quality: 78, fps: 30, bytesPerSecond: 4_000_000 }
});

function framePreset(name) { return Object.hasOwn(PRESETS, name) ? PRESETS[name] : PRESETS.adaptive; }

// The wire format is a 4-byte big-endian size followed by a JPEG. A zero
// size is a keepalive so static pages don't have to encode duplicate frames.
function frameRecord(bytes) {
  const record = Buffer.allocUnsafe(4 + bytes.length);
  record.writeUInt32BE(bytes.length, 0);
  bytes.copy(record, 4);
  return record;
}

function framePacer(preset, clock = () => performance.now()) {
  let last = clock(), next = last;
  const burst = MAX_FRAME_BYTES;
  let credit = burst;
  return (size, blocked = false) => {
    const now = clock();
    credit = Math.min(burst, credit + Math.max(0, now - last) * preset.bytesPerSecond / 1000);
    last = now;
    if (blocked || size <= 0 || size > MAX_FRAME_BYTES || now < next || credit < size) return false;
    credit -= size;
    // Small allowance for event-loop jitter; don't queue old images.
    next = now + 1000 / preset.fps - 2;
    return true;
  };
}

// CDP setup on a CPU-starved lane can hang without ever rejecting. Bound it so
// a stalled attach cannot hold the per-session frame lease forever.
function withSetupDeadline(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out.`), { code: 'FRAME_STREAM_SETUP_TIMEOUT' })), Math.max(250, Number(ms) || 6000));
    // Keep the guard referenced: an unref'd timer can let the process (or a
    // test runner) treat a pending CDP attach as idle and exit early.
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

async function serveFrames(res, session, preset, checkLive, capture, onFirstFrame = null) {
  if (session.frameLease) throw Object.assign(new Error('A frame stream is already attached.'), { status: 409, code: 'FRAME_STREAM_BUSY' });
  const lease = {};
  session.frameLease = lease;
  const page = session.page;
  try { res.socket?.setNoDelay?.(true); } catch {}
  let cdp, pulse, fallback, started = false, subscribed = false, done = false, sentFrame = false, blockedAt = 0, first;
  let lastNative = 0, lastWrite = 0, capturing = false, firstFrameRecorded = false;
  const streamStartedAt = performance.now();
  let finish;
  const finished = new Promise(resolve => { finish = resolve; });
  const stop = () => { done = true; lease.active = false; finish(); };
  const permit = framePacer(preset);
  const send = buffer => {
    if (done || res.destroyed || res.writableEnded) return;
    if (!res.write(buffer)) blockedAt ||= performance.now();
  };
  const drain = () => { blockedAt = 0; };
  const writeFrameBytes = bytes => {
    if (!Buffer.isBuffer(bytes) || !permit(bytes.length, !!blockedAt || res.writableNeedDrain)) return;
    sentFrame = true;
    lastWrite = performance.now();
    if (!firstFrameRecorded) {
      firstFrameRecorded = true;
      session.frameFirstFrameMs = Math.round(lastWrite - streamStartedAt);
      session.frameFirstFrameAt = Date.now();
      try { onFirstFrame?.(session.frameFirstFrameMs, session); } catch {}
    }
    send(frameRecord(bytes));
  };
  const writeFrame = data => {
    if (typeof data !== 'string' || data.length > Math.ceil(MAX_FRAME_BYTES / 3) * 4) return;
    const bytes = Buffer.from(data, 'base64');
    writeFrameBytes(bytes);
  };
  const frame = ({ data, sessionId }) => {
    void cdp.send('Page.screencastFrameAck', { sessionId }).catch(stop);
    if (done || session.page !== page) return;
    if (!subscribed) { first = data; return; }
    lastNative = performance.now();
    writeFrame(data);
  };
  res.once('close', stop);
  res.on('drain', drain);
  try {
    cdp = await withSetupDeadline(page.context().newCDPSession(page), 6000, 'Attaching the Chromium stream');
    if (done || res.destroyed) return;
    checkLive();
    cdp.on('Page.screencastFrame', frame);
    page.once('close', stop);
    started = true;
    await withSetupDeadline(
      cdp.send('Page.startScreencast', { format: 'jpeg', quality: preset.quality, maxWidth: preset.width, maxHeight: preset.height, everyNthFrame: Math.max(1, Math.ceil(60 / preset.fps)) }),
      6000,
      'Starting the Chromium screencast'
    );
    if (done || res.destroyed) return;
    checkLive();
    res.set({
      'Content-Type': MEDIA_TYPE,
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff'
    });
    res.flushHeaders();
    subscribed = true;
    lease.active = true;
    send(Buffer.alloc(4));
    if (first) writeFrame(first);
    first = null;
    const began = performance.now();
    // WebGL/game pages (poxel.io) often produce no screencast frames from a
    // software compositor. Fall back to periodic CDP captures so the surface
    // still updates instead of sitting on "Waiting for frame…".
    if (typeof capture === 'function') {
      fallback = setInterval(async () => {
        if (done || session.page !== page || capturing) return;
        if (performance.now() - Math.max(lastNative, lastWrite) < 500) return;
        if (blockedAt || res.writableNeedDrain) return;
        capturing = true;
        try {
          const image = await capture(session);
          if (image && image.length && !done) writeFrameBytes(Buffer.isBuffer(image) ? image : Buffer.from(image));
        } catch {}
        finally { capturing = false; }
      }, 350);
      fallback.unref?.();
    }
    pulse = setInterval(() => {
      try {
        checkLive();
        if (session.page !== page || (!sentFrame && performance.now() - began > (typeof capture === 'function' ? 25000 : 4500))) return stop();
        if (blockedAt) {
          if (performance.now() - blockedAt > 3000) { res.destroy(); stop(); }
          return;
        }
        send(Buffer.alloc(4));
      } catch { stop(); }
    }, 1500);
    pulse.unref?.();
    await finished;
  } finally {
    stop();
    clearInterval(pulse);
    clearInterval(fallback);
    res.off('close', stop);
    res.off('drain', drain);
    page.off('close', stop);
    if (res.headersSent && !res.destroyed) res.end();
    if (cdp) {
      cdp.off('Page.screencastFrame', frame);
      // Detaching the dedicated CDP session stops capture, including on error.
      if (started) void cdp.send('Page.stopScreencast').catch(() => {});
      await cdp.detach().catch(() => {});
    }
    if (session.frameLease === lease) session.frameLease = null;
  }
}

module.exports = { MEDIA_TYPE, MAX_FRAME_BYTES, framePreset, frameRecord, framePacer, serveFrames, withSetupDeadline };
