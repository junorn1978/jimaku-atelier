/**
 * @file translate-gtx.js
 * @description Google translate-pa (translateHtml) provider — uses the same
 * endpoint as Chrome's built-in "Translate this page". "gtx" is a borrowed
 * nickname: this provider has posted to translateHtml since the first commit and
 * never called translate_a/single?client=gtx. The name is kept only because it is
 * a stored settings value (`translationMode`) and the `gtxCode` field in
 * language_config.json. Errors propagate to the caller.
 */

import { isDebugEnabled } from './logger.js';
import { getLang } from './languages.js';

/* Chrome's public "te_lib" translate-pa constants (not per-user secrets;
   update here if Google ever rotates them). Literals on purpose: a config file
   used to hold only these and was removed as an extra load step and failure
   path; the custom-URL engine already covers other endpoints. */
const GTX = {
  endpoint:  'https://translate-pa.googleapis.com/v1/translateHtml',
  apiKey:    'AIzaSyATBXajvzQLTDHEQbcpq0Ihe0vWDHmO520',
  clientTag: 'te_lib',
};

const REQUEST_TIMEOUT_MS = 10000;

/* --- low-level: fetch with timeout + exponential backoff on 429 / network --- */
async function fetchWithRetry(url, options, retries = 3, delay = 1000) {
  const ctrl = new AbortController();
  const timeoutId = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, { ...options, signal: ctrl.signal });
    clearTimeout(timeoutId);

    if (response.status === 429 && retries > 0) {
      if (isDebugEnabled()) console.warn('[gtx] 429 throttled, retrying', { retries, delay });
      await new Promise(r => setTimeout(r, delay));
      return fetchWithRetry(url, options, retries - 1, delay * 2);
    }
    return response;
  } catch (err) {
    clearTimeout(timeoutId);
    if (retries > 0 && err.name !== 'AbortError') {
      if (isDebugEnabled()) console.warn('[gtx] fetch failed, retrying', { error: err.message, retries });
      await new Promise(r => setTimeout(r, delay));
      return fetchWithRetry(url, options, retries - 1, delay * 2);
    }
    throw err;
  }
}

/* --- text utilities --- */

let _decoderEl = null;
function decodeHtmlEntities(str) {
  if (!str || str.indexOf('&') === -1) return str;
  if (!_decoderEl) _decoderEl = document.createElement('textarea');
  _decoderEl.innerHTML = str;
  return _decoderEl.value;
}

function normalizeLang(code, fallback) {
  let v = String(code ?? '').trim() || fallback;
  if (v === 'zh_TW') v = 'zh-TW';
  if (v === 'zh_CN') v = 'zh-CN';
  return v;
}

function getCode(langId) {
  return getLang(langId)?.gtxCode ?? langId;
}

/* --- core: one (text, sl, tl) call --- */
async function translateOne(text, sl, tl) {
  /* application/json+protobuf body shape:
        [[ [textArray], sourceLang, targetLang ], clientTag ]
     We only ever send a single text per call to keep the response shape
     trivial — one outer call per target language. */
  const body = JSON.stringify([[[text], sl, tl], GTX.clientTag]);

  const resp = await fetchWithRetry(GTX.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type':   'application/json+protobuf',
      'X-Goog-API-Key': GTX.apiKey,
    },
    body,
  });

  if (!resp.ok) throw new Error(`gtx HTTP ${resp.status}`);

  const data = await resp.json();
  if (Array.isArray(data) && Array.isArray(data[0])) {
    const raw = data[0].filter(s => typeof s === 'string').join('');
    return decodeHtmlEntities(raw);
  }
  return '';
}

/* --- public API --- */

/**
 * @param {string} text
 * @param {string[]} targetLangIds  positions are preserved; 'none' or '' yields ''
 * @param {string} sourceLangId
 * @returns {Promise<{translations: string[]} | null>}
 */
export async function translateGtx(text, targetLangIds, sourceLangId) {
  if (!text || text.trim() === '') return null;

  const sl = normalizeLang(getCode(sourceLangId), 'auto');

  const translations = await Promise.all(targetLangIds.map(async (tlId) => {
    if (!tlId || tlId === 'none') return '';
    const tl = normalizeLang(getCode(tlId), 'zh-TW');
    return translateOne(text, sl, tl);
  }));

  return { translations };
}
