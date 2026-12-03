/**
 * @file obs.js
 * @description OBS WebSocket v5 bridge. The main app connects to OBS and
 * broadcasts subtitle text + style via `BroadcastCustomEvent` (rtl_subtitle_update).
 * overlay.html instances (added as OBS browser sources) subscribe to general
 * events on the same socket and render whatever they receive.
 *
 * Connection is reactive — it follows settings.obsEnabled / obsUrl /
 * obsPassword. Style changes also trigger a re-broadcast so overlays update
 * immediately without waiting for the next subtitle frame.
 *
 * The second app window (js/channel.js) connects and broadcasts the same way,
 * so its events carry ch: 2 and its overlays are made with &ch=2 to draw only
 * those; an event without ch is the first window's, which keeps overlays set
 * up before there was a second window working as they are. Auto Setup names
 * the second window's sources apart (RTL-Subtitle-2-…), or it would rewrite
 * the first window's sources to point at its own subtitles.
 *
 * The OBS window (obs-settings.html) loads this module too, for its own
 * connection: it reads the scene list and runs Auto Setup, but has no
 * subtitles, so it never broadcasts — one empty update from it would blank
 * every overlay. initObs({ subtitles: false }) is that mode.
 *
 * Every connection also subscribes to OBS's scene events (switches, list
 * changes, renames — a handful an hour), for the scene link
 * (js/obs-scene-link.js) in the app windows and the scene list in the OBS
 * window.
 */

import { isDebugEnabled } from './logger.js';
import { settings, subscribe } from './store.js';
import { isCloudOutline } from './subtitle-cloud.js';
import { t } from './i18n.js';
import { decorateSource } from './source-decoration.js';
import { CHANNEL } from './channel.js';
import { decoFromSettings, decoImageId, decoSlotName, DECO_DATA_REALM, DECO_KEYS, DECO_SIDES } from './subtitle-deco.js';

const DEFAULT_WS_URL    = 'ws://127.0.0.1:4455';
const RECONNECT_DELAY_MS = 2000;
const REQUEST_TIMEOUT_MS = 5000;

/* EventSubscription.Scenes: CurrentProgramSceneChanged, SceneListChanged,
   SceneNameChanged and the like. Nothing else is received. */
const SCENE_EVENTS = 1 << 2;

let socket          = null;
let reconnectTimer  = null;
let authenticated   = false;
let requestCounter  = 0;

let currentUrl      = '';
let currentPassword = '';

let latestSource        = '';
let latestSourcePending = false;
let latestTarget1   = '';
let latestTarget2   = '';
let pendingPublish  = false;
let pendingAutoSetup = false;

/* The id of the corner picture (js/subtitle-deco.js) last stored in OBS for
   each corner on this connection; null until stored. Cleared with every new
   connection, so a restarted OBS — or one whose slot was overwritten by
   another copy of the app — gets the picture again. */
let storedDecoIds = { left: null, right: null };

/* ============ connection-state broadcast (for the OBS tab UI) ============ */

/* phase: 'disabled' | 'connecting' | 'connected' | 'retrying'
   code:  WebSocket close code (number) for 'retrying', or a string token
          ('badurl') for a pre-handshake failure; null otherwise. The reason
          code carries through the retry loop so the UI keeps showing why. */
let connState = { phase: 'disabled', code: null };
const connListeners = new Set();

function setConnState(phase, code = null) {
  if (connState.phase === phase && connState.code === code) return;
  connState = { phase, code };
  connListeners.forEach(fn => {
    try { fn(connState); } catch (err) { if (isDebugEnabled()) console.error('[obs] conn listener threw:', err); }
  });
}

/** Subscribe to connection-state changes. Fires immediately with the current
 *  state and returns an unsubscribe function. */
export function onConnectionState(cb) {
  connListeners.add(cb);
  try { cb(connState); } catch { /* ignore */ }
  return () => connListeners.delete(cb);
}

/* ============ auth helpers (OBS WS uses SHA-256 + base64) ============ */

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

async function sha256Base64(text) {
  const data = new TextEncoder().encode(text);
  const buf  = await crypto.subtle.digest('SHA-256', data);
  return toBase64(new Uint8Array(buf));
}

async function buildAuthToken(password, salt, challenge) {
  if (!password || !salt || !challenge) return '';
  const secret = await sha256Base64(password + salt);
  return sha256Base64(secret + challenge);
}

