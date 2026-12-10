/**
 * @file audio-input.js
 * @description Owns the input MediaStreamTrack passed to recognition.start(track)
 * instead of letting the recogniser open the default mic itself. This enables:
 *  - device selection and tab/window audio sharing (overrides mic while active);
 *  - independent pause detection (see speech.js) and audio buffering/replay on restart;
 *  - faster session restarts by avoiding mic re-open overhead.
 *
 * Browser audio processing (AEC/NS/AGC) is disabled because the recogniser runs
 * its own front end.
 */

import { isEdge } from './env.js';
import { CHANNEL, perChannel } from './channel.js';

const WORKLET_URL = new URL('./audio-worklet.js', import.meta.url);

/* The pause detector's thresholds (see audio-worklet.js): quiet is below
   PAUSE_DROP_DB under the speech level, and never above PAUSE_GATE_DB.
   Exported for the level test, which has to judge by the same numbers or its
   verdict would not describe what recognition actually does. */
export const PAUSE_GATE_DB = -50;
export const PAUSE_DROP_DB = 12;

const PROCESSING_OFF = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

/* Thrown when the user shared a tab (or window) without its audio. */
export class NoTabAudioError extends Error {
  constructor() { super('the shared surface has no audio'); this.name = 'NoTabAudioError'; }
}

/* A tab is shared through getDisplayMedia, which only opens from a click —
   so it cannot be reopened on its own once it ends — puts up the browser's
   picker each time, and brings no audio unless its "share tab audio" box is
   ticked. Hence the share is opened by a button of its own rather than by
   start, kept here across runs, and each run takes a clone and stops only
   that, so stop / start does not ask again.

   The picker is asked for from a small window of its own (tab-picker.html,
   js/tab-picker-page.js), never from this one. The browser draws it over the
   window that asked, and it lists every tab's title and thumbnails of other
   windows; this window is often captured onto the stream (OBS window capture),
   so asking here put all of that on air. The same goes for the "sharing…" bar
   the browser keeps on the asking window, which also pushed the page down
   under OBS's crop. The small window hands the stream over directly — same
   origin, so its objects work here; postMessage cannot transfer a track
   (DataCloneError). The capture belongs to the window that asked: closing it
   ends the share, so it stays open (minimised is fine) while sharing, and is
   closed from here when the share ends here. */
/** @type {MediaStream|null} the tab being shared, audio only */
let tabShare = null;
const tabShareListeners = new Set();

/** Names the picker window calls on its opener (js/tab-picker-page.js). */
export const ACCEPT_HOOK = 'rtlAcceptTabShare';
export const CLOSE_HOOK  = 'rtlCloseTabShare';
/** Called by the picker window as it goes while still sharing, so the share
    ending is put down to the window closing. Its track ends around then too,
    sometimes before the window reads as closed, so closed cannot tell. */
export const GONE_HOOK   = 'rtlTabPickerGone';
/** Set on the picker window before closing it from here, so it does not ask
    "leave this page?" about a close the user did not make. */
export const CLOSING_FLAG = 'rtlClosingFromOpener';

/* One picker per app window: the second window's has a name of its own. */
const PICKER_NAME = perChannel('rtl-tab-picker');
/** @type {Window|null} */
let pickerWindow = null;
/* Set by the picker window as it closes (GONE_HOOK); read when the share ends. */
let pickerGone = false;

function setTabShare(stream, reason) {
  tabShare = stream;
  for (const fn of tabShareListeners) fn(!!stream, reason);
}

/** Whether a tab is being shared and still live. */
export function hasTabShare() {
  return !!tabShare && tabShare.getAudioTracks().some(t => t.readyState === 'live');
}

/** Calls fn(active, reason) whenever a share starts or ends — the button,
    the browser's "stop sharing", the tab closing, the picker window closing.
    reason is 'picker-closed' when the share ended because that window was
    closed. Returns the unsubscribe. */
export function onTabShareChange(fn) {
  tabShareListeners.add(fn);
  return () => tabShareListeners.delete(fn);
}

/**
 * Opens the picker window, or brings it forward when it is open already (not
 * reloaded: that would end its share). Has to be called from a click, with no
 * await before it. Returns false when the browser blocked the pop-up.
 */
