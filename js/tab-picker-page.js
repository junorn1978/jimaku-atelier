/**
 * @file tab-picker-page.js
 * @description The tab-audio window (tab-picker.html), opened from the audio
 * source panel. It puts up the browser's share dialog — over this window
 * rather than the app window, which OBS often captures (js/audio-input.js
 * says why) — and hands the audio to the app window that opened it.
 *
 * The capture belongs to this window: closing it ends the share. So while
 * sharing it asks before closing, and it is the one place that names what is
 * shared (the app window does not, being on stream). Ending the share from
 * the app window closes this one from there.
 */

import { settings, subscribe, renotify } from './store.js';
import { setLanguage, getLanguage, applyTo, t } from './i18n.js';
import { initTheme } from './theme.js';
import { captureTabAudio, NoTabAudioError, ACCEPT_HOOK, CLOSE_HOOK, GONE_HOOK, CLOSING_FLAG } from './audio-input.js';
import { isDebugEnabled } from './logger.js';

/** @type {MediaStreamTrack|null} what this window handed over (the app window holds it) */
let sharedTrack = null;
/** Status line: an i18n key and what fills its {label}, re-read on a language switch. */
let message = { key: '', label: '', state: 'idle' };

let card, pickBtn, stopBtn, statusEl;

/** The app window that opened this one, while it is there to take a share. */
function appWindow() {
  const app = window.opener;
  try {
    if (app && !app.closed && typeof app[ACCEPT_HOOK] === 'function') return app;
  } catch { /* not ours any more */ }
  return null;
}

const sharing = () => sharedTrack?.readyState === 'live';

function render() {
  const live = sharing();
  pickBtn.textContent = t(live ? 'tabPicker.repick' : 'tabPicker.pick');
  pickBtn.classList.toggle('primary', !live);
  stopBtn.hidden = !live;
  card.dataset.state = message.state;
  statusEl.textContent = message.key ? t(message.key).replace('{label}', message.label) : '';
}

function say(key, state = 'idle', label = '') {
  message = { key, label, state };
  render();
}

async function pick() {
  const app = appWindow();
  if (!app) { say('tabPicker.noApp', 'error'); return; }
  pickBtn.disabled = true;   // no second dialog while this one is open
  try {
    const stream = await captureTabAudio();
    const track = stream.getAudioTracks()[0];
    /* The app window replaces a running share only now, with the new one in
       hand: picking again and cancelling leaves the old one alone. */
    app[ACCEPT_HOOK](stream);
    sharedTrack = track;
    /* Ended from the browser's side ("stop sharing", the tab closing). The
       app window hears it too and stops what it was doing. */
    track.addEventListener('ended', () => {
      if (sharedTrack !== track) return;
      sharedTrack = null;
      say('tabPicker.ended');
    });
    say('tabPicker.sharing', 'sharing', track.label || t('settings.mic.tab.option'));
  } catch (err) {
    /* Cancelling the dialog is the user's own call and needs no message. */
    if (err?.name === 'NotAllowedError') render();
    else if (err instanceof NoTabAudioError) say('settings.mic.tab.noAudio', 'error');
    else {
      if (isDebugEnabled()) console.warn('[tab-picker] share failed:', err);
      say('tabPicker.failed', 'error');
    }
  } finally {
    pickBtn.disabled = false;
  }
}

/* Stopping is the app window's to do (it holds the share, and closes this
   window with it). Without one there is nothing to stop but this window. */
function stop() {
  const app = appWindow();
  if (app && typeof app[CLOSE_HOOK] === 'function') app[CLOSE_HOOK]();
  else window.close();
}

async function init() {
  initTheme();
  await setLanguage(settings.uiLang || 'en');
  applyTo(document);

  card     = document.querySelector('.tab-picker-card');
  pickBtn  = document.getElementById('tab-picker-pick');
  stopBtn  = document.getElementById('tab-picker-stop');
  statusEl = document.getElementById('tab-picker-status');

  pickBtn.addEventListener('click', pick);
  stopBtn.addEventListener('click', stop);

  /* Closing this window ends the share, and recognition with it: asked
     first, unless the app window is the one closing it. */
  window.addEventListener('beforeunload', (e) => {
    if (sharing() && !window[CLOSING_FLAG]) e.preventDefault();
  });
  /* Closed anyway: the app window is told, so it can say why the share and
     recognition stopped. */
  window.addEventListener('pagehide', () => {
    if (!sharing() || window[CLOSING_FLAG]) return;
    try { appWindow()?.[GONE_HOOK]?.(); } catch { /* the app window is gone too */ }
  });

  /* Gone with the app window (it closes this one on pagehide; this is the
     fallback, e.g. a crash). */
  setInterval(() => { if (!appWindow()) window.close(); }, 1000);

  /* The interface language is switched in the app window; follow it here. */
  subscribe('uiLang', async (lang) => {
    if (!lang || lang === getLanguage()) return;
    await setLanguage(lang);
    renotify('uiLang');
    applyTo(document);
    render();
  });

  if (appWindow()) {
    say('');
    pickBtn.focus();
  } else {
    pickBtn.disabled = true;
    say('tabPicker.noApp', 'error');
  }
}

/* Revealed from .finally(), as the app window is (js/main.js). */
document.addEventListener('DOMContentLoaded', () => {
  init().finally(() => document.documentElement.classList.remove('is-booting'));
});
