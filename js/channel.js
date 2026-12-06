/**
 * @file channel.js
 * @description Window channel ID: 1 (default) or 2 (?ch=2), running as a separate
 * window for a second input (e.g. guest mic / call audio). Each window runs its
 * own recognition/translation; only same-origin shared resources need separation
 * (store.js, subtitle-window-protocol.js, obs.js, overlay.html). The subtitle
 * window inherits ?ch=2 from its own URL so each pair matches automatically.
 *
 * Two windows each calling recognition.start(track) don't interrupt each other
 * (measured on Chrome 155, 2026-10-09), so no cross-window coordination is needed.
 * Two at most: a third would be more than people can keep apart on stream.
 */

export const CHANNEL = new URLSearchParams(location.search).get('ch') === '2' ? 2 : 1;

/* Suffixes shared keys for channel 2; channel 1 keeps original names for backward compatibility. */
export function perChannel(name) {
  return CHANNEL === 2 ? `${name}-ch2` : name;
}