export function openTabPicker() {
  if (pickerWindow && !pickerWindow.closed) {
    pickerWindow.focus();
    return true;
  }
  const url = new URL('tab-picker.html', location.href);
  if (CHANNEL === 2) url.searchParams.set('ch', '2');
  /* Sized past the browser's share dialog (about 700×560), which is cut off
     in a smaller window. Asked for with no URL first, as the OBS window is:
     one already open is handed back as it is. */
  const win = window.open('', PICKER_NAME, 'popup,width=760,height=660');
  if (!win) return false;
  if (win.location.href === 'about:blank') win.location.href = url.href;
  win.focus();
  pickerWindow = win;
  return true;
}

/* Called by the picker window (window[ACCEPT_HOOK]) with what it was shared.
   A share already running is replaced only once the new one is in hand, so
   picking again and cancelling leaves the old one as it was. */
function acceptTabShare(stream) {
  const track = stream?.getAudioTracks()[0];
  if (!track) throw new NoTabAudioError();
  const previous = tabShare;
  const current = new MediaStream([track]);
  /* stop() does not fire ended, so this only hears the user ending it: the
     browser's "stop sharing", the tab closing, the picker window closing. */
  track.addEventListener('ended', () => {
    if (tabShare !== current) return;
    setTabShare(null, (pickerGone || pickerWindow?.closed) ? 'picker-closed' : 'ended');
  });
  pickerGone = false;
  setTabShare(current);
  previous?.getTracks().forEach(t => t.stop());
}

/* Ends the share, and closes the picker window with it. The capture lives
   while any track on it does, so it is gone once a running recognition, told
   through onTabShareChange, has stopped its clone too. */
export function closeTabShare() {
  closePicker();
  if (!tabShare) return;
  tabShare.getTracks().forEach(t => t.stop());
  setTabShare(null);
}

function closePicker() {
  if (pickerWindow && !pickerWindow.closed) {
    try { pickerWindow[CLOSING_FLAG] = true; } catch { /* navigated away: nothing to ask then */ }
    pickerWindow.close();
  }
  pickerWindow = null;
}

/** Called once by the app window: the entry points the picker window calls. */
export function installTabShareHooks() {
  window[ACCEPT_HOOK] = acceptTabShare;
  window[CLOSE_HOOK]  = closeTabShare;
  window[GONE_HOOK]   = () => { pickerGone = true; };
  /* The share goes with this page; a picker left open would have nothing to
     hand its audio to. */
  window.addEventListener('pagehide', closePicker);
}

/**
 * Puts up the browser's share dialog and returns the audio alone. Has to be
 * called from a click, and in the picker window (see above) — the dialog
 * opens over the window that calls it. Cancelling rejects with
 * NotAllowedError; a tab shared without its audio with NoTabAudioError.
 * Video is required to ask for at all; it is stopped as soon as it arrives,
 * which leaves the audio running. The tab keeps playing to the speakers.
 */
export async function captureTabAudio() {
  const controller = typeof CaptureController === 'function' ? new CaptureController() : undefined;
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: true,
    audio: PROCESSING_OFF,
    controller,
    selfBrowserSurface: 'exclude',   // this page's own tab would only hear itself
    surfaceSwitching:   'include',   // "share this tab instead", without restarting
    systemAudio:        'include',   // a whole screen can bring the system's audio on Windows
    /* A window brings its application's audio only (all of that app's
       windows), not the whole system's: Chrome's dialog then offers "share
       application audio" where it otherwise offers system audio. A desktop
       app (Discord, a media player) is heard without everything else that
       plays. Tested on Chrome 155 and Edge, Windows, 2026-10-09; browsers without it ignore the option. */
    windowAudio:        'window',
    /* Ticks the audio box up front on the window and screen panes, where it
       otherwise starts unticked (the tab pane ticks it already) — sharing
       without audio is never what is wanted here. A hint (spec: MAY ignore);
       Chrome 152+ per Chromium's picker, others ignore it. */
    audioSelection:     'preferred',
  });
  /* The browser otherwise brings the shared tab to the front; the subtitles
     are what the user is looking at. Has to be called right after resolving. */
  try { controller?.setFocusBehavior('no-focus-change'); } catch { /* surface type without focus */ }
  stream.getVideoTracks().forEach(t => t.stop());
  const track = stream.getAudioTracks()[0];
  if (!track) {
    stream.getTracks().forEach(t => t.stop());
    throw new NoTabAudioError();
  }
  return new MediaStream([track]);
}