/* ============ socket lifecycle ============ */

function safeClose() {
  if (!socket) return;
  try {
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    socket.close();
  } catch { /* ignore */ }
  socket = null;
  authenticated = false;
}

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  clearReconnect();
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    ensureConnection();
  }, RECONNECT_DELAY_MS);
}

function sendRaw(payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  try { socket.send(JSON.stringify(payload)); } catch { /* ignore */ }
}

function sendIdentify(token = '') {
  /* Scene events only. Our own subtitle broadcasts are custom events, which
     come back only to those subscribed to General — the overlays. */
  const d = { rpcVersion: 1, eventSubscriptions: SCENE_EVENTS };
  if (token) d.authentication = token;
  sendRaw({ op: 1, d });
}

function handleHello(d) {
  const auth = d?.authentication;
  if (!auth) { sendIdentify(''); return; }
  buildAuthToken(currentPassword, auth.salt, auth.challenge)
    .then(t => sendIdentify(t))
    .catch(() => sendIdentify(''));
}

function ensureConnection() {
  if (!settings.obsEnabled) { disconnect(); return; }

  const url      = (settings.obsUrl || '').trim() || DEFAULT_WS_URL;
  const password = (settings.obsPassword || '').trim();

  if (socket
      && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
      && currentUrl === url && currentPassword === password) {
    return;
  }

  safeClose();
  currentUrl      = url;
  currentPassword = password;

  /* First attempt shows "connecting"; once we've failed at least once, keep
     showing the failure reason + "retrying" through the loop (no flicker back
     to "connecting" on every 2s attempt). */
  if (connState.phase === 'retrying') setConnState('retrying', connState.code);
  else                                setConnState('connecting');

  try {
    socket = new WebSocket(url);
  } catch (err) {
    if (isDebugEnabled()) console.warn('[obs] socket create failed:', err);
    setConnState('retrying', 'badurl');
    scheduleReconnect();
    return;
  }

  socket.onopen = () => {
    clearReconnect();
    if (isDebugEnabled()) console.debug('[obs] connected', url);
  };

  socket.onmessage = (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.op === 0)      handleHello(msg.d);
    else if (msg.op === 2) {
      authenticated = true;
      storedDecoIds = { left: null, right: null };
      setConnState('connected');
      if (isDebugEnabled()) console.debug('[obs] authenticated');
      flushPending();
    }
    else if (msg.op === 5) handleSceneEvent(msg.d?.eventType, msg.d?.eventData || {});
  };

  socket.onerror = () => {
    if (isDebugEnabled()) console.warn('[obs] socket error');
  };

  socket.onclose = (event) => {
    socket = null;
    authenticated = false;
    if (isDebugEnabled()) console.debug('[obs] closed', { code: event?.code });
    if (settings.obsEnabled) {
      setConnState('retrying', event?.code ?? null);
      scheduleReconnect();
    } else {
      setConnState('disabled');
    }
  };
}

function disconnect() {
  clearReconnect();
  safeClose();
  setConnState('disabled');
}

/* ============ broadcast ============ */

function getStyleFor(key) {
  const cap = key.charAt(0).toUpperCase() + key.slice(1);
  return {
    color:       settings[`sub${cap}Color`],
    strokeColor: settings[`sub${cap}Stroke`],
    fontSize:    `${settings[`sub${cap}Size`]}px`,
    strokeSize:  `${settings[`sub${cap}StrokeW`]}px`,
    rimColor:    settings[`sub${cap}Rim`],
    bubbleSize:  settings[`sub${cap}BubbleW`],
    /* subRimW is the source line's (js/store.js). */
    rimWidth:    settings[key === 'source' ? 'subRimW' : `sub${cap}RimW`],
    /* The plain outline's rim, px past the stroke (js/subtitle-cloud.js). */
    strokeRimWidth: settings[`sub${cap}StrokeRimW`],
  };
}

/* Store each picture in OBS before the update that names it goes out, and
   only when it is not there yet: a picture is tens of KB, the update goes out
   several times a second. The overlay checks the id it reads back and tries
   again if the slot is not there yet, so the order the two requests are
   handled in does not matter. */
