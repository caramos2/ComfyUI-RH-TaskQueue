import { i18n as sharedI18n } from './i18n.js';

/**
 * Sound and desktop notifications.
 *
 * Four rules shape this module:
 *   - a prompt_id may only ever produce one notification, no matter whether
 *     the websocket or the poller noticed the finish first,
 *   - the AudioContext may only be created or resumed from a user gesture,
 *     because browsers block audio otherwise,
 *   - several tasks often finish within the same second, so the chimes are
 *     merged into one. Playing them all at once sums their amplitude and
 *     clips into a blast,
 *   - the sound switch is absolute: every sound this plugin makes - the
 *     completion chime, the error tone and the preview - goes through it.
 *
 * A task that finished faster than the configured minimum stays silent.
 * That gate only silences the completion chime: an error has to be heard
 * even when the task died within a second.
 */

/**
 * How long a chime keeps the room to itself.
 *
 * The window is longer than the chime itself (about half a second), so two
 * chimes can never overlap.
 */
export const CHIME_MERGE_WINDOW_MS = 1200;

/** The two tones of the completion chime. */
export const CHIME_TONES = [880, 1174.66];

/** The two tones of the error tone. They fall instead of rising. */
export const ERROR_TONES = [440, 349.23];

/**
 * Gate for the completion chime.
 *
 * The first chime inside a window sounds; every chime that follows within
 * that window is merged into it instead of being played on top of it.
 */
export class ChimeGate {
  constructor(windowMs = CHIME_MERGE_WINDOW_MS) {
    this.windowMs = windowMs;
    this.lastPlayedAt = null;
    this.mergedCount = 0;
  }

  /**
   * Ask whether a chime may sound now.
   *
   * Returns true when it may (and the window restarts), false when it is
   * merged into the chime that just played.
   */
  request(now = Date.now()) {
    if (this.lastPlayedAt === null || now - this.lastPlayedAt >= this.windowMs) {
      this.lastPlayedAt = now;
      this.mergedCount = 0;
      return true;
    }
    this.mergedCount += 1;
    return false;
  }

  /** Sound anyway (the test button) and restart the window. */
  force(now = Date.now()) {
    this.lastPlayedAt = now;
    this.mergedCount = 0;
  }
}

export class Notifier {
  constructor(settings, i18n) {
    this.settings = settings;
    this.i18n = i18n || sharedI18n;
    this.context = null;
    this.notified = new Set();
    this.chimeGate = new ChimeGate();
    this.bus = null;
    this.busContext = null;
    this.gestureBound = false;
  }

