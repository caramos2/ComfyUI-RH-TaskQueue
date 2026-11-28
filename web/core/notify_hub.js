import { i18n as sharedI18n } from './i18n.js';
import { formatDuration } from './task_model.js';

/**
 * The notification hub.
 *
 * Every sound and every desktop notification of this plugin goes through
 * the hub, and other extensions may hand their own task results to it as
 * well. That is what makes the sound switch complete: a task that another
 * extension started is announced by the same switch, the same duration
 * gate and the same merge window as a task the queue started itself.
 *
 * The public surface is tiny on purpose:
 *
 *   window.RHTaskQueue.announce({
 *     id: 'the prompt id',
 *     status: 'completed' | 'failed' | 'cancelled',
 *     durationSeconds: 12.3,
 *     outputCount: 2,
 *     message: 'the error text',
 *     source: 'the name of the caller',
 *   })
 *
 * The id is the dedupe key. The same task is usually reported twice - by
 * the queue and by the extension that started it - and it must only be
 * announced once.
 */

export const NOTIFY_HUB_VERSION = '0.2.0';

export class NotifyHub {
  constructor(notifier, settings, i18n) {
    this.notifier = notifier;
    this.settings = settings;
    this.i18n = i18n || sharedI18n;
    this.sources = new Map();
    this.anonCounter = 0;
  }

  t(key, params) {
    return this.i18n.t(key, params);
  }

  /**
   * Announce the result of a task.
   *
   * Returns what happened: whether the task was announced at all, whether
   * a sound was played and whether a desktop notification was raised.
   */
  announce(payload = {}) {
    const status = payload.status || 'completed';
    const source = payload.source || 'unknown';
    const id =
      payload.id !== undefined && payload.id !== null && payload.id !== ''
        ? String(payload.id)
        : 'annonymous-' + ++this.anonCounter;

    if (this.notifier.isNotified(id)) {
      return {
        announced: false,
        reason: 'duplicate',
        sound: false,
        notification: false,
        source,
      };
    }

    const durationText =
      payload.durationText || formatDuration(payload.durationSeconds);
    this.sources.set(id, source);

    if (status === 'completed') {
      const result = this.notifier.announceSuccess(
        { id },
        {
          durationText,
          outputCount: payload.outputCount || 0,
          durationSeconds: payload.durationSeconds,
        },
      );
      return Object.assign({ source }, result);
    }

    const result = this.notifier.announceFailure(
      { id },
      {
        durationText,
        message: payload.message,
        durationSeconds: payload.durationSeconds,
        // A cancelled task is not an error: it stays quiet.
        silent: status !== 'failed',
      },
    );
    return Object.assign({ source }, result);
  }

  /**
   * Play the preview sound.
   *
   * The switch covers the preview as well, so the caller has to tell the
   * user why nothing was heard.
   */
  testSound() {
    if (!this.settings.get('soundEnabled')) {
      return { played: false, reason: 'soundDisabled' };
    }
    const played = this.notifier.playChime({ force: true });
    return { played, reason: played ? 'played' : 'noAudio' };
  }

  isSoundEnabled() {
    return Boolean(this.settings.get('soundEnabled'));
  }

  /** The configuration another extension may want to read. */
  getConfig() {
    return {
      version: NOTIFY_HUB_VERSION,
      soundEnabled: this.isSoundEnabled(),
      soundVolume: Number(this.settings.get('soundVolume')) || 0,
      soundMinDurationSeconds: this.notifier.minDurationSeconds(),
      notifyEnabled: Boolean(this.settings.get('notifyEnabled')),
      notifyOnFailure: Boolean(this.settings.get('notifyOnFailure')),
    };
  }
}