function decoPayload() {
  const deco = decoFromSettings(settings);
  const out = {};
  for (const side of DECO_SIDES) {
    const { on, src, angle, size, x, y, fx } = deco[side];
    const id = on ? decoImageId(src) : '';
    if (id && storedDecoIds[side] !== id) {
      storedDecoIds[side] = id;
      sendRaw({
        op: 6,
        d: {
          requestType: 'SetPersistentData',
          requestId:   `rtl-deco-${side}-${++requestCounter}`,
          requestData: { realm: DECO_DATA_REALM, slotName: decoSlotName(CHANNEL, side), slotValue: { id, src } },
        },
      });
    }
    out[side] = { on: !!id, id, angle, size, x, y, fx };
  }
  return out;
}

function publish() {
  if (!authenticated) {
    pendingPublish = true;
    ensureConnection();
    return;
  }
  pendingPublish = false;
  const deco = decoPayload();
  requestCounter++;

  sendRaw({
    op: 6,
    d: {
      requestType: 'BroadcastCustomEvent',
      requestId:   `rtl-broadcast-${requestCounter}`,
      requestData: {
        eventData: {
          type:       'rtl_subtitle_update',
          ch:         CHANNEL,
          source:     latestSourcePending ? decorateSource(latestSource) : latestSource,
          /* Recognising or sent (js/subtitle-deco.js's effects); '' with no line. */
          sourceState: latestSource ? (latestSourcePending ? 'pending' : 'sent') : '',
          target1:    latestTarget1,
          target2:    latestTarget2,
          alignment:  settings.subAlign,
          lineGap:    settings.subLineGap,
          overflow:   settings.subOverflow,
          showSource: settings.subShowSource !== false,
          sourceSingleLine: settings.subSourceSingleLine === true,
          outline:    isCloudOutline(settings.subOutline) ? settings.subOutline : 'stroke',
          /* The source line's; each line's own is in its style below. Kept
             for an overlay page from before the lines had their own. */
          rimWidth:   settings.subRimW,
          deco,
          langs: {
            source:  settings.sourceLangId  || '',
            target1: settings.target1LangId || '',
            target2: settings.target2LangId || '',
          },
          styles: {
            source:  getStyleFor('source'),
            target1: getStyleFor('target1'),
            target2: getStyleFor('target2'),
          },
        },
      },
    },
  });
}

function flushPending() {
  if (pendingPublish) publish();
  if (pendingAutoSetup) {
    pendingAutoSetup = false;
    setTimeout(() => executeAutoSetup(), 500);
  }
}

/* ============ public publish API ============ */

export function publishSource(text, pending = false) {
  latestSource = typeof text === 'string' ? text : '';
  latestSourcePending = !!pending;
  if (!settings.obsEnabled) return;
  ensureConnection();
  publish();
}

export function publishTargets(t1, t2) {
  latestTarget1 = typeof t1 === 'string' ? t1 : '';
  latestTarget2 = typeof t2 === 'string' ? t2 : '';
  if (!settings.obsEnabled) return;
  ensureConnection();
  publish();
}

/* ============ request/response helper (auto-setup, scene list) ============ */