/* The picked device, or the default one when it is gone (fellBack) — falling
   back rather than refusing to start. Permission errors are not a missing
   device and go straight up. */
async function openStream(deviceId) {
  if (deviceId) {
    try {
      return { stream: await navigator.mediaDevices.getUserMedia({ audio: { ...PROCESSING_OFF, deviceId: { exact: deviceId } } }), fellBack: false };
    } catch (err) {
      if (err?.name !== 'OverconstrainedError' && err?.name !== 'NotFoundError') throw err;
    }
  }
  return { stream: await navigator.mediaDevices.getUserMedia({ audio: PROCESSING_OFF }), fellBack: !!deviceId };
}

/* Sample-rate constraints per backend:
   - Edge: requires 16kHz (higher rates yield no results).
   - Chrome: AudioContext follows the output device, but speech recognition only supports 8–48kHz; clamp outliers to 48kHz.
   - Custom STT: fixed 16kHz so the browser resamples and the worklet only converts to 16-bit (see docs/custom-stt.html). */
const EDGE_SAMPLE_RATE = 16000;
const STT_SAMPLE_RATE  = 16000;
const CHROME_MIN_RATE  = 8000;
const CHROME_MAX_RATE  = 48000;

function createContext(tap) {
  if (tap)    return new AudioContext({ sampleRate: STT_SAMPLE_RATE });
  if (isEdge) return new AudioContext({ sampleRate: EDGE_SAMPLE_RATE });
  const ctx = new AudioContext();
  if (ctx.sampleRate >= CHROME_MIN_RATE && ctx.sampleRate <= CHROME_MAX_RATE) return ctx;
  ctx.close();
  return new AudioContext({ sampleRate: CHROME_MAX_RATE });
}

/* The pause detector's denoiser (see audio-worklet.js). Fetched once and
   handed to each worklet as bytes; without it the detector reads the raw
   level. */
const RNNOISE_URL = new URL('./vendor/rnnoise.wasm', import.meta.url);
let rnnoiseBytes = null;

function loadRnnoise() {
  rnnoiseBytes ??= fetch(RNNOISE_URL)
    .then(r => (r.ok ? r.arrayBuffer() : null))
    .catch(() => null)
    .then((bytes) => { if (!bytes) rnnoiseBytes = null; return bytes; });   // a failure is retried next time
  return rnnoiseBytes;
}

/* The microphone (or the shared tab's clone) through the worklet into a track
   of its own. On failure the context is closed; the caller stops the
   microphone. */
async function buildGraph(stream, { reportLevel = false, tap = false } = {}) {
  const ctx = createContext(tap);
  try {
    if (ctx.state === 'suspended') await ctx.resume();
    const [rnnoise] = await Promise.all([loadRnnoise(), ctx.audioWorklet.addModule(WORKLET_URL)]);
    const node = new AudioWorkletNode(ctx, 'speech-input', {
      outputChannelCount: [1],
      processorOptions: { gateDb: PAUSE_GATE_DB, dropDb: PAUSE_DROP_DB, rnnoise, reportLevel, tap },
    });
    const dest = ctx.createMediaStreamDestination();
    dest.channelCount = 1;
    ctx.createMediaStreamSource(stream).connect(node).connect(dest);
    return { ctx, node, dest };
  } catch (err) {
    ctx.close();
    throw err;
  }
}

