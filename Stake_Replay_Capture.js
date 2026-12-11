// ==UserScript==
// @name         Stake Replay Recorder
// @namespace    https://github.com/ZerocuCodes
// @version      0.3.5
// @description  Render third-party slot replays from the Stake bet modal to mp4 in the background (desktop + mobile)
// @author       Zerocu
// @match        https://stake.us/*
// @match        https://stake.com/*
// @match        https://stake.jp/*
// @match        https://*.engine.io/*
// @match        https://*.stake-engine.com/*
// @run-at       document-start
// @inject-into  auto
// @sandbox      raw
// @grant        none
// ==/UserScript==

(() => {
'use strict';
const TAG = '[zrec]';
const log = (...args) => console.log(TAG, ...args);
const warn = (...args) => console.warn(TAG, ...args);
const warned = new Set();
const warnOnce = (key, ...args) => {
  if (warned.has(key)) return;
  warned.add(key);
  warn(...args);
};

const clean = (() => {
  const origin = performance.timeOrigin;
  if (typeof AbortSignal.timeout != 'function') {
    warn('no AbortSignal.timeout, falling back to window timers');
    const now = performance.now.bind(performance);
    return { now, date: () => origin + now(), setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window) };
  }
  const stamp = () => new Event('zrec').timeStamp;
  let now = stamp;
  // old firefox stamps events in epoch ms
  if (stamp() > 1e12) now = () => stamp() - origin;
  const live = new Map();
  let lastId = 0;
  return {
    now,
    date: () => origin + now(),
    setTimeout(fn, ms) {
      const id = ++lastId;
      const signal = AbortSignal.timeout(Math.max(0, +ms || 0));
      live.set(id, signal);
      signal.onabort = () => {
        if (live.delete(id)) fn();
      };
      return id;
    },
    clearTimeout(id) { live.delete(id) },
  };
})();
const sleep = ms => new Promise(done => clean.setTimeout(done, ms));

const domReady = () => new Promise(done => {
  if (document.readyState !== 'loading') return done();
  document.addEventListener('DOMContentLoaded', () => done(), { once: true });
});

const fmtTime = secs => `${secs / 60 | 0}:${String(secs % 60 | 0).padStart(2, '0')}`;

const packHash = obj => {
  let bin = '';
  for (const byte of new TextEncoder().encode(JSON.stringify(obj))) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const unpackHash = text => {
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0))));
};

let isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
// iPadOS sends a desktop mac UA
if (!isMobile) isMobile = matchMedia('(pointer: coarse)').matches;

const DEFAULTS = isMobile
  ? { width: 1280, height: 720, fps: 30, mbps: 6, maxSecs: 480, stamp: 0, mode: 'bg' }
  : { width: 1920, height: 1080, fps: 60, mbps: 10, maxSecs: 480, stamp: 0, mode: 'bg' };
const CURRENCY_LABELS = { sweeps: 'SC', gold: 'GC' };
const RECORDABLE_HOST = /(^|\.)(engine\.io|stake-engine\.com)$/;