function sendSingleRequest(requestType, requestData = {}) {
  return new Promise((resolve, reject) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      reject(new Error('Socket not open'));
      return;
    }
    /* The socket this request went out on: by the timeout it may be closed
       and `socket` null or a newer one. */
    const ws = socket;
    const requestId = `rtl-req-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const onMsg = (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.op === 7 && msg.d.requestId === requestId) {
        ws.removeEventListener('message', onMsg);
        if (msg.d.requestStatus.result) resolve(msg.d.responseData);
        else reject(new Error(msg.d.requestStatus.comment || 'Request failed'));
      }
    };
    ws.addEventListener('message', onMsg);
    sendRaw({ op: 6, d: { requestType, requestId, requestData } });

    setTimeout(() => {
      ws.removeEventListener('message', onMsg);
      reject(new Error(`Request ${requestType} timeout`));
    }, REQUEST_TIMEOUT_MS);
  });
}

/* ============ scene events ============ */

const sceneListeners = { programChanged: new Set(), listChanged: new Set(), renamed: new Set() };

function emit(set, ...args) {
  set.forEach(fn => {
    try { fn(...args); } catch (err) { if (isDebugEnabled()) console.error('[obs] scene listener threw:', err); }
  });
}

/* op 5. Only Scenes is subscribed, so nothing else arrives. */
function handleSceneEvent(eventType, eventData) {
  if (eventType === 'CurrentProgramSceneChanged') {
    emit(sceneListeners.programChanged, eventData.sceneName);
  } else if (eventType === 'SceneNameChanged') {
    emit(sceneListeners.renamed, eventData.oldSceneName, eventData.sceneName);
    emit(sceneListeners.listChanged);
  } else if (eventType === 'SceneListChanged' || eventType === 'SceneCreated' || eventType === 'SceneRemoved') {
    emit(sceneListeners.listChanged);
  }
}

/** The program scene changed: fn(sceneName). A preview switch in studio mode
 *  is not one. Connecting does not report the scene already live. */
export function onProgramSceneChanged(fn) { sceneListeners.programChanged.add(fn); }

/** A scene was added, removed or renamed. */
export function onSceneListChanged(fn) { sceneListeners.listChanged.add(fn); }

/** A scene was renamed: fn(oldName, newName). */
export function onSceneRenamed(fn) { sceneListeners.renamed.add(fn); }

/** Scene names in the order OBS lists them. GetSceneList counts sceneIndex
 *  from the bottom of OBS's list, so it is reversed. */
export async function fetchSceneNames() {
  if (!authenticated) throw new Error('Not connected');
  const { scenes = [] } = await sendSingleRequest('GetSceneList');
  return scenes.map(s => s.sceneName).reverse();
}

/* ============ overlay URL generation ============ */

export function getOverlayUrl(mode) {
  const url = (settings.obsUrl || '').trim() || DEFAULT_WS_URL;
  const pwd = (settings.obsPassword || '').trim();
  const modeParam = (mode && mode !== 'all') ? `&mode=${encodeURIComponent(mode)}` : '';
  const chParam   = CHANNEL === 2 ? '&ch=2' : '';
  /* Next to whichever page is asking — the app or the OBS window — without
     either's query or hash. */
  const page = new URL('overlay.html', location.href).href;
  return `${page}#url=${encodeURIComponent(url)}&pwd=${encodeURIComponent(pwd)}${modeParam}${chParam}`;
}

/* ============ auto-setup (creates OBS browser sources) ============ */

const SOURCE_PREFIX = CHANNEL === 2 ? 'RTL-Subtitle-2' : 'RTL-Subtitle';
const AUTO_SOURCES = [
  { name: `${SOURCE_PREFIX}-All`,           mode: 'all',     visible: true  },
  { name: `${SOURCE_PREFIX}-Source`,        mode: 'source',  visible: false },
  { name: `${SOURCE_PREFIX}-Translation-1`, mode: 'target1', visible: false },
  { name: `${SOURCE_PREFIX}-Translation-2`, mode: 'target2', visible: false },
];

const OVERLAY_CSS = 'body { background-color: rgba(0,0,0,0); margin: 0 auto; overflow: hidden; }';

/* The scene the sources go into when settings.obsNestSources is on. OBS
   groups cannot be created over obs-websocket (there is no CreateGroup, and the
   protocol docs steer away from groups altogether), so the "folder" is a scene
   of its own, added to the live scene as a single scene source. One scene
   source can sit in any number of scenes, so arranging the subtitles once
   arranges them everywhere. */
const NEST_SCENE = 'RTL-Subtitles';

/* Full 1080p canvas. The overlay clips at its own bottom edge, and it used to
   be 1280x200: once two translations ran past two lines, the last one was cut
   in half or pushed out of view entirely. The empty space below the text is
   transparent; whoever runs OBS crops or positions the source as they like. */
const INPUT_SETTINGS = (url) => ({ url, width: 1920, height: 1080, css: OVERLAY_CSS });

export function triggerAutoSetup() {
  if (!settings.obsEnabled) {
    alert(t('obs.autoSetup.needWs'));
    return;
  }
  if (!authenticated) {
    pendingAutoSetup = true;
    ensureConnection();
    return;
  }
  executeAutoSetup();
}

/* Put `sourceName` in `sceneName` unless it is already there. CreateSceneItem
   does not refuse a source the scene already holds — it adds a second copy —
   so presence has to be checked first. Returns the scene item id. */
async function ensureSceneItem(sceneName, sourceName, enabled) {
  try {
    const { sceneItemId } = await sendSingleRequest('GetSceneItemId', { sceneName, sourceName });
    return sceneItemId;
  } catch {
    const res = await sendSingleRequest('CreateSceneItem', {
      sceneName, sourceName, ...(enabled != null && { sceneItemEnabled: enabled }),
    });
    return res.sceneItemId;
  }
}