  unlock() {
    if (typeof window === 'undefined') return null;
    if (!this.context) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      try {
        this.context = new Ctx();
      } catch (err) {
        return null;
      }
    }
    if (this.context.state === 'suspended') {
      this.context.resume().catch(() => {});
    }
    return this.context;
  }

  /**
   * Open the audio as soon as the user touches the page.
   *
   * A browser only lets an AudioContext start inside a user gesture. If
   * the context is created later - by a task that finished in the
   * background - it stays suspended and the chime is silent forever.
   * The first click or key press anywhere in ComfyUI therefore opens it.
   */
  installGestureUnlock(onFirstGesture) {
    if (this.gestureBound || typeof window === 'undefined') return false;
    if (typeof window.addEventListener !== 'function') return false;
    let gestureDone = false;
    const unlock = () => {
      if (!gestureDone && typeof onFirstGesture === 'function') {
        gestureDone = true;
        // The browser only grants the notification permission from inside a
        // user gesture, so this is the one chance to ask for it.
        try {
          onFirstGesture();
        } catch (err) {
          /* the gesture handler must never break the page */
        }
      }
      const context = this.unlock();
      if (context && context.state === 'running') {
        window.removeEventListener('pointerdown', unlock, true);
        window.removeEventListener('keydown', unlock, true);
        this.gestureBound = false;
      }
    };
    window.addEventListener('pointerdown', unlock, true);
    window.addEventListener('keydown', unlock, true);
    this.gestureBound = true;
    return true;
  }

  /**
   * The shared output bus of every chime.
   *
   * All chimes run through one compressor, so even the rare case where two
   * of them do overlap is smoothed instead of clipping. The threshold sits
   * above the normal chime level, so a single chime is not touched at all.
   */
  _bus(context) {
    if (this.bus && this.busContext === context) return this.bus;
    try {
      const bus = context.createGain();
      const limiter = context.createDynamicsCompressor();
      limiter.threshold.value = -6;
      limiter.knee.value = 6;
      limiter.ratio.value = 12;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.25;
      bus.connect(limiter);
      limiter.connect(context.destination);
      this.bus = bus;
      this.busContext = context;
      return bus;
    } catch (err) {
      this.bus = context.destination;
      this.busContext = context;
      return context.destination;
    }
  }

  /**
   * The shortest task that is still allowed to ring the completion chime.
   * Zero means every finished task rings.
   */
  minDurationSeconds() {
    const value = Number(this.settings.get('soundMinDurationSeconds'));
    if (!Number.isFinite(value) || value < 0) return 0;
    return value;
  }

  /**
   * May a task of this duration ring the completion chime?
   *
   * A task whose duration is unknown is allowed to ring: the gate exists
   * to silence the fast tasks, and an unknown duration is no evidence of a
   * fast task.
   */
  allowsChime(durationSeconds) {
    const limit = this.minDurationSeconds();
    if (limit <= 0) return true;
    const duration = Number(durationSeconds);
    if (!Number.isFinite(duration)) return true;
    return duration >= limit;
  }

  /**
   * Play a sound.
   *
   * options.force   - ignore the merge window and the duration gate
   * options.kind    - 'error' for the error tone
   * options.durationSeconds - the duration of the task the sound belongs to
   */
  playChime(options = {}) {
    // The switch is absolute: it covers the completion chime, the error
    // tone and the preview alike.
    if (!this.settings.get('soundEnabled')) return false;
    const context = this.unlock();
    if (!context) return false;

    const isError = options.kind === 'error';
    if (!options.force && !isError && !this.allowsChime(options.durationSeconds)) {
      console.info(
        '[rh_queue] finished in ' +
          options.durationSeconds +
          's, below the sound minimum of ' +
          this.minDurationSeconds() +
          's',
      );
      return false;
    }

    const stamp = Date.now();
    if (options.force || isError) {
      // The error tone must not be swallowed by the merge window, so it
      // always sounds and restarts the window.
      this.chimeGate.force(stamp);
    } else if (!this.chimeGate.request(stamp)) {
      // Several tasks finished at the same moment. One chime carries them:
      // stacking the tones would sum their amplitude and burst.
      console.info(
        '[rh_queue] merged ' + this.chimeGate.mergedCount + ' chimes into one',
      );
      return false;
    }

    const now = context.currentTime;
    const volume = Math.max(0.01, Math.min(1, Number(this.settings.get('soundVolume')) || 0.3));

    const gain = context.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(volume, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.5);
    gain.connect(this._bus(context));

    const tones = isError ? ERROR_TONES : CHIME_TONES;
    tones.forEach((frequency, index) => {
      const oscillator = context.createOscillator();
      oscillator.type = isError ? 'triangle' : 'sine';
      oscillator.frequency.value = frequency;
      oscillator.connect(gain);
      const start = now + index * 0.13;
      oscillator.start(start);
      oscillator.stop(start + 0.24);
    });
    return true;
  }

  isNotified(id) {
    return this.notified.has(id);
  }

  markNotified(id) {
    this.notified.add(id);
    return true;
  }

  notify(title, body, tag) {
    if (typeof Notification === 'undefined') return false;
    if (Notification.permission !== 'granted') return false;
    try {
      new Notification(title, { body, tag });
      return true;
    } catch (err) {
      return false;
    }
  }

  async requestPermission() {
    if (typeof Notification === 'undefined') return 'unsupported';
    if (Notification.permission === 'granted') return 'granted';
    if (Notification.permission === 'denied') return 'denied';
    try {
      return await Notification.requestPermission();
    } catch (err) {
      return 'denied';
    }
  }

  permissionState() {
    if (typeof Notification === 'undefined') return 'unsupported';
    return Notification.permission;
  }

  /** Translate through the shared language layer. */
  t(key, params) {
    return this.i18n.t(key, params);
  }

  /**
   * Report a finished task.
   *
   * The desktop notification is raised for every finished task; only the
   * chime obeys the duration gate. Returns what actually happened, which
   * keeps the caller from announcing the same task twice.
   */
  announceSuccess(record, { durationText, outputCount, durationSeconds } = {}) {
    const id = record.id;
    if (this.isNotified(id)) return { announced: false, reason: 'duplicate', sound: false, notification: false };
    this.markNotified(id);
    const sound = this.playChime({ durationSeconds });
    const notification = this.notify(
      this.t('notify.successTitle'),
      this.t('notify.successBody', { duration: durationText || '--:--', count: outputCount || 0 }),
      'rh-taskqueue-' + id,
    );
    return { announced: true, sound, notification };
  }

  /**
   * Report a task that ended badly.
   *
   * The error tone is not silenced by the duration gate, but a cancelled
   * task stays quiet - nobody wants a tone for a task they stopped.
   */
  announceFailure(record, { durationText, message, silent } = {}) {
    const id = record.id;
    if (this.isNotified(id)) return { announced: false, reason: 'duplicate', sound: false, notification: false };
    this.markNotified(id);
    const sound = silent ? false : this.playChime({ kind: 'error' });
    let notification = false;
    if (this.settings.get('notifyOnFailure')) {
      notification = this.notify(
        this.t('notify.failureTitle'),
        this.t('notify.failureBody', {
          duration: durationText || '--:--',
          message: message || this.t('notify.unknownError'),
        }),
        'rh-taskqueue-' + id,
      );
    }
    return { announced: true, sound, notification };
  }
}