const pageHost = location.hostname;
if (RECORDABLE_HOST.test(pageHost)) {
  const replayParam = new URLSearchParams(location.search).get('replay') === 'true';
  if (replayParam || /[#&]zr=/.test(location.hash)) replaySide();
  return;
}
if (window.top === window) stakeSide();


// ===== replay page (engine.io / stake-engine.com) =====
function replaySide() {
  // terminal (the regent): continue modal
  const TERMINAL = { canvas: 'canvas#game', play: '.replay-modal .continue-modal-btn-yes', modal: '.replay-modal-backdrop' };
  const isTerminal = pageHost === 'terminal-games.live.engine.io';
  const TAIL_MS = 1500;
  const PRE_CLICK_MS = 400;
  const TAP_WAIT_MS = 3000;
  const TAP_IDLE_MS = 3000;
  const IDLE_MS = 8000;
  const MOVING_TAP_MS = 10000;
  const MOTION = 5;

  const settings = { ...DEFAULTS };
  let fromHash = {};
  const hashMatch = location.hash.match(/[#&]zr=([\w-]+)/);
  if (hashMatch) {
    // game routers rewrite the hash sometimes
    try { fromHash = unpackHash(hashMatch[1]) } catch (err) { warn('bad #zr payload', err.message) }
  }
  Object.assign(settings, fromHash);
  const meta = settings.meta || {};
  const bg = fromHash.mode === 'bg';
  const auto = !!fromHash.auto;

  // dpr pin: phones report 3, bg pins it to render height
  const realDpr = window.devicePixelRatio || 1;
  Object.defineProperty(window, 'devicePixelRatio', {
    configurable: true,
    get() {
      let dpr = settings.height / (window.innerHeight || settings.height);
      if (!bg) dpr = Math.max(realDpr, dpr);
      return Math.min(3, Math.max(0.5, dpr));
    },
  });

  // pixi clears the webgl buffer after present
  const glCanvases = new WeakSet();
  const nativeGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, opts) {
    if (/webgl/i.test(kind)) {
      opts = { ...opts, preserveDrawingBuffer: true };
      glCanvases.add(this);
    }
    return nativeGetContext.call(this, kind, opts);
  };

  const state = { phase: 'boot', on: false, frameNo: 0, doneAt: null, why: '', empty: false, stopAsked: false, comp: null, compCtx: null, recorder: null, chunks: [] };
  const clock = bg ? virtualClock() : null;
  const taps = bg ? null : liveTap();

  // terminal my(): capture pointerdown re-added as a capture click = waiting on a tap
  if (isTerminal) {
    const nativeAdd = window.addEventListener;
    const nativeRemove = window.removeEventListener;
    const tapWaits = new Map();
    let lastPointerdown = null;
    const isCapture = opts => {
      if (opts === true) return true;
      return !!opts?.capture;
    };
    const armTapWait = fn => {
      if (!state.on) return;
      if (tapWaits.has(fn)) return;
      tapWaits.set(fn, window.setTimeout(() => {
        tapWaits.delete(fn);
        log('auto-tap');
        fn.call(window, new PointerEvent('pointerdown'));
      }, TAP_WAIT_MS));
    };
    window.addEventListener = function (type, fn, opts) {
      if (typeof fn == 'function' && isCapture(opts)) {
        if (type === 'pointerdown') lastPointerdown = fn;
        else if (type === 'click' && fn === lastPointerdown) armTapWait(fn);
      }
      return nativeAdd.apply(this || window, arguments);
    };
    window.removeEventListener = function (type, fn) {
      if (type === 'pointerdown' && tapWaits.has(fn)) {
        window.clearTimeout(tapWaits.get(fn));
        tapWaits.delete(fn);
      }
      return nativeRemove.apply(this || window, arguments);
    };
  }

  // webgl canvas beats a bigger 2d overlay canvas
  const gameCanvas = () => {
    if (isTerminal) return document.querySelector(TERMINAL.canvas);
    const all = [...document.querySelectorAll('canvas')].filter(canvas => canvas.width > 2);
    let pool = all.filter(canvas => glCanvases.has(canvas));
    if (!pool.length) pool = all;
    let best = null;
    for (const canvas of pool) {
      if (!best || canvas.width * canvas.height > best.width * best.height) best = canvas;
    }
    return best;
  };
  const probe = { canvas: null, ctx: null };
  const canvasHasPixels = () => {
    const canvas = gameCanvas();
    if (!canvas) return false;
    if (!probe.canvas) {
      probe.canvas = document.createElement('canvas');
      probe.canvas.width = 48;
      probe.canvas.height = 27;
      probe.ctx = probe.canvas.getContext('2d', { willReadFrequently: true });
    }
    probe.ctx.clearRect(0, 0, 48, 27);
    probe.ctx.drawImage(canvas, 0, 0, 48, 27);
    const pixels = probe.ctx.getImageData(0, 0, 48, 27).data;
    for (let i = 0; i < pixels.length; i += 4) {
      if (Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) > 16) return true;
    }
    return false;
  };
  const gameReady = () => {
    const canvas = gameCanvas();
    if (!canvas || canvas.width <= 300) return false;
    if (isTerminal) return !!document.querySelector(TERMINAL.play);
    return true;
  };

  // stake engine replay card (pineapple): START REPLAY, card comes back when done
  const REPLAY_LABELS = ['start replay', 'replay'];
  const labelOf = el => {
    let text = el.innerText;
    if (!text) text = el.getAttribute('aria-label') || '';
    // parowdee: "▶ START REPLAY"
    return text.replace(/[^\p{L}\p{N} ]/gu, ' ').trim().replace(/\s+/g, ' ').toLowerCase();
  };
  // own opacity only, the card's fade-in stalls in a hidden frame
  const isShown = el => {
    const box = el.getBoundingClientRect();
    if (box.width < 8 || box.height < 8) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (style.pointerEvents === 'none') return false;
    return +style.opacity > 0.05;
  };
  const bestLabelled = selector => {
    let best = null;
    let bestRank = REPLAY_LABELS.length;
    for (const el of document.querySelectorAll(selector)) {
      const rank = REPLAY_LABELS.indexOf(labelOf(el));
      if (rank < 0 || rank >= bestRank) continue;
      if (!isShown(el)) continue;
      best = el;
      bestRank = rank;
    }
    return best;
  };
  // titan: div.button-container wraps the real <button> with the same text
  const findReplayButton = () => {
    if (isTerminal) return document.querySelector(TERMINAL.play);
    const button = bestLabelled('button, [role=button]');
    if (button) return button;
    return bestLabelled('a, [class*=btn i], [class*=button i], [class*=cta i]');
  };

  const pointerInit = (x, y) => ({ bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, screenX: x, screenY: y, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1 });
  const fakeClick = (target, x, y) => {
    const down = pointerInit(x, y);
    const release = { ...down, buttons: 0 };
    target.dispatchEvent(new PointerEvent('pointerdown', down));
    target.dispatchEvent(new MouseEvent('mousedown', down));
    target.dispatchEvent(new PointerEvent('pointerup', release));
    target.dispatchEvent(new MouseEvent('mouseup', release));
    target.dispatchEvent(new MouseEvent('click', release));
  };
  // titan ignores pointerdown/up + click, bare .click() works
  const pressButton = el => el.click();
  const tapCanvas = () => {
    const canvas = gameCanvas();
    if (!canvas) return;
    const box = canvas.getBoundingClientRect();
    fakeClick(canvas, box.x + box.width / 2, box.y + box.height / 2);
  };

  let stampText = '';
  if (settings.stamp) {
    const stampParts = [];
    if (meta.game) stampParts.push(meta.game);
    if (meta.user) stampParts.push('@' + meta.user);
    if (meta.amount != null) {
      let currency = meta.currency || '';
      if (CURRENCY_LABELS[currency]) currency = CURRENCY_LABELS[currency];
      stampParts.push(`${meta.amount} ${currency}`.trim());
    }
    stampText = stampParts.join('  ·  ');
  }
  const drawStamp = () => {
    const { comp, compCtx } = state;
    const fontSize = Math.round(comp.height * 0.026);
    const pad = Math.round(comp.height * 0.022);
    compCtx.font = `600 ${fontSize}px system-ui, Segoe UI, sans-serif`;
    compCtx.textBaseline = 'middle';
    const textWidth = compCtx.measureText(stampText).width;
    compCtx.fillStyle = 'rgba(0,0,0,.55)';
    compCtx.fillRect(pad, comp.height - pad - fontSize * 1.7, textWidth + fontSize * 1.2, fontSize * 1.7);
    compCtx.fillStyle = '#fff';
    compCtx.fillText(stampText, pad + fontSize * 0.6, comp.height - pad - fontSize * 0.85);
  };

  // letterbox the game canvas into the output size
  const paint = () => {
    const source = gameCanvas();
    if (!source || !source.width) return false;
    const { comp, compCtx } = state;
    const scale = Math.min(comp.width / source.width, comp.height / source.height);
    const fitWidth = source.width * scale | 0;
    const fitHeight = source.height * scale | 0;
    compCtx.fillStyle = '#000';
    compCtx.fillRect(0, 0, comp.width, comp.height);
    compCtx.drawImage(source, (comp.width - fitWidth) >> 1, (comp.height - fitHeight) >> 1, fitWidth, fitHeight);
    if (stampText) drawStamp();
    return true;
  };

  const watchModal = onBack => {
    let left = false;
    const observer = new MutationObserver(() => {
      if (!document.querySelector(TERMINAL.modal)) {
        left = true;
        return;
      }
      if (!left) return;
      observer.disconnect();
      onBack();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    return observer;
  };

  const fileName = ext => {
    const now = new Date();
    const pad2 = num => String(num).padStart(2, '0');
    let title = meta.game || document.title;
    if (!title) title = 'replay';
    const parts = [title];
    if (meta.multi != null) parts.push(meta.multi + 'x');
    if (meta.iid) parts.push(meta.iid);
    else parts.push('ev' + (new URLSearchParams(location.search).get('event') || ''));
    parts.push(`${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}`);
    const name = parts.join('_').replace(/[:/\\]+/g, '-').replace(/[^\p{L}\p{N} ._-]/gu, '').replace(/\s+/g, ' ').trim();
    return name.slice(0, 150) + '.' + ext;
  };

  const download = (blob, name) => {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    return url;
  };

  window.__zrec = { settings, state, clock, taps, isTerminal, bg };
  let sideMode = bg ? 'bg' : 'live';
  if (auto) sideMode += ' auto';
  log('replay side up', isTerminal ? 'terminal' : 'stake engine', sideMode);
  if (bg) renderInBackground();
  else recordLive();


  // ----- bg: virtual clock, logged audio, webcodecs -----
  function virtualClock() {
    const blocked = new Set();
    const pin = (target, key, value, name) => {
      try {
        Object.defineProperty(target, key, {
          configurable: false,
          enumerable: true,
          get: () => value,
          set() {
            if (blocked.has(name)) return;
            blocked.add(name);
            warn('blocked', name, 'override, another script is speed-hacking the render frame');
          },
        });
      } catch (err) {
        // speed script pinned it first
        warn('pin failed', name, err.message);
        Reflect.set(target, key, value);
      }
    };

    let locked = false;
    let vNow = 0;
    let dateOffset = 0;
    const now = () => (locked ? vNow : clean.now());

    // yield without our own timers
    const channel = new MessageChannel();
    const waiting = [];
    channel.port1.onmessage = () => {
      const resume = waiting.shift();
      if (resume) resume();
    };
    const tick = () => new Promise(resume => {
      waiting.push(resume);
      channel.port2.postMessage(0);
    });

    // timers
    const timers = new Map();
    let lastTimerId = 0;
    const armTimer = timer => {
      timer.native = clean.setTimeout(() => {
        timer.native = 0;
        runTimer(timer);
      }, timer.due - clean.now());
    };
    const runTimer = timer => {
      if (!timers.has(timer.id)) return;
      if (timer.every) {
        timer.due += timer.every;
        if (!locked) armTimer(timer);
      } else timers.delete(timer.id);
      try { timer.fn.apply(window, timer.args) } catch (err) { reportError(err) }
    };
    const schedule = (fn, ms, args, every) => {
      if (typeof fn != 'function') {
        warnOnce('string-timer', 'string setTimeout skipped');
        return 0;
      }
      const timer = { id: ++lastTimerId, due: now() + Math.max(0, +ms || 0), fn, args, every, native: 0 };
      timers.set(timer.id, timer);
      if (!locked) armTimer(timer);
      return timer.id;
    };
    const unschedule = id => {
      const timer = timers.get(id);
      if (!timer) return;
      timers.delete(id);
      if (timer.native) clean.clearTimeout(timer.native);
    };
    pin(window, 'setTimeout', function setTimeout(fn, ms, ...args) { return schedule(fn, ms, args, 0) }, 'setTimeout');
    pin(window, 'setInterval', function setInterval(fn, ms, ...args) { return schedule(fn, ms, args, Math.max(1, +ms || 0)) }, 'setInterval');
    pin(window, 'clearTimeout', function clearTimeout(id) { unschedule(id) }, 'clearTimeout');
    pin(window, 'clearInterval', function clearInterval(id) { unschedule(id) }, 'clearInterval');

    // rAF: 16ms pump while loading, one flush per frame after lock
    const rafCallbacks = new Map();
    let lastRafId = 0;
    let rafPump = 0;
    const flushRaf = stamp => {
      const callbacks = [...rafCallbacks.values()];
      rafCallbacks.clear();
      for (const callback of callbacks) {
        try { callback(stamp) } catch (err) { reportError(err) }
      }
    };
    const pumpRaf = () => {
      rafPump = 0;
      if (locked) return;
      flushRaf(clean.now());
      // callback may have re-armed it
      if (rafCallbacks.size && !rafPump) rafPump = clean.setTimeout(pumpRaf, 16);
    };
    pin(window, 'requestAnimationFrame', function requestAnimationFrame(cb) {
      rafCallbacks.set(++lastRafId, cb);
      if (!locked && !rafPump) rafPump = clean.setTimeout(pumpRaf, 16);
      return lastRafId;
    }, 'requestAnimationFrame');
    pin(window, 'cancelAnimationFrame', function cancelAnimationFrame(id) { rafCallbacks.delete(id) }, 'cancelAnimationFrame');

    pin(performance, 'now', now, 'performance.now');
    pin(Date, 'now', function now() { return locked ? dateOffset + vNow : clean.date() }, 'Date.now');

    // offscreen frame, keep the game from pausing
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => false });
    Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => 'visible' });
    window.addEventListener('visibilitychange', e => e.stopImmediatePropagation(), true);

    // ---- audio: log nodes/edges/params/starts, rebuild offline. regent: source -> gain/analyser -> compressor
    const audioLog = { entries: new Map(), edges: [], paramOps: new WeakMap(), armed: false, baseline: new Set(), sounds: 0, lastSound: 0 };
    // sugar nana adds a BiquadFilterNode
    const NODE_TYPES = new Set(['AudioBufferSourceNode', 'GainNode', 'AnalyserNode', 'DynamicsCompressorNode', 'BiquadFilterNode', 'MediaElementAudioSourceNode', 'AudioDestinationNode']);

    const NativeAudioContext = window.AudioContext;
    const bornAt = new WeakMap();
    window.AudioContext = class AudioContext extends NativeAudioContext {
      constructor(...args) {
        super(...args);
        bornAt.set(this, now());
      }
    };
    const isLive = ctx => ctx instanceof NativeAudioContext;
    const contextStart = ctx => {
      if (!bornAt.has(ctx)) bornAt.set(ctx, now());
      return bornAt.get(ctx);
    };
    const toVirtual = (ctx, secs) => contextStart(ctx) + (+secs || 0) * 1000;
    const nativeCurrentTime = Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, 'currentTime').get;
    Object.defineProperty(BaseAudioContext.prototype, 'currentTime', {
      configurable: true,
      get() {
        if (!isLive(this)) return nativeCurrentTime.call(this);
        return (now() - contextStart(this)) / 1000;
      },
    });

    const register = node => {
      let entry = audioLog.entries.get(node);
      if (entry) return entry;
      entry = { node, type: node.constructor.name, ctx: node.context, params: {}, initial: {}, start: null, stopAt: null, ended: false, endTimer: 0 };
      if (!NODE_TYPES.has(entry.type)) warnOnce('node:' + entry.type, 'audio node', entry.type, 'not rebuilt offline, passing it through');
      for (const key in node) {
        const value = node[key];
        if (!(value instanceof AudioParam)) continue;
        entry.params[key] = value;
        entry.initial[key] = value.value;
      }
      audioLog.entries.set(node, entry);
      return entry;
    };
    for (const method of ['createBufferSource', 'createGain', 'createAnalyser', 'createDynamicsCompressor', 'createBiquadFilter', 'createMediaElementSource']) {
      const nativeCreate = BaseAudioContext.prototype[method];
      BaseAudioContext.prototype[method] = function () {
        const res = nativeCreate.apply(this, arguments);
        if (isLive(this)) register(res);
        return res;
      };
    }
    const nativeConnect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (target, output, input) {
      const res = nativeConnect.apply(this, arguments);
      if (!isLive(this.context)) return res;
      if (target instanceof AudioNode) audioLog.edges.push({ from: register(this), to: register(target), output: output | 0, input: input | 0 });
      else warnOnce('param-edge', 'audio connect into an AudioParam, not rebuilt');
      return res;
    };

    // log after native, calls the game got errors for stay out
    const logParamOp = (param, op) => {
      let ops = audioLog.paramOps.get(param);
      if (!ops) {
        ops = [];
        audioLog.paramOps.set(param, ops);
      }
      ops.push(op);
    };
    const paramValue = Object.getOwnPropertyDescriptor(AudioParam.prototype, 'value');
    Object.defineProperty(AudioParam.prototype, 'value', {
      configurable: true,
      get: paramValue.get,
      set(value) {
        paramValue.set.call(this, value);
        logParamOp(this, { kind: 'set', args: [+value], at: now() });
      },
    });
    // regent: setValueAtTime/setTargetAtTime. pineapple sprite fades: linear ramp + cancel
    for (const kind of ['setValueAtTime', 'setTargetAtTime', 'linearRampToValueAtTime', 'cancelScheduledValues']) {
      const nativeOp = AudioParam.prototype[kind];
      AudioParam.prototype[kind] = function (...args) {
        const res = nativeOp.apply(this, args);
        logParamOp(this, { kind, args, at: now() });
        return res;
      };
    }
    for (const kind of ['exponentialRampToValueAtTime', 'setValueCurveAtTime', 'cancelAndHoldAtTime']) {
      const nativeOp = AudioParam.prototype[kind];
      // firefox has no cancelAndHoldAtTime
      if (!nativeOp) continue;
      AudioParam.prototype[kind] = function () {
        warnOnce('op:' + kind, 'param op', kind, 'not rebuilt offline');
        return nativeOp.apply(this, arguments);
      };
    }

    const finishSource = entry => {
      if (entry.ended) return;
      entry.ended = true;
      unschedule(entry.endTimer);
      entry.node.dispatchEvent(new Event('ended'));
    };
    // sprite players: one buffer, many offsets
    const bufferIds = new WeakMap();
    let lastBufferId = 0;
    const soundKey = (node, offset) => {
      if (!bufferIds.has(node.buffer)) bufferIds.set(node.buffer, 'b' + (++lastBufferId));
      let at = offset;
      if (node.loop) at = +node.loopStart || 0;
      return bufferIds.get(node.buffer) + '@' + at.toFixed(2);
    };
    const startBufferSource = (node, when, offset, duration) => {
      const entry = register(node);
      if (entry.start) return;
      offset = Math.max(0, +offset || 0);
      const at = Math.max(now(), toVirtual(node.context, when));
      entry.start = { at, offset, duration: duration == null ? null : +duration, buffer: node.buffer, loop: node.loop, loopStart: node.loopStart, loopEnd: node.loopEnd };
      if (!node.buffer) return;
      // pre-START REPLAY sounds = ambience
      const key = soundKey(node, offset);
      if (!audioLog.armed) audioLog.baseline.add(key);
      else if (!node.loop && !audioLog.baseline.has(key)) {
        audioLog.sounds++;
        audioLog.lastSound = at;
      }
      if (node.loop) return;
      let length = node.buffer.duration - offset;
      if (duration != null) length = +duration;
      const rate = Math.abs(node.playbackRate.value) || 1;
      entry.endTimer = schedule(() => finishSource(entry), at - now() + Math.max(0, length) / rate * 1000, [], 0);
    };
    const hookStart = proto => {
      const nativeStart = proto.start;
      proto.start = function (when, offset, duration) {
        if (!isLive(this.context)) return nativeStart.apply(this, arguments);
        if (this instanceof AudioBufferSourceNode) return startBufferSource(this, when, offset, duration);
        warnOnce('src:' + this.constructor.name, 'source', this.constructor.name, 'muted, not rebuilt');
      };
    };
    const hookStop = proto => {
      const nativeStop = proto.stop;
      proto.stop = function (when) {
        if (!isLive(this.context)) return nativeStop.apply(this, arguments);
        const entry = register(this);
        const at = Math.max(now(), toVirtual(this.context, when));
        if (entry.stopAt == null || at < entry.stopAt) entry.stopAt = at;
        unschedule(entry.endTimer);
        entry.endTimer = schedule(() => finishSource(entry), at - now(), [], 0);
      };
    };
    // AudioBufferSourceNode has its own start()
    for (const proto of [AudioScheduledSourceNode.prototype, AudioBufferSourceNode.prototype]) {
      if (Object.hasOwn(proto, 'start')) hookStart(proto);
      if (Object.hasOwn(proto, 'stop')) hookStop(proto);
    }

    // ---- media: regent bonus transition <video>
    const videos = new Map();
    const media = HTMLMediaElement.prototype;
    const nativePause = media.pause;
    const nativePaused = Object.getOwnPropertyDescriptor(media, 'paused').get;
    // parowdee plays its music through <audio> (+ createMediaElementSource). logged here, decoded into the offline mix
    const audioElements = new Map();
    const openPlay = el => {
      const plays = audioElements.get(el);
      if (!plays) return null;
      const last = plays[plays.length - 1];
      if (last.stopAt != null) return null;
      return last;
    };
    const stopAudioElement = (el, event) => {
      const play = openPlay(el);
      if (!play) return;
      play.stopAt = now();
      unschedule(play.endTimer);
      el.dispatchEvent(new Event(event));
    };
    const playAudioElement = el => {
      if (openPlay(el)) return;
      if (!audioElements.has(el)) audioElements.set(el, []);
      let volume = el.volume;
      if (el.muted) volume = 0;
      const play = { at: now(), offset: el.currentTime || 0, src: el.currentSrc || el.src, loop: el.loop, volume, stopAt: null, endTimer: 0 };
      audioElements.get(el).push(play);
      el.dispatchEvent(new Event('play'));
      el.dispatchEvent(new Event('playing'));
      if (el.loop) return;
      if (el.duration > 0) play.endTimer = schedule(() => stopAudioElement(el, 'ended'), (el.duration - play.offset) * 1000, [], 0);
    };
    media.play = function () {
      if (this instanceof HTMLAudioElement) {
        playAudioElement(this);
        return Promise.resolve();
      }
      const rate = this.playbackRate || 1;
      videos.set(this, { startedAt: now() - this.currentTime * 1000 / rate, playing: true });
      this.dispatchEvent(new Event('play'));
      this.dispatchEvent(new Event('playing'));
      return Promise.resolve();
    };
    media.pause = function () {
      if (this instanceof HTMLAudioElement) {
        stopAudioElement(this, 'pause');
        return;
      }
      const video = videos.get(this);
      if (video?.playing) {
        video.playing = false;
        this.dispatchEvent(new Event('pause'));
      }
      return nativePause.call(this);
    };
    Object.defineProperty(media, 'paused', {
      configurable: true,
      get() {
        if (videos.get(this)?.playing) return false;
        if (openPlay(this)) return false;
        return nativePaused.call(this);
      },
    });
    const seekTo = (el, secs) => new Promise(done => {
      if (el.readyState < 1) return done();
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        el.removeEventListener('seeked', finish);
        done();
      };
      el.addEventListener('seeked', finish);
      // a stuck decoder never fires seeked
      clean.setTimeout(finish, 300);
      el.currentTime = secs;
    });
    const syncVideos = async () => {
      for (const [el, video] of videos) {
        if (!video.playing) continue;
        let secs = (vNow - video.startedAt) / 1000 * (el.playbackRate || 1);
        const length = el.duration;
        if (length > 0 && secs >= length) {
          if (el.loop) secs %= length;
          else {
            video.playing = false;
            await seekTo(el, Math.max(0, length - 0.001));
            el.dispatchEvent(new Event('ended'));
            continue;
          }
        }
        if (Math.abs(el.currentTime - secs) > 0.0005) await seekTo(el, secs);
      }
    };

    return {
      now, schedule, unschedule, toVirtual, syncVideos, audioLog, videos, audioElements, blocked,
      get vNow() { return vNow },
      lock() {
        if (locked) return;
        vNow = clean.now();
        dateOffset = clean.date() - vNow;
        locked = true;
        for (const timer of timers.values()) {
          if (timer.native) clean.clearTimeout(timer.native);
          timer.native = 0;
        }
        if (rafPump) clean.clearTimeout(rafPump);
        rafPump = 0;
      },
      async advance(to) {
        for (let i = 0; i < 1000; i++) {
          let next = null;
          for (const timer of timers.values()) {
            if (timer.due > to) continue;
            if (!next || timer.due < next.due) next = timer;
          }
          if (!next) break;
          if (next.due > vNow) vNow = next.due;
          runTimer(next);
          await tick();
          if (i === 999) warnOnce('timer-flood', '1000 timer callbacks in one frame, moving on');
        }
        if (to > vNow) vNow = to;
      },
      async frame() {
        flushRaf(vNow);
        await tick();
      },
    };
  }

  async function renderAudio(fromV, toV, onProgress) {
    const sampleRate = 48000;
    const length = Math.max(1, Math.ceil((toV - fromV) / 1000 * sampleRate));
    const offline = new OfflineAudioContext(2, length, sampleRate);
    const { audioLog } = clock;
    const secsAt = vTime => (vTime - fromV) / 1000;

    // analyser + unknown types = passthrough
    const build = entry => {
      if (entry.type === 'AudioDestinationNode') return offline.destination;
      if (entry.type === 'AudioBufferSourceNode') return new AudioBufferSourceNode(offline);
      if (entry.type === 'DynamicsCompressorNode') return new DynamicsCompressorNode(offline);
      if (entry.type === 'BiquadFilterNode') return new BiquadFilterNode(offline, { type: entry.node.type });
      return new GainNode(offline);
    };
    const used = new Set();
    for (const edge of audioLog.edges) {
      used.add(edge.from);
      used.add(edge.to);
    }
    for (const entry of audioLog.entries.values()) {
      if (entry.start) used.add(entry);
    }
    const rebuilt = new Map();
    for (const entry of used) rebuilt.set(entry, build(entry));

    let opCount = 0;
    for (const entry of used) {
      const node = rebuilt.get(entry);
      if (node === offline.destination) continue;
      const ctxSecs = secs => secsAt(clock.toVirtual(entry.ctx, secs));
      for (const [key, liveParam] of Object.entries(entry.params)) {
        const param = node[key];
        if (!(param instanceof AudioParam)) continue;
        let initial = entry.initial[key];
        for (const op of audioLog.paramOps.get(liveParam) || []) {
          opCount++;
          const [value, time, timeConstant] = op.args;
          if (op.kind === 'cancelScheduledValues') {
            param.cancelScheduledValues(Math.max(0, ctxSecs(value)));
            continue;
          }
          let at;
          if (op.kind === 'set') at = secsAt(op.at);
          else at = ctxSecs(time);
          // pre-first-frame ops = starting value
          if (at <= 0) {
            initial = value;
            continue;
          }
          if (op.kind === 'setTargetAtTime') param.setTargetAtTime(value, at, timeConstant);
          else if (op.kind === 'linearRampToValueAtTime') param.linearRampToValueAtTime(value, at);
          else param.setValueAtTime(value, at);
        }
        if (isFinite(initial)) param.setValueAtTime(initial, 0);
      }
    }
    for (const edge of audioLog.edges) {
      // regent only wires output 0 -> input 0
      if (edge.output || edge.input) {
        warnOnce('edge-index', 'audio edge on output/input > 0 skipped');
        continue;
      }
      rebuilt.get(edge.from).connect(rebuilt.get(edge.to));
    }

    let startCount = 0;
    for (const entry of used) {
      const start = entry.start;
      if (!start?.buffer) continue;
      let stopAt = null;
      if (entry.stopAt != null) stopAt = secsAt(entry.stopAt);
      if (stopAt != null && stopAt <= 0) continue;
      const node = rebuilt.get(entry);
      node.buffer = start.buffer;
      node.loop = start.loop;
      node.loopStart = start.loopStart;
      node.loopEnd = start.loopEnd;
      let at = secsAt(start.at);
      let offset = start.offset;
      let duration = start.duration;
      // started before the first frame
      if (at < 0) {
        const skip = -at * Math.abs(entry.initial.playbackRate || 1);
        offset += skip;
        at = 0;
        if (duration != null) {
          duration -= skip;
          if (duration <= 0) continue;
        }
        if (start.loop) {
          const loopEnd = start.loopEnd > start.loopStart ? start.loopEnd : start.buffer.duration;
          if (offset > loopEnd) offset = start.loopStart + (offset - start.loopStart) % (loopEnd - start.loopStart);
        } else if (offset >= start.buffer.duration) continue;
      }
      if (duration != null) node.start(at, offset, duration);
      else node.start(at, offset);
      if (stopAt != null) node.stop(stopAt);
      startCount++;
    }
    // <audio> plays: decode the file, feed its MediaElementSource if it had one, else straight out
    const elementInputs = new Map();
    for (const entry of used) {
      if (entry.type === 'MediaElementAudioSourceNode') elementInputs.set(entry.node.mediaElement, rebuilt.get(entry));
    }
    const decoded = new Map();
    for (const [el, plays] of clock.audioElements) {
      for (const play of plays) {
        let stopAt = null;
        if (play.stopAt != null) stopAt = secsAt(play.stopAt);
        if (stopAt != null && stopAt <= 0) continue;
        if (!decoded.has(play.src)) {
          // blob srcs can be revoked by now
          try {
            const data = await (await fetch(play.src)).arrayBuffer();
            decoded.set(play.src, await offline.decodeAudioData(data));
          } catch (err) {
            warn('<audio> decode failed', play.src.slice(0, 80), err.message);
            decoded.set(play.src, null);
          }
        }
        const buffer = decoded.get(play.src);
        if (!buffer) continue;
        let at = secsAt(play.at);
        let offset = play.offset;
        if (at < 0) {
          offset -= at;
          at = 0;
        }
        if (play.loop) offset %= buffer.duration;
        else if (offset >= buffer.duration) continue;
        const node = new AudioBufferSourceNode(offline, { buffer, loop: play.loop });
        const gain = new GainNode(offline, { gain: play.volume });
        node.connect(gain);
        gain.connect(elementInputs.get(el) || offline.destination);
        node.start(at, offset);
        if (stopAt != null) node.stop(stopAt);
        startCount++;
      }
    }
    const totalSecs = length / sampleRate;
    log('audio rebuild', { nodes: used.size, edges: audioLog.edges.length, starts: startCount, ops: opCount, secs: +totalSecs.toFixed(2) });
    // suspend every 10s so the stake side watchdog sees progress
    for (let secs = 10; secs < totalSecs - 1; secs += 10) {
      const quantum = Math.round(secs * sampleRate / 128) * 128 / sampleRate;
      offline.suspend(quantum).then(() => {
        onProgress(secs);
        offline.resume();
      });
    }
    return offline.startRendering();
  }

  // ----- mp4 writer: h264 + aac/opus, moov first (mp4-muxer deprecated, privacy badger blocked its @require)
  const u8 = num => new Uint8Array([num & 255]);
  const u16 = num => new Uint8Array([num >>> 8 & 255, num & 255]);
  const u24 = num => new Uint8Array([num >>> 16 & 255, num >>> 8 & 255, num & 255]);
  const u32 = num => new Uint8Array([num >>> 24 & 255, num >>> 16 & 255, num >>> 8 & 255, num & 255]);
  const ascii = text => new TextEncoder().encode(text);
  const zeros = count => new Uint8Array(count);
  const joinBytes = parts => {
    let length = 0;
    for (const part of parts) length += part.length;
    const res = new Uint8Array(length);
    let at = 0;
    for (const part of parts) {
      res.set(part, at);
      at += part.length;
    }
    return res;
  };
  const box = (type, ...parts) => {
    const body = joinBytes(parts.flat(Infinity));
    return joinBytes([u32(body.length + 8), ascii(type), body]);
  };
  const fullBox = (type, version, flags, ...parts) => box(type, u8(version), u24(flags), ...parts);
  const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].map(u32);

  function mp4Writer(video, audio) {
    const videoTrack = { id: 1, handler: 'vide', timescale: 90000, samples: [], description: null, ...video };
    const tracks = [videoTrack];
    let audioTrack = null;
    if (audio) {
      audioTrack = { id: 2, handler: 'soun', timescale: audio.sampleRate, samples: [], description: null, ...audio };
      tracks.push(audioTrack);
    }

    const addSample = (track, chunk, chunkMeta) => {
      const description = chunkMeta?.decoderConfig?.description;
      if (description && !track.description) {
        let raw = description;
        if (ArrayBuffer.isView(raw)) raw = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
        track.description = new Uint8Array(raw.slice(0));
      }
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      track.samples.push({ data, pts: chunk.timestamp, duration: chunk.duration || 0, key: chunk.type === 'key' });
    };

    // dts = sorted pts minus shift, ctts + edit list for b-frames (chrome usually sends none)
    const timing = track => {
      const toTicks = us => Math.round(us * track.timescale / 1e6);
      const first = Math.min(...track.samples.map(sample => sample.pts));
      const pts = track.samples.map(sample => toTicks(sample.pts - first));
      const dts = [...pts].sort((a, b) => a - b);
      const durations = [];
      for (let i = 0; i < dts.length; i++) {
        if (i + 1 < dts.length) durations.push(dts[i + 1] - dts[i]);
        else if (track.samples[i].duration) durations.push(toTicks(track.samples[i].duration));
        else durations.push(durations[i - 1] || 1);
      }
      let shift = 0;
      for (let i = 0; i < dts.length; i++) shift = Math.max(shift, dts[i] - pts[i]);
      const offsets = pts.map((value, i) => value - (dts[i] - shift));
      let total = 0;
      for (const duration of durations) total += duration;
      return { durations, offsets, total, shift };
    };

    const sampleEntry = track => {
      if (track.handler === 'vide') {
        return box('avc1', zeros(6), u16(1), zeros(16), u16(track.width), u16(track.height),
          u32(0x480000), u32(0x480000), u32(0), u16(1), zeros(32), u16(0x18), u16(0xffff),
          box('avcC', track.description));
      }
      if (track.codec === 'opus') {
        // OpusHead pre-skip at byte 10
        let preSkip = 312;
        if (track.description?.length >= 19) preSkip = track.description[10] | track.description[11] << 8;
        return box('Opus', zeros(6), u16(1), zeros(8), u16(track.channels), u16(16), zeros(4), u32(track.sampleRate * 65536),
          box('dOps', u8(0), u8(track.channels), u16(preSkip), u32(track.sampleRate), u16(0), u8(0)));
      }
      const config = track.description;
      const decoderSpecific = joinBytes([u8(5), u8(config.length), config]);
      const decoderConfig = joinBytes([u8(4), u8(13 + decoderSpecific.length), u8(0x40), u8(0x15), u24(0), u32(192000), u32(192000), decoderSpecific]);
      const esDescriptor = joinBytes([u8(3), u8(3 + decoderConfig.length + 3), u16(track.id), u8(0), decoderConfig, u8(6), u8(1), u8(2)]);
      return box('mp4a', zeros(6), u16(1), zeros(8), u16(track.channels), u16(16), zeros(4), u32(track.sampleRate * 65536),
        fullBox('esds', 0, 0, esDescriptor));
    };

    const sampleTable = (track, times, chunkOffset) => {
      const timeRuns = [];
      for (const duration of times.durations) {
        const last = timeRuns[timeRuns.length - 1];
        if (last && last[1] === duration) last[0]++;
        else timeRuns.push([1, duration]);
      }
      const parts = [
        fullBox('stsd', 0, 0, u32(1), sampleEntry(track)),
        fullBox('stts', 0, 0, u32(timeRuns.length), timeRuns.map(run => [u32(run[0]), u32(run[1])])),
      ];
      if (times.offsets.some(offset => offset !== 0)) {
        parts.push(fullBox('ctts', 0, 0, u32(times.offsets.length), times.offsets.map(offset => [u32(1), u32(offset)])));
      }
      if (track.handler === 'vide') {
        const keys = [];
        track.samples.forEach((sample, i) => {
          if (sample.key) keys.push(i + 1);
        });
        if (keys.length < track.samples.length) parts.push(fullBox('stss', 0, 0, u32(keys.length), keys.map(u32)));
      }
      parts.push(fullBox('stsc', 0, 0, u32(1), u32(1), u32(track.samples.length), u32(1)));
      parts.push(fullBox('stsz', 0, 0, u32(0), u32(track.samples.length), track.samples.map(sample => u32(sample.data.length))));
      parts.push(fullBox('stco', 0, 0, u32(1), u32(chunkOffset)));
      return box('stbl', ...parts);
    };

    const trackBox = (track, times, chunkOffset) => {
      const movieDuration = Math.round(times.total * 1000 / track.timescale);
      const isVideo = track.handler === 'vide';
      let mediaHeader = fullBox('smhd', 0, 0, u16(0), u16(0));
      if (isVideo) mediaHeader = fullBox('vmhd', 0, 1, zeros(8));
      const editList = [];
      if (times.shift) editList.push(box('edts', fullBox('elst', 0, 0, u32(1), u32(movieDuration), u32(times.shift), u16(1), u16(0))));
      return box('trak',
        fullBox('tkhd', 0, 3, u32(0), u32(0), u32(track.id), u32(0), u32(movieDuration), zeros(8), u16(0), u16(0),
          u16(isVideo ? 0 : 0x100), u16(0), MATRIX, u32((track.width || 0) * 65536), u32((track.height || 0) * 65536)),
        ...editList,
        box('mdia',
          fullBox('mdhd', 0, 0, u32(0), u32(0), u32(track.timescale), u32(times.total), u16(0x55c4), u16(0)),
          fullBox('hdlr', 0, 0, u32(0), ascii(track.handler), zeros(12), ascii(isVideo ? 'VideoHandler\0' : 'SoundHandler\0')),
          box('minf', mediaHeader, box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1))), sampleTable(track, times, chunkOffset))));
    };

    return {
      addVideoChunk: (chunk, chunkMeta) => addSample(videoTrack, chunk, chunkMeta),
      addAudioChunk: (chunk, chunkMeta) => addSample(audioTrack, chunk, chunkMeta),
      finalize() {
        const live = tracks.filter(track => track.samples.length);
        if (!videoTrack.description) throw new Error('h264 encoder gave no avcC description');
        const allTimes = live.map(timing);
        const ftyp = box('ftyp', ascii('isom'), u32(512), ascii('isom'), ascii('iso2'), ascii('avc1'), ascii('mp41'));
        let movieDuration = 0;
        live.forEach((track, i) => {
          movieDuration = Math.max(movieDuration, Math.round(allTimes[i].total * 1000 / track.timescale));
        });
        // moov twice: measure, then real offsets
        const buildMoov = base => {
          let offset = base;
          const traks = live.map((track, i) => {
            const res = trackBox(track, allTimes[i], offset);
            for (const sample of track.samples) offset += sample.data.length;
            return res;
          });
          return box('moov',
            fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(movieDuration), u32(0x10000), u16(0x100), zeros(10), MATRIX, zeros(24), u32(live.length + 1)),
            ...traks);
        };
        const probeSize = buildMoov(0).length;
        const moov = buildMoov(ftyp.length + probeSize + 8);
        let mdatSize = 8;
        for (const track of live) {
          for (const sample of track.samples) mdatSize += sample.data.length;
        }
        const out = new Uint8Array(ftyp.length + moov.length + mdatSize);
        out.set(ftyp, 0);
        out.set(moov, ftyp.length);
        let at = ftyp.length + moov.length;
        out.set(u32(mdatSize), at);
        out.set(ascii('mdat'), at + 4);
        at += 8;
        for (const track of live) {
          for (const sample of track.samples) {
            out.set(sample.data, at);
            at += sample.data.length;
          }
        }
        return out.buffer;
      },
    };
  }

  // High for desktop/iOS, Baseline for older android encoders
  async function pickVideoCodec(width, height, fps, bitrate) {
    for (const codec of ['avc1.640033', 'avc1.42e033']) {
      const config = { codec, width, height, bitrate, framerate: fps, avc: { format: 'avc' } };
      const res = await VideoEncoder.isConfigSupported(config);
      if (res.supported) return config;
    }
    return null;
  }

  // chromium on linux has no AAC encoder
  async function pickAudioCodec() {
    if (!window.AudioEncoder) return null;
    for (const codec of ['mp4a.40.2', 'opus']) {
      const config = { codec, sampleRate: 48000, numberOfChannels: 2, bitrate: 192000 };
      const res = await AudioEncoder.isConfigSupported(config);
      if (res.supported) return config;
    }
    return null;
  }

  async function encodeAudio(buffer, config, muxer, onProgress) {
    let failure = null;
    const encoder = new AudioEncoder({ output: (chunk, chunkMeta) => muxer.addAudioChunk(chunk, chunkMeta), error: err => { failure = err } });
    encoder.configure(config);
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    const block = 4800;
    for (let i = 0; i < buffer.length; i += block) {
      const count = Math.min(block, buffer.length - i);
      const tmp = new Float32Array(count * 2);
      tmp.set(left.subarray(i, i + count), 0);
      tmp.set(right.subarray(i, i + count), count);
      const data = new AudioData({ format: 'f32-planar', sampleRate: buffer.sampleRate, numberOfFrames: count, numberOfChannels: 2, timestamp: Math.round(i / buffer.sampleRate * 1e6), data: tmp });
      encoder.encode(data);
      data.close();
      if (failure) throw failure;
      if (encoder.encodeQueueSize > 24) await sleep(2);
      if (i % (block * 100) === 0) onProgress(i / buffer.sampleRate);
    }
    await encoder.flush();
    encoder.close();
    if (failure) throw failure;
  }

  const limitPeak = buffer => {
    let peak = 0;
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const samples = buffer.getChannelData(channel);
      for (let i = 0; i < samples.length; i++) {
        const level = Math.abs(samples[i]);
        if (level > peak) peak = level;
      }
    }
    if (peak <= 0.98) return;
    const gain = 0.98 / peak;
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const samples = buffer.getChannelData(channel);
      for (let i = 0; i < samples.length; i++) samples[i] *= gain;
    }
    log('audio peak', peak.toFixed(3), '-> scaled down');
  };

  async function renderInBackground() {
    const inFrame = window.parent !== window;
    const post = (type, data, transfer) => {
      if (!inFrame) return;
      window.parent.postMessage({ type, job: settings.job, ...data }, settings.origin || '*', transfer || []);
    };
    let lastBeat = 0;
    const beat = (phase, secs, note) => {
      if (clean.now() - lastBeat < 3000) return;
      lastBeat = clean.now();
      post('zrec:prog', { phase, secs, note });
    };
    const beatNow = (phase, secs) => {
      lastBeat = clean.now();
      post('zrec:prog', { phase, secs });
    };
    window.addEventListener('message', e => {
      if (e.source !== window.parent) return;
      if (e.data?.type !== 'zrec:stop') return;
      state.stopAsked = true;
      log('stop requested');
    });
    post('zrec:hello', {});
    try {
      await renderRound(beat, beatNow, post);
    } catch (err) {
      state.on = false;
      console.error(TAG, 'render failed', err);
      post('zrec:err', { msg: err.message });
    }
  }

  async function renderRound(beat, beatNow, post) {
    if (!window.VideoEncoder) throw new Error('this browser has no WebCodecs video encoder');
    state.phase = 'load';
    await domReady();
    for (let i = 0; !gameReady(); i++) {
      if (state.stopAsked) throw new Error('cancelled');
      const canvases = document.querySelectorAll('canvas').length;
      if (i > 900) throw new Error(`replay never got ready in 90s (${canvases} canvases)`);
      beat('load', 0, `waiting for the game canvas (${canvases} canvases)`);
      await sleep(100);
    }
    // canvas exists before the game draws
    for (let i = 0; !canvasHasPixels(); i++) {
      if (i === 300) {
        warn('game canvas still blank after 30s, rendering anyway', gameCanvas().width + 'x' + gameCanvas().height, document.querySelectorAll('canvas').length + ' canvases');
        break;
      }
      beat('load', 0, 'waiting for the game to draw');
      await sleep(100);
    }
    if (!isTerminal) {
      // titan + parowdee: canvas "CLICK TO CONTINUE" splash in front of the card, tap it before recording
      let seen = null;
      let seenAt = 0;
      let splashTaps = 0;
      let splashTapAt = clean.now();
      for (let i = 0; i < 150; i++) {
        const button = findReplayButton();
        if (button !== seen) {
          seen = button;
          seenAt = clean.now();
        }
        if (button && clean.now() - seenAt > 500) break;
        let tapSplash = !button;
        if (splashTaps >= 4) tapSplash = false;
        if (clean.now() - splashTapAt < 2500) tapSplash = false;
        if (tapSplash) {
          splashTaps++;
          splashTapAt = clean.now();
          log('no replay card yet, tapping the splash', splashTaps);
          tapCanvas();
        }
        beat('load', 0, 'waiting for START REPLAY');
        await sleep(100);
      }
      if (!seen) warn('no START REPLAY after 15s, will keep looking and tap the canvas if nothing plays');
    }
    await sleep(300);

    state.phase = 'setup';
    const width = settings.width & ~1;
    const height = settings.height & ~1;
    const fps = settings.fps;
    const frameMs = 1000 / fps;
    const videoConfig = await pickVideoCodec(width, height, fps, settings.mbps * 1e6 | 0);
    if (!videoConfig) throw new Error(`no h264 encoder for ${width}x${height}@${fps}`);
    const audioConfig = await pickAudioCodec();
    if (!audioConfig) warn('no audio encoder, video only');
    let audioTrack = null;
    if (audioConfig) audioTrack = { codec: audioConfig.codec === 'opus' ? 'opus' : 'aac', channels: 2, sampleRate: 48000 };
    const muxer = mp4Writer({ width, height }, audioTrack);

    // hold chunks 30s so the quiet tail can be dropped
    let videoFailure = null;
    const pending = [];
    const flushPending = untilUs => {
      while (pending.length && pending[0].chunk.timestamp < untilUs) {
        const { chunk, chunkMeta } = pending.shift();
        muxer.addVideoChunk(chunk, chunkMeta);
      }
    };
    const encoder = new VideoEncoder({ output: (chunk, chunkMeta) => pending.push({ chunk, chunkMeta }), error: err => { videoFailure = err } });
    encoder.configure(videoConfig);
    let waitDequeue = () => sleep(4);
    if ('ondequeue' in encoder) waitDequeue = () => new Promise(done => encoder.addEventListener('dequeue', done, { once: true }));

    state.comp = document.createElement('canvas');
    state.comp.width = width;
    state.comp.height = height;
    state.compCtx = state.comp.getContext('2d', { alpha: false });

    clock.lock();
    state.phase = 'video';
    state.on = true;
    const start = clock.vNow;
    const audio = clock.audioLog;
    const markDone = (why, at) => {
      if (state.doneAt != null) return;
      state.doneAt = at ?? clock.vNow;
      state.why = why;
      log('round done @', ((state.doneAt - start) / 1000).toFixed(2), why);
    };
    if (isTerminal) watchModal(() => markDone('modal back'));

    let roundStart = null;
    let clickedLabel = null;
    let clickedAt = 0;
    let presses = 0;
    const pressReplay = button => {
      clickedLabel = labelOf(button);
      clickedAt = clock.vNow;
      roundStart = clock.vNow;
      presses++;
      pressButton(button);
      log('clicked', clickedLabel, presses, '@', ((clock.vNow - start) / 1000).toFixed(1));
    };
    const kick = () => {
      roundStart = clock.vNow;
      audio.armed = true;
      const button = findReplayButton();
      if (!button) return warn('no replay button yet, watching for it and tapping the canvas if nothing plays');
      pressReplay(button);
    };
    clock.schedule(kick, PRE_CLICK_MS, [], 0);

    // motion: 48x27 diff every 250ms
    const motion = { thumb: null, thumbCtx: null, prev: null, sampledAt: -1e9, busyAt: 0 };
    const sampleMotion = () => {
      if (clock.vNow - motion.sampledAt < 250) return;
      motion.sampledAt = clock.vNow;
      if (!motion.thumb) {
        motion.thumb = document.createElement('canvas');
        motion.thumb.width = 48;
        motion.thumb.height = 27;
        motion.thumbCtx = motion.thumb.getContext('2d', { willReadFrequently: true });
      }
      motion.thumbCtx.drawImage(state.comp, 0, 0, 48, 27);
      const pixels = motion.thumbCtx.getImageData(0, 0, 48, 27).data;
      if (motion.prev) {
        let diff = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          diff += Math.abs(pixels[i] - motion.prev[i]) + Math.abs(pixels[i + 1] - motion.prev[i + 1]) + Math.abs(pixels[i + 2] - motion.prev[i + 2]);
        }
        if (diff / (48 * 27 * 3) > MOTION) motion.busyAt = clock.vNow;
      }
      motion.prev = pixels;
    };
    const somethingHappened = () => {
      if (audio.sounds > 0) return true;
      return motion.busyAt > clickedAt + 300;
    };

    // quiet: no new sound + still screen, tap twice then end
    const quiet = { lastActivity: -1, taps: 0, total: 0, tappedAt: 0 };
    const checkQuiet = () => {
      let lastActivity = roundStart;
      if (audio.sounds && audio.lastSound > lastActivity) lastActivity = audio.lastSound;
      const idle = clock.vNow - lastActivity;
      const still = clock.vNow - motion.busyAt;
      if (lastActivity !== quiet.lastActivity) {
        quiet.lastActivity = lastActivity;
        quiet.taps = 0;
      }
      if (quiet.taps > 0 && clock.vNow - quiet.tappedAt <= 2500) return;
      // pineapple YOU HAVE WON bobs (6-16 diff), long silence taps through it
      let settled = still > 800;
      if (idle > MOVING_TAP_MS) settled = true;
      if (!settled) return;
      if (quiet.taps < 2) {
        if (quiet.total >= 24) return;
        let tapAfter = 2500;
        if (audio.sounds) tapAfter = TAP_IDLE_MS;
        if (quiet.taps === 1) tapAfter += 2500;
        if (idle <= tapAfter) return;
        quiet.taps++;
        quiet.total++;
        quiet.tappedAt = clock.vNow;
        log(audio.sounds ? 'quiet, tapping' : 'nothing playing, tapping', quiet.taps, '@', ((clock.vNow - start) / 1000).toFixed(1));
        tapCanvas();
        return;
      }
      if (idle <= IDLE_MS) return;
      if (still <= 2000) return;
      if (audio.sounds) return markDone('went quiet', Math.max(lastActivity, motion.busyAt));
      state.empty = true;
      markDone('nothing played');
    };

    let buttonGone = false;
    let buttonBackAt = null;
    const watchRound = frameNo => {
      sampleMotion();
      if (state.doneAt != null) return;
      if (frameNo % 5 !== 0) {
        if (roundStart != null && frameNo % 3 === 0) checkQuiet();
        return;
      }
      // splash hid the card at kick time
      if (!clickedLabel && roundStart != null) {
        const button = findReplayButton();
        if (button) pressReplay(button);
      }
      if (clickedLabel) {
        const button = findReplayButton();
        if (!button || labelOf(button) !== clickedLabel) {
          if (somethingHappened()) buttonGone = true;
          buttonBackAt = null;
        } else if (!buttonGone) {
          // titan drops an early press
          let ignored = clock.vNow - clickedAt > 1500;
          if (audio.lastSound > clickedAt) ignored = false;
          if (motion.busyAt > clickedAt + 300) ignored = false;
          if (ignored && presses < 5) pressReplay(button);
        } else {
          // card flickers during the end fade
          if (buttonBackAt == null) buttonBackAt = clock.vNow;
          else if (clock.vNow - buttonBackAt > 500) return markDone('replay button back', buttonBackAt);
        }
      }
      if (roundStart != null && frameNo % 3 === 0) checkQuiet();
    };

    const source = gameCanvas();
    let audioName = 'no-audio';
    if (audioConfig) audioName = audioConfig.codec;
    let sourceKind = 'not webgl';
    if (glCanvases.has(source)) sourceKind = 'webgl';
    log('bg render', videoConfig.codec, audioName, `${width}x${height}@${fps}`, 'src', `canvas#${source.id} ${source.width}x${source.height}`, sourceKind);
    const maxFrames = Math.ceil(settings.maxSecs * fps);
    let frameNo = 0;
    for (;;) {
      await clock.advance(start + frameNo * frameMs);
      await clock.syncVideos();
      await clock.frame();
      if (!paint()) throw new Error('game canvas vanished');
      const frame = new VideoFrame(state.comp, { timestamp: Math.round(frameNo * 1e6 / fps), duration: Math.round(1e6 / fps) });
      encoder.encode(frame, { keyFrame: frameNo % (fps * 2) === 0 });
      frame.close();
      if (videoFailure) throw videoFailure;
      while (encoder.encodeQueueSize > 6) await waitDequeue();
      frameNo++;
      state.frameNo = frameNo;
      if (frameNo % fps === 0) flushPending((frameNo / fps - 30) * 1e6);
      if (!isTerminal) watchRound(frameNo);
      beat('video', frameNo / fps);
      if (state.doneAt != null && clock.vNow >= state.doneAt + TAIL_MS) break;
      if (state.stopAsked) {
        log('stopped by user @', (frameNo / fps).toFixed(1));
        break;
      }
      if (frameNo >= maxFrames) {
        warn('hit max length');
        break;
      }
    }
    await encoder.flush();
    encoder.close();
    state.on = false;

    let endV = start + frameNo * frameMs;
    if (state.doneAt != null) endV = Math.min(endV, Math.max(start + frameMs, state.doneAt + TAIL_MS));
    flushPending((endV - start) * 1000 + 1);
    pending.length = 0;
    const framesOut = Math.min(frameNo, Math.ceil((endV - start) / frameMs));
    if (framesOut < frameNo) log('trimmed quiet tail', ((frameNo - framesOut) / fps).toFixed(1) + 's');

    if (audioConfig) {
      state.phase = 'audio';
      beatNow('audio', 0);
      const buffer = await renderAudio(start, endV, secs => beatNow('audio', secs));
      limitPeak(buffer);
      await encodeAudio(buffer, audioConfig, muxer, secs => beat('audio', secs));
    }

    state.phase = 'mux';
    beatNow('mux', framesOut / fps);
    const out = muxer.finalize();
    const name = fileName('mp4');
    let how = 'max';
    if (state.empty) how = 'empty';
    else if (state.doneAt != null) how = 'end';
    else if (state.stopAsked) how = 'stop';
    log('bg done', name, (out.byteLength / 1048576).toFixed(1) + 'MB', framesOut + ' frames', how, state.why);
    if (window.parent === window) {
      download(new Blob([out], { type: 'video/mp4' }), name);
      return;
    }
    // blob goes across as a handle. edge threw "ArrayBuffer size exceeds the supported range" posting the full regent mp4 as a buffer
    post('zrec:done', { name, file: new Blob([out], { type: 'video/mp4' }), secs: framesOut / fps, vcodec: videoConfig.codec, acodec: audioConfig ? audioConfig.codec : null, how, why: state.why, blocked: [...clock.blocked] });
  }


  // ----- live: MediaRecorder in the popup / Stake's own replay frame -----
  // tap every context's destination into the recorder mix
  function liveTap() {
    const taps = new Map();
    const nativeConnect = AudioNode.prototype.connect;
    const nativeDisconnect = AudioNode.prototype.disconnect;
    const tapFor = ctx => {
      if (!(ctx instanceof AudioContext)) return null;
      let tap = taps.get(ctx);
      if (tap) return tap;
      tap = ctx.createMediaStreamDestination();
      taps.set(ctx, tap);
      log('audio tap', ctx.sampleRate, ctx.state);
      if (taps.onTap) taps.onTap(ctx, tap);
      return tap;
    };
    AudioNode.prototype.connect = function (target, output) {
      const res = nativeConnect.apply(this, arguments);
      if (target instanceof AudioDestinationNode) {
        const tap = tapFor(this.context);
        if (tap) nativeConnect.call(this, tap, output || 0);
      }
      return res;
    };
    AudioNode.prototype.disconnect = function (target) {
      if (target instanceof AudioDestinationNode) {
        const tap = taps.get(this.context);
        if (tap) nativeDisconnect.call(this, tap);
      }
      return nativeDisconnect.apply(this, arguments);
    };
    taps.nativeConnect = nativeConnect;
    return taps;
  }

  function recordLive() {
    // chrome/edge win+mac | chrome linux/android (no AAC recorder, bare video/mp4 gives vp9 there) | safari | firefox android
    const MIME_TYPES = ['video/mp4;codecs=avc1.640032,mp4a.40.2', 'video/mp4;codecs=avc1,opus', 'video/mp4', 'video/webm;codecs=vp8,opus'];

    const plugTap = (ctx, tap) => {
      if (!state.mixer) return;
      taps.nativeConnect.call(state.mixer.createMediaStreamSource(tap.stream), state.mixerOut);
      // autoplay policy: stays suspended until the page gets a gesture
      if (ctx.state === 'suspended') ctx.resume().catch(err => warn('resume', err.message));
    };
    taps.onTap = plugTap;

    const draw = stamp => {
      state.raf = requestAnimationFrame(draw);
      const step = 1000 / settings.fps;
      if (stamp < state.nextDraw) return;
      state.nextDraw = Math.max(state.nextDraw + step, stamp - step);
      paint();
      ui.tick(performance.now() - state.recStart);
    };

    const fail = msg => {
      console.error(TAG, msg);
      ui.set('err', msg);
    };

    const start = async () => {
      if (state.recorder) return;
      if (!window.MediaRecorder) return fail('MediaRecorder not available');
      if (!gameCanvas()) return fail('game canvas not found yet');
      const mime = MIME_TYPES.find(type => MediaRecorder.isTypeSupported(type));
      if (!mime) return fail('no supported recording format');

      state.comp = document.createElement('canvas');
      state.comp.width = settings.width & ~1;
      state.comp.height = settings.height & ~1;
      state.compCtx = state.comp.getContext('2d', { alpha: false });
      state.mixer = new AudioContext();
      state.mixerOut = state.mixer.createMediaStreamDestination();
      for (const [ctx, tap] of taps) plugTap(ctx, tap);
      if (!taps.size) warn('no audio taps yet, game audio may be missing');

      const stream = new MediaStream([...state.comp.captureStream(settings.fps).getVideoTracks(), ...state.mixerOut.stream.getAudioTracks()]);
      state.chunks = [];
      const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: settings.mbps * 1e6 | 0, audioBitsPerSecond: 192000 });
      state.recorder = recorder;
      recorder.ondataavailable = e => {
        if (e.data.size) state.chunks.push(e.data);
      };
      recorder.onerror = e => {
        fail('recorder error: ' + (e.error ? e.error.message : 'unknown'));
        stop('rec-err');
      };
      recorder.onstop = save;

      state.nextDraw = 0;
      state.recStart = performance.now();
      state.on = true;
      state.raf = requestAnimationFrame(draw);
      recorder.start(1000);
      log('rec', mime, `${state.comp.width}x${state.comp.height}@${settings.fps}`, 'src', gameCanvas().width + 'x' + gameCanvas().height, 'taps', taps.size);
      ui.set('rec', `REC ${state.comp.height}p${settings.fps} ${mime.includes('mp4') ? 'mp4' : 'webm'}`);
      state.maxTimer = setTimeout(() => stop('max'), settings.maxSecs * 1000);

      if (!isTerminal) return;
      await sleep(PRE_CLICK_MS);
      state.modalObserver = watchModal(() => {
        ui.set('rec', 'round done, tail…');
        setTimeout(() => stop('done'), TAIL_MS);
      });
      const button = document.querySelector(TERMINAL.play);
      if (button) button.click();
      else ui.set('rec', 'REC · hit Replay in the game');
    };

    const stop = why => {
      clearTimeout(state.maxTimer);
      if (state.modalObserver) {
        state.modalObserver.disconnect();
        state.modalObserver = null;
      }
      if (!state.recorder) return;
      log('stop', why);
      if (state.recorder.state !== 'inactive') state.recorder.stop();
    };

    const save = () => {
      let type = state.recorder.mimeType;
      if (!type) type = state.chunks[0]?.type || 'video/webm';
      cancelAnimationFrame(state.raf);
      state.mixer.close();
      state.recorder = null;
      state.mixer = null;
      state.on = false;
      if (!state.chunks.length) return fail('recorder produced no data');
      const blob = new Blob(state.chunks, { type });
      state.chunks = [];
      if (state.lastUrl) URL.revokeObjectURL(state.lastUrl);
      const name = fileName(type.includes('mp4') ? 'mp4' : 'webm');
      state.lastUrl = download(blob, name);
      ui.done(state.lastUrl, name, (blob.size / 1048576).toFixed(1));
      log('saved', name, blob.size);
    };

    document.addEventListener('visibilitychange', () => {
      const recorder = state.recorder;
      if (!recorder) return;
      if (document.hidden && recorder.state === 'recording') {
        recorder.pause();
        ui.set('wait', 'paused (window hidden)');
      } else if (!document.hidden && recorder.state === 'paused') {
        recorder.resume();
        ui.set('rec', 'REC');
      }
    });

    window.addEventListener('keydown', e => {
      if (e.key !== 'F9') return;
      e.preventDefault();
      e.stopPropagation();
      if (state.recorder) stop('hotkey');
      else start();
    }, true);

    const ui = (() => {
      let parts = {};
      let cover = null;
      let lastSecond = -1;
      const css = `
        :host{all:initial}
        .p{position:fixed;top:8px;left:8px;display:flex;gap:6px;align-items:center;padding:4px 8px;border-radius:14px;background:rgba(12,14,20,.82);
          color:#d6dbe6;font:12px/1.3 ui-monospace,Consolas,monospace;box-shadow:0 2px 10px rgba(0,0,0,.4);user-select:none}
        i{width:8px;height:8px;border-radius:50%;background:#6b7280}
        .rec i{background:#ef4444;animation:b 1s infinite}.wait i{background:#f59e0b}.ok i{background:#22c55e}.err i{background:#ef4444}.err .t{color:#fca5a5}
        @keyframes b{50%{opacity:.25}}
        button{all:unset;cursor:pointer;padding:1px 6px;border-radius:8px;background:#272b36;color:#e5e7eb}button:hover{background:#3a4050}
        a{color:#86efac}
        .cov{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.55);cursor:pointer;
          font:600 20px system-ui,Segoe UI,sans-serif;color:#fff;text-align:center}
        .cov small{display:block;font-weight:400;font-size:13px;opacity:.7;margin-top:6px}`;

      const addCover = shadow => {
        cover = document.createElement('div');
        cover.className = 'cov';
        cover.innerHTML = '<div class=m><span>loading replay…</span><small></small></div>';
        let subtitle = meta.game || '';
        if (meta.multi != null) subtitle += ' · ' + meta.multi + 'x';
        cover.querySelector('small').textContent = subtitle;
        const headline = cover.querySelector('span');
        // the gesture suspended contexts wait on
        cover.onclick = () => {
          if (!gameReady()) {
            headline.textContent = 'still loading, click again in a sec';
            return;
          }
          for (const ctx of taps.keys()) {
            if (ctx.state === 'suspended') ctx.resume();
          }
          cover.remove();
          cover = null;
          start();
        };
        shadow.appendChild(cover);
        const poll = setInterval(() => {
          if (!cover) return clearInterval(poll);
          if (!gameReady()) return;
          headline.textContent = '⏺ click to record this replay';
          clearInterval(poll);
        }, 300);
      };

      domReady().then(() => {
        const host = document.createElement('div');
        host.id = 'zrec-host';
        const shadow = host.attachShadow({ mode: 'closed' });
        shadow.innerHTML = `<style>${css}</style><div class=p><i></i><span class=t>zrec</span><b class=tm></b><button class=r title="record (F9)">⏺</button><button class=s title="stop (F9)">■</button><span class=dl></span></div>`;
        parts = { pill: shadow.querySelector('.p'), text: shadow.querySelector('.t'), timer: shadow.querySelector('.tm'), saveSlot: shadow.querySelector('.dl') };
        shadow.querySelector('.r').onclick = () => start();
        shadow.querySelector('.s').onclick = () => stop('button');
        if (auto) addCover(shadow);
        document.documentElement.appendChild(host);
      });

      return {
        set(kind, msg) {
          if (!parts.pill) return;
          parts.pill.className = 'p ' + kind;
          parts.text.textContent = msg;
          if (kind !== 'rec') parts.timer.textContent = '';
        },
        tick(ms) {
          if (!parts.timer) return;
          const secs = ms / 1000 | 0;
          if (secs === lastSecond) return;
          lastSecond = secs;
          parts.timer.textContent = fmtTime(secs);
        },
        done(url, name, mb) {
          if (!parts.pill) return;
          this.set('ok', `saved ${mb} MB`);
          const link = document.createElement('a');
          link.href = url;
          link.download = name;
          link.textContent = 'save again';
          parts.saveSlot.replaceChildren(link);
        },
      };
    })();
    Object.assign(state, { start, stop });
  }
}