async function executeAutoSetup() {
  try {
    const sceneInfo = await sendSingleRequest('GetCurrentProgramScene');
    const liveScene = sceneInfo.currentProgramSceneName || sceneInfo.sceneName;
    if (!liveScene) throw new Error('Cannot read current scene name');

    const nest   = settings.obsNestSources && liveScene !== NEST_SCENE;
    const target = settings.obsNestSources ? NEST_SCENE : liveScene;

    if (settings.obsNestSources) {
      try { await sendSingleRequest('CreateScene', { sceneName: NEST_SCENE }); }
      catch { /* already exists */ }
    }

    for (const src of AUTO_SOURCES) {
      const url = getOverlayUrl(src.mode);
      try {
        await sendSingleRequest('CreateInput', {
          sceneName: target,
          inputName: src.name,
          inputKind: 'browser_source',
          inputSettings: { ...INPUT_SETTINGS(url), reroute_audio: false },
          sceneItemEnabled: src.visible,
        });
        if (isDebugEnabled()) console.debug('[obs] created source:', src.name);
      } catch {
        /* The input already exists somewhere in OBS: refresh its settings, and
           place it in the target scene only if it is not there yet. */
        if (isDebugEnabled()) console.debug('[obs] source exists, updating:', src.name);
        try {
          await sendSingleRequest('SetInputSettings', { inputName: src.name, inputSettings: INPUT_SETTINGS(url) });
          const sceneItemId = await ensureSceneItem(target, src.name);
          await sendSingleRequest('SetSceneItemEnabled', {
            sceneName: target, sceneItemId, sceneItemEnabled: src.visible,
          });
        } catch (e2) {
          if (isDebugEnabled()) console.warn('[obs] update existing source failed:', e2);
        }
      }
    }

    if (nest) await ensureSceneItem(liveScene, NEST_SCENE, true);

    /* The messages name the first window's source; the second window's is
       named the same way with its prefix. */
    alert(t(settings.obsNestSources ? 'obs.autoSetup.done.nested' : 'obs.autoSetup.done')
      .replace('RTL-Subtitle-All', AUTO_SOURCES[0].name));
  } catch (err) {
    if (isDebugEnabled()) console.error('[obs] auto setup failed:', err);
    alert(`${t('obs.autoSetup.failed')} ${err.message}`);
  }
}

/* ============ init ============ */

const STYLE_KEYS = [
  'subAlign', 'subLineGap', 'subOverflow', 'subShowSource', 'subSourceSingleLine',
  'subSourcePrefix', 'subSourceSuffix', 'subOutline',
  'subSourceRim', 'subTarget1Rim', 'subTarget2Rim',
  'subRimW', 'subTarget1RimW', 'subTarget2RimW',
  'subSourceStrokeRimW', 'subTarget1StrokeRimW', 'subTarget2StrokeRimW',
  'sourceLangId', 'target1LangId', 'target2LangId',
  'subSourceBubbleW', 'subTarget1BubbleW', 'subTarget2BubbleW',
  'subSourceColor',  'subSourceStroke',  'subSourceStrokeW',  'subSourceSize',
  'subTarget1Color', 'subTarget1Stroke', 'subTarget1StrokeW', 'subTarget1Size',
  'subTarget2Color', 'subTarget2Stroke', 'subTarget2StrokeW', 'subTarget2Size',
  ...DECO_KEYS,
];

/** subtitles: false for the OBS window, which connects but never broadcasts
 *  (see the file header). */
export function initObs({ subtitles = true } = {}) {
  /* Connection lifecycle driven by settings. */
  subscribe('obsEnabled', () => ensureConnection());
  subscribe('obsUrl',      () => { if (settings.obsEnabled) { safeClose(); ensureConnection(); } });
  subscribe('obsPassword', () => { if (settings.obsEnabled) { safeClose(); ensureConnection(); } });

  /* Any style change → re-broadcast so overlay stays in sync without
     waiting for the next subtitle update. */
  if (subtitles) for (const k of STYLE_KEYS) {
    subscribe(k, () => { if (settings.obsEnabled && authenticated) publish(); });
  }

  if (settings.obsEnabled) ensureConnection();
}

window.addEventListener('beforeunload', () => disconnect());