/**
 * Opens the device — or a clone of the shared tab while one is shared — and
 * builds the graph.
 * @param {object} opts
 * @param {string}   [opts.deviceId]  '' / undefined → the system default; ignored while a tab is shared
 * @param {Function} [opts.onPause]   what the recogniser hears went quiet
 * @param {Function} [opts.onShortPause] …went quiet briefly (150ms, a breath)
 * @param {Function} [opts.onSpeech]  …is speech (repeats while it is)
 * @param {Function} [opts.onGap]     a quiet stretch just ended, (ms, queuedMs) — diagnostics
 * @param {Function} [opts.onLag]     how far behind the recogniser is, (sec, rate) — diagnostics;
 *   every second while audio is queued, and once with 0 when caught up
 * @param {Function} [opts.onDenoise] whether the pause detector is denoising, (on, error) — diagnostics
 * @param {Function} [opts.onProbe]   one window of a probe (see probe below) — diagnostics
 * @param {Function} [opts.onEnded]   the device went away (or the tab's share was ended from the browser)
 * @param {Function} [opts.onPcm]     a custom STT server's feed: (ArrayBuffer) of 16kHz mono
 *   16-bit PCM, ~100ms each. Given, the graph runs at 16kHz for it.
 * @returns {Promise<{ track: MediaStreamTrack, label: string,
 *   tab: boolean, fellBack: boolean, hold: Function, release: Function, probe: Function, close: Function }>}
 */
export async function openAudioInput({ deviceId = '', onPause, onShortPause, onSpeech, onGap, onLag, onDenoise, onProbe, onEnded, onPcm } = {}) {
  const tab = hasTabShare();
  const { stream, fellBack } = tab
    ? { stream: new MediaStream(tabShare.getAudioTracks().map(t => t.clone())), fellBack: false }
    : await openStream(deviceId);

  const source = stream.getAudioTracks()[0];
  let graph;
  try {
    graph = await buildGraph(stream, { tap: !!onPcm });
  } catch (err) {
    source.stop();
    throw err;
  }
  const { ctx, node, dest } = graph;

  node.port.onmessage = ({ data }) => {
    if (data.type === 'pcm')    { onPcm?.(data.buf); return; }
    if (data.type === 'denoise') onDenoise?.(data.on, data.error);
    if (data.type === 'pause')  onPause?.();
    if (data.type === 'shortPause') onShortPause?.();
    if (data.type === 'speech') onSpeech?.();
    if (data.type === 'gap')    onGap?.(data.ms, data.queuedMs);
    if (data.type === 'lag')    onLag?.(data.sec, data.rate);
    if (data.type === 'probe')  onProbe?.(data);
  };

  let closed = false;
  source.addEventListener('ended', () => { if (!closed) onEnded?.(); });

  return {
    track:    dest.stream.getAudioTracks()[0],
    label:    source.label,
    tab,
    fellBack,
    hold:     () => node.port.postMessage('hold'),
    release:  () => node.port.postMessage('release'),
    /* Reports what the recogniser is fed from now on, in windows of fineMs
       for the first fineSec and of ms after; a new probe replaces the last. */
    probe:    (windows) => node.port.postMessage({ probe: windows }),
    close() {
      if (closed) return;
      closed = true;
      node.port.onmessage = null;
      source.stop();
      dest.stream.getTracks().forEach(t => t.stop());
      ctx.close();
    },
  };
}

/**
 * A level meter on the picked device, for the level test in settings. The same
 * graph as recognition, so it reads the level the pause detector goes by —
 * denoised unless the denoiser failed to load. Its track goes nowhere.
 * @returns {Promise<{ read: () => number, readRaw: () => number, denoised: () => boolean,
 *   label: string, fellBack: boolean, close: Function }>}
 *   read() is the detector's level in dBFS, readRaw() the microphone's, both
 *   smoothed over ~50ms.
 */
export async function openLevelMeter(deviceId = '') {
  const { stream, fellBack } = await openStream(deviceId);
  const source = stream.getAudioTracks()[0];
  let graph;
  try {
    graph = await buildGraph(stream, { reportLevel: true });
  } catch (err) {
    source.stop();
    throw err;
  }
  const { ctx, node, dest } = graph;

  const toDb = (meanSquare) => 10 * Math.log10(meanSquare + 1e-12);
  let raw = 0, judged = 0, denoised = false;
  node.port.onmessage = ({ data }) => {
    if (data.type === 'level')   ({ raw, judged } = data);
    if (data.type === 'denoise') denoised = data.on;
  };

  return {
    label: source.label,
    fellBack,
    read:     () => toDb(judged),
    readRaw:  () => toDb(raw),
    denoised: () => denoised,
    close() {
      node.port.onmessage = null;
      source.stop();
      dest.stream.getTracks().forEach(t => t.stop());
      ctx.close();
    },
  };
}