// ===== stake.us / stake.com =====
function stakeSide() {
  const stakeHeaders = {};
  const keepHeaders = headers => {
    if (!headers) return;
    let pairs;
    if (headers instanceof Headers) pairs = headers.entries();
    else if (Array.isArray(headers)) pairs = headers;
    else pairs = Object.entries(headers);
    for (const [name, value] of pairs) {
      const lower = name.toLowerCase();
      if (/^(x-access-token|x-language|x-stake-client)/.test(lower)) stakeHeaders[lower] = value;
    }
  };
  // borrow stake's x-access-token
  const nativeFetch = window.fetch;
  window.fetch = function (input, init) {
    if (input instanceof Request) keepHeaders(input.headers);
    if (init) keepHeaders(init.headers);
    return nativeFetch.apply(this, arguments);
  };
  const sessionToken = () => {
    if (stakeHeaders['x-access-token']) return stakeHeaders['x-access-token'];
    const match = document.cookie.match(/(?:^|;\s*)session=([^;]+)/);
    return match ? match[1] : null;
  };

  const BET_QUERY = `query ZrBet($iid: String, $betId: String) {
  bet(iid: $iid, betId: $betId) {
    id
    iid
    type
    game { name slug }
    bet {
      __typename
      ... on ThirdPartyBet {
        id roundId amount currency updatedAt payout payoutMultiplier betReplay
        user { name }
        thirdPartyGame: game { name provider { name integration } }
      }
    }
  }
}`;
  const DETAILS_QUERY = `query BetDetails($roundId: String!) {
  betDetails(roundId: $roundId) {
    replayUrl
    game
    version
    mode
    currency
    event
    cost
    costMultiplier
    payout
    payoutMultiplier
    fair {
      serverSeedHash
      serverSeed
      clientSeed
      nonce
    }
  }
}`;

  const stakeQuery = async (operation, query, variables) => {
    const token = sessionToken();
    if (!token) throw new Error('no session token seen yet (log in / reload)');
    const res = await nativeFetch.call(window, '/_api/v1/graphql', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json', 'x-language': 'en', ...stakeHeaders, 'x-access-token': token, 'x-operation-name': operation, 'x-operation-type': 'query' },
      body: JSON.stringify({ query, variables }),
    });
    if ([401, 403].includes(res.status)) throw new Error(`${operation}: ${res.status}, session expired?`);
    if (!res.ok) throw new Error(`${operation}: http ${res.status}`);
    const body = await res.json();
    if (body.errors?.length) throw new Error(`${operation}: ${body.errors.map(err => err.message).join('; ')}`);
    return body.data;
  };

  const lookupBet = async key => {
    // iid = house:..., else betId
    const variables = key.includes(':') ? { iid: key } : { betId: key };
    const data = await stakeQuery('ZrBet', BET_QUERY, variables);
    const bet = data?.bet;
    if (!bet) throw new Error('bet not found');
    const inner = bet.bet;
    const gameName = bet.game?.name;
    if (inner?.__typename !== 'ThirdPartyBet') return { none: `${gameName || bet.type}: no replay (originals render in the modal)` };
    const thirdParty = inner.thirdPartyGame || {};
    let url = inner.betReplay;
    // BetDetails = stake engine replay lookup, unknown rounds -> error 904701
    if (!url && inner.roundId) {
      try {
        const details = await stakeQuery('BetDetails', DETAILS_QUERY, { roundId: inner.roundId });
        url = details?.betDetails?.replayUrl;
      } catch (err) {
        warn('BetDetails failed', inner.roundId, thirdParty.provider?.integration, err.message);
        return { none: 'Stake has no replay for this round' };
      }
    }
    if (!url) return { none: 'provider gave no replay url' };
    return {
      url,
      recordable: RECORDABLE_HOST.test(new URL(url).hostname),
      meta: {
        game: gameName || thirdParty.name, provider: thirdParty.provider?.name, iid: bet.iid,
        amount: inner.amount, currency: inner.currency, payout: inner.payout, multi: inner.payoutMultiplier, user: inner.user?.name, at: inner.updatedAt,
      },
    };
  };
  const lookups = new Map();
  const lookup = key => {
    if (lookups.has(key)) return lookups.get(key);
    const promise = lookupBet(key);
    lookups.set(key, promise);
    promise.catch(() => lookups.delete(key));
    return promise;
  };

  const canRenderBg = !!window.VideoEncoder;
  const loadSettings = () => {
    const loaded = { ...DEFAULTS };
    const saved = JSON.parse(localStorage.getItem('zrec_cfg') || 'null');
    if (saved) {
      // 0.2.x saved w/h/max. max 900 was the old 15 min default
      if (saved.w) {
        saved.width = saved.w;
        saved.height = saved.h;
        if (saved.max !== 900) saved.maxSecs = saved.max;
      }
      for (const key of Object.keys(DEFAULTS)) {
        if (saved[key] != null) loaded[key] = saved[key];
      }
    }
    if (!canRenderBg) loaded.mode = 'live';
    return loaded;
  };
  let settings = loadSettings();
  const saveSettings = () => localStorage.setItem('zrec_cfg', JSON.stringify(settings));

  const modalBetKey = () => {
    const params = new URLSearchParams(location.search);
    if (params.get('modal') !== 'bet') return null;
    return params.get('iid') || params.get('betId');
  };

  let ui = null;
  let betKey = null;
  let betInfo = null;

  // ---- background jobs, one hidden frame at a time
  const WATCHDOG_MS = 120000;
  const ACTIVE = ['queued', 'load', 'video', 'audio', 'mux'];
  const jobs = [];
  let lastJobId = 0;
  let current = null;

  const saveJob = async job => {
    const file = new File([job.blob], job.name, { type: 'video/mp4' });
    // ios: share sheet has Save Video
    if (isMobile && navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: job.name });
        job.saved = true;
        drawQueue();
        return;
      } catch (err) {
        if (err.name === 'AbortError') return;
        warn('share failed, falling back to download', err.message);
      }
    }
    const url = URL.createObjectURL(job.blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = job.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    clean.setTimeout(() => URL.revokeObjectURL(url), 120000);
    job.saved = true;
    drawQueue();
  };

  const finishJob = (job, status, msg) => {
    clean.clearTimeout(job.watchdog);
    job.status = status;
    job.msg = msg || '';
    if (job.frame) {
      job.frame.remove();
      job.frame = null;
    }
    if (current === job) current = null;
    if (status === 'err') console.error(TAG, 'job failed', job.bet.meta.game, msg, '| host', job.host, 'loads', job.loads, 'hello', job.hello, 'phase', job.phase, job.note || '');
    drawQueue();
    pumpQueue();
  };

  const whyStalled = job => {
    if (!job.loads) return `replay page never loaded in the hidden frame (${job.host})`;
    if (!job.hello) return `recorder isn't running on ${job.host} (needs an @match for it)`;
    if (job.loads > 1) return 'replay page navigated away inside the frame';
    if (job.phase === 'load') return 'stuck loading: ' + (job.note || 'no game canvas');
    return `stalled in ${job.phase} at ${fmtTime(job.secs)}`;
  };
  // stake.us runs the speed scripts too
  const armWatchdog = job => {
    clean.clearTimeout(job.watchdog);
    job.watchdog = clean.setTimeout(() => finishJob(job, 'err', whyStalled(job)), WATCHDOG_MS);
  };

  const pumpQueue = () => {
    if (current) return;
    const job = jobs.find(x => x.status === 'queued');
    if (!job) return;
    current = job;
    Object.assign(job, { status: 'load', phase: 'load', secs: 0, note: '', loads: 0, hello: false, speed: 0, lastProgAt: 0 });
    const frameWidth = 1280;
    const frameHeight = 720;
    const frame = document.createElement('iframe');
    frame.src = job.bet.url.split('#')[0] + '#zr=' + packHash({ ...settings, mode: 'bg', auto: 1, job: job.id, origin: location.origin, meta: job.bet.meta });
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    // offscreen, display:none frames stop painting
    frame.style.cssText = `position:fixed;left:${-frameWidth - 64}px;top:0;width:${frameWidth}px;height:${frameHeight}px;border:0;opacity:0;pointer-events:none;z-index:-1`;
    job.frame = frame;
    job.host = new URL(job.bet.url).hostname;
    frame.addEventListener('load', () => {
      job.loads++;
      if (job.loads > 1) warn('replay frame loaded again (navigation?)', job.loads);
    });
    armWatchdog(job);
    document.documentElement.appendChild(frame);
    drawQueue();
  };

  const onProgress = (job, msg) => {
    const now = clean.now();
    if (msg.phase === 'video' && job.status === 'video') job.speed = (msg.secs - job.secs) / ((now - job.lastProgAt) / 1000);
    job.lastProgAt = now;
    job.status = msg.phase;
    job.phase = msg.phase;
    job.secs = msg.secs || 0;
    job.note = msg.note || '';
    armWatchdog(job);
    drawQueue();
  };

  const onDone = (job, msg) => {
    job.blob = msg.file;
    Object.assign(job, { name: msg.name, secs: msg.secs, how: msg.how, why: msg.why });
    log('job done', msg.name, msg.vcodec, msg.acodec, (job.blob.size / 1048576).toFixed(1) + 'MB');
    if (msg.blocked?.length) warn('another userscript tried to take over the render frame clock (blocked):', msg.blocked.join(', '));
    finishJob(job, 'done');
    // phones need a tap to save
    if (!isMobile) saveJob(job);
  };

  window.addEventListener('message', e => {
    const msg = e.data;
    if (!String(msg?.type).startsWith('zrec:')) return;
    const job = jobs.find(x => x.id === msg.job);
    if (!job?.frame) return;
    if (e.source !== job.frame.contentWindow) return;
    if (msg.type === 'zrec:hello') {
      job.hello = true;
      armWatchdog(job);
    } else if (msg.type === 'zrec:prog') onProgress(job, msg);
    else if (msg.type === 'zrec:done') onDone(job, msg);
    else if (msg.type === 'zrec:err') finishJob(job, 'err', msg.msg);
  });

  const stopJob = job => {
    if (!job.frame) return;
    if (job.status !== 'video') return finishJob(job, 'err', 'cancelled');
    job.frame.contentWindow.postMessage({ type: 'zrec:stop' }, '*');
    job.stopping = true;
    drawQueue();
  };

  const enqueue = bet => {
    for (const job of jobs) {
      if (job.bet.meta.iid !== bet.meta.iid) continue;
      if (ACTIVE.includes(job.status)) return false;
    }
    jobs.push({ id: 'j' + (++lastJobId) + '_' + Math.random().toString(36).slice(2, 8), bet, status: 'queued', secs: 0, frame: null, blob: null, name: '', watchdog: 0 });
    drawQueue();
    pumpQueue();
    return true;
  };

  const jobText = job => {
    const meta = job.bet.meta;
    let text = meta.game || '?';
    if (meta.multi != null) text += ' ' + meta.multi + 'x';
    text += ' · ';
    switch (job.status) {
      case 'queued': return text + 'queued';
      case 'load': return text + 'loading game…';
      case 'audio': return text + 'mixing audio…';
      case 'mux': return text + 'writing mp4…';
      case 'err': return text + '⚠ ' + job.msg;
      case 'video':
        text += (job.stopping ? 'stopping ' : 'rendering ') + fmtTime(job.secs);
        if (job.speed > 0) text += ' · ' + job.speed.toFixed(1) + 'x';
        return text;
      case 'done': {
        let extra = '';
        if (job.how === 'max') extra = ', hit max length';
        else if (job.how === 'stop') extra = ', stopped';
        else if (job.how === 'empty') extra = ', nothing played?';
        return text + `${job.saved ? 'saved' : 'ready'} (${fmtTime(job.secs || 0)}${extra})`;
      }
    }
    return text + job.status;
  };

  const smallButton = (text, title, onClick, className) => {
    const button = document.createElement('button');
    button.textContent = text;
    button.title = title;
    if (className) button.className = className;
    button.onclick = onClick;
    return button;
  };
  const removeJob = job => jobs.splice(jobs.indexOf(job), 1);

  const drawQueue = () => {
    if (!ui) return;
    ui.queue.replaceChildren();
    for (const job of jobs) {
      const row = document.createElement('div');
      row.className = 'j ' + job.status;
      const label = document.createElement('span');
      label.textContent = jobText(job);
      if (job.msg) label.title = job.msg;
      else if (job.why) label.title = 'ended: ' + job.why;
      row.append(label);
      if (job.status === 'done') row.append(smallButton(isMobile ? '💾 Save' : '⬇', 'save', () => saveJob(job)));
      if (['load', 'video'].includes(job.status) && !job.stopping) {
        const tip = job.status === 'video' ? 'stop here and save what is rendered' : 'cancel';
        row.append(smallButton('⏹', tip, () => stopJob(job)));
      }
      if (job.status === 'err' && job.msg !== 'cancelled') {
        row.append(smallButton('↻', 'retry', () => {
          removeJob(job);
          enqueue(job.bet);
        }));
      }
      if (['done', 'err', 'queued'].includes(job.status)) {
        row.append(smallButton('✕', 'remove', () => {
          removeJob(job);
          drawQueue();
        }, 'x'));
      }
      ui.queue.append(row);
    }
    ui.root.hidden = !betKey && !jobs.length;
    ui.row.hidden = !betKey;
  };

  const updateButton = () => {
    if (!ui) return;
    drawQueue();
    if (!betKey) return;
    ui.go.disabled = false;
    if (!betInfo) {
      ui.go.textContent = '🎬 looking up…';
      return;
    }
    if (betInfo.err) {
      ui.go.textContent = '⚠ ' + betInfo.err;
      return;
    }
    if (betInfo.none) {
      ui.go.textContent = '— ' + betInfo.none;
      ui.go.disabled = true;
      return;
    }
    const meta = betInfo.meta;
    const verb = settings.mode === 'bg' ? 'Render' : 'Record';
    let text = `🎬 ${verb} replay · ${meta.game || '?'}`;
    if (meta.multi != null) text += ` ${meta.multi}x`;
    if (!betInfo.recordable) text += ' (no recorder for this provider)';
    ui.go.textContent = text;
  };

  const syncModal = () => {
    const key = modalBetKey();
    if (key === betKey) return;
    betKey = key;
    betInfo = null;
    updateButton();
    if (!key) return;
    lookup(key).then(info => {
      if (betKey !== key) return;
      betInfo = info;
      updateButton();
    }, err => {
      console.error(TAG, 'lookup failed', err.message);
      if (betKey !== key) return;
      betInfo = { err: err.message };
      updateButton();
    });
  };

  const flash = (msg, ms) => {
    ui.go.textContent = msg;
    clean.setTimeout(updateButton, ms || 1800);
  };

  const onGo = async e => {
    if (!betKey) return;
    let info = betInfo;
    if (!info || info.err) {
      try {
        info = await lookup(betKey);
      } catch (err) {
        betInfo = { err: err.message };
        updateButton();
        return;
      }
      betInfo = info;
      updateButton();
    }
    if (info.none) return;
    const url = info.url.split('#')[0];
    if (e.shiftKey) {
      navigator.clipboard.writeText(url).then(() => flash('📋 replay url copied'));
      return;
    }
    if (settings.mode === 'bg' && info.recordable) {
      flash(enqueue(info) ? '➕ queued, keep browsing' : 'already rendering this one');
      return;
    }
    const popupWidth = Math.min(1280, (screen.availWidth || 1366) - 80);
    const popupHeight = Math.round(popupWidth * 9 / 16);
    const popupName = 'zrec_' + String(info.meta.iid || betKey).replace(/\W/g, '');
    const popup = window.open(`${url}#zr=${packHash({ ...settings, mode: 'live', auto: 1, meta: info.meta })}`, popupName, `popup=yes,width=${popupWidth},height=${popupHeight},left=40,top=40`);
    if (!popup) flash('⚠ popup blocked, allow popups for this site', 3000);
  };

  const buildUi = () => {
    const host = document.createElement('div');
    host.id = 'zrec-stake';
    const shadow = host.attachShadow({ mode: 'closed' });
    shadow.innerHTML = `<style>
      :host{all:initial}
      .w{position:fixed;right:16px;bottom:${isMobile ? 84 : 16}px;z-index:2147483647;display:flex;flex-direction:column;align-items:flex-end;gap:6px;font:13px/1.3 system-ui,Segoe UI,sans-serif;max-width:calc(100vw - 24px)}
      .w[hidden],.row[hidden]{display:none}
      .row{display:flex;gap:6px}
      button{all:unset;cursor:pointer;padding:8px 12px;border-radius:8px;background:#1475e1;color:#fff;font-weight:600;box-shadow:0 2px 12px rgba(0,0,0,.45);max-width:420px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      button:disabled{background:#2f4553;color:#b1bad3;cursor:default}
      .g{background:#2f4553;padding:8px 10px}
      .q{display:flex;flex-direction:column;gap:4px;align-items:flex-end}
      .j{display:flex;gap:6px;align-items:center;background:#1a2c38;color:#d5dceb;padding:6px 8px;border-radius:8px;box-shadow:0 2px 12px rgba(0,0,0,.45);max-width:420px}
      .j span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .j.done{color:#9ef0b8}.j.err{color:#ffb4b4}
      .j button{padding:3px 8px;font-size:12px;box-shadow:none}
      .j .x{background:transparent;color:#8a96ad;padding:3px 4px}
      .set{background:#1a2c38;color:#b1bad3;padding:10px;border-radius:8px;display:grid;grid-template-columns:auto auto;gap:6px 10px;align-items:center;box-shadow:0 2px 12px rgba(0,0,0,.45)}
      .set[hidden]{display:none}
      select,input{background:#0f212e;color:#fff;border:1px solid #2f4553;border-radius:4px;padding:2px 4px;font:inherit}
      input[type=number]{width:60px}
    </style>
    <div class=w hidden>
      <div class=q></div>
      <div class=set hidden>
        <span>mode</span><select name=mode><option value=bg>background</option><option value=live>live popup</option></select>
        <span>output</span><select name=res><option value=720>1280×720</option><option value=1080>1920×1080</option><option value=1440>2560×1440</option></select>
        <span>fps</span><select name=fps><option>30</option><option>60</option></select>
        <span>Mbps</span><input name=mbps type=number min=2 max=60 step=1>
        <span>max length (min)</span><input name=max type=number min=1 max=30 step=1>
        <span>bet stamp</span><input name=stamp type=checkbox>
      </div>
      <div class=row><button class=g title="settings">⚙</button><button class=go title="click: render · shift+click: copy replay url">🎬</button></div>
    </div>`;
    const find = selector => shadow.querySelector(selector);
    ui = { root: find('.w'), go: find('.go'), settingsPanel: find('.set'), queue: find('.q'), row: find('.row') };
    const fields = { mode: find('[name=mode]'), res: find('[name=res]'), fps: find('[name=fps]'), mbps: find('[name=mbps]'), max: find('[name=max]'), stamp: find('[name=stamp]') };
    if (!canRenderBg) {
      fields.mode.querySelector('[value=bg]').disabled = true;
      fields.mode.title = 'this browser has no WebCodecs, live popup only';
    }
    fields.mode.value = settings.mode;
    fields.res.value = String(settings.height);
    fields.fps.value = String(settings.fps);
    fields.mbps.value = settings.mbps;
    fields.max.value = Math.round(settings.maxSecs / 60);
    fields.stamp.checked = !!settings.stamp;
    const onChange = () => {
      const height = +fields.res.value;
      settings = {
        ...settings,
        mode: canRenderBg ? fields.mode.value : 'live',
        height,
        width: Math.round(height * 16 / 9),
        fps: +fields.fps.value,
        mbps: Math.max(2, +fields.mbps.value || DEFAULTS.mbps),
        maxSecs: Math.min(30, Math.max(1, +fields.max.value || 8)) * 60,
        stamp: fields.stamp.checked ? 1 : 0,
      };
      saveSettings();
      updateButton();
    };
    for (const field of Object.values(fields)) field.addEventListener('change', onChange);
    find('.g').onclick = () => { ui.settingsPanel.hidden = !ui.settingsPanel.hidden };
    ui.go.onclick = onGo;
    document.documentElement.appendChild(host);
    betKey = null;
    syncModal();
  };

  window.addEventListener('beforeunload', e => {
    if (!jobs.some(job => ACTIVE.includes(job.status))) return;
    e.preventDefault();
    e.returnValue = '';
  });

  // the bet modal is just ?modal=bet&iid=... on whatever page you're on
  for (const method of ['pushState', 'replaceState']) {
    const native = history[method];
    history[method] = function () {
      const res = native.apply(this, arguments);
      queueMicrotask(syncModal);
      return res;
    };
  }
  window.addEventListener('popstate', syncModal);
  domReady().then(() => {
    buildUi();
    setInterval(syncModal, 1500);
  });
}
})();
