/**
 * The two power buttons.
 *
 * They sit next to the plugin's own run button and queue a task the same
 * way; they only differ in the power policy the task is queued with:
 *
 *   low power - the queue keeps one task in flight, waits between two
 *               dispatches and leaves the CPU to the foreground program.
 *   full load - the queue may use more slots, as long as the video memory
 *               headroom and the heat level allow it.
 *
 * Both keep the resolution and the duration of the submit and replace the
 * seed, exactly like the normal run button.
 */

import { i18n as sharedI18n } from '../core/i18n.js';
import { RUN_BUTTON_CSS } from './run_button.js';

const STYLE_ID = 'rh-taskqueue-power-button-style';

const EXTRA_CSS = `
.rh-tq-run-btn--power { margin-left: 6px; }
.rh-tq-run-btn--lowpower { background: #2f5d8a; }
.rh-tq-run-btn--lowpower:hover { background: #37699b; }
.rh-tq-run-btn--full { background: #a8661f; }
.rh-tq-run-btn--full:hover { background: #bd7526; }
`;

export const POWER_BUTTONS = [
  {
    id: 'lowpower',
    mode: 'standard',
    icon: '🌙',
    labelKey: 'run.powerLow',
    tipKey: 'run.powerLowTip',
  },
  {
    id: 'full',
    mode: 'full',
    icon: '☀',
    labelKey: 'run.powerFull',
    tipKey: 'run.powerFullTip',
  },
];

export class PowerButtons {
  constructor({ onRun, i18n } = {}) {
    this.onRun = onRun || (() => {});
    this.i18n = i18n || sharedI18n;
    this.buttons = [];
    this.style = null;
    this.unsubscribe = null;
    this.observer = null;
  }

  t(key, params) {
    return this.i18n.t(key, params);
  }

  mount() {
    if (typeof document === 'undefined') return false;
    this._ensureStyle();
    if (!this.buttons.length) {
      for (const spec of POWER_BUTTONS) this._createButton(spec);
    }
    this._insert();
    this._observe();
    this.unsubscribe = this.i18n.subscribe(() => this.applyLanguage());
    return true;
  }

  unmount() {
    if (this.unsubscribe) this.unsubscribe();
    this.unsubscribe = null;
    if (this.observer) this.observer.disconnect();
    this.observer = null;
    for (const entry of this.buttons) {
      if (entry.button.parentNode) entry.button.parentNode.removeChild(entry.button);
    }
    this.buttons = [];
  }

  _ensureStyle() {
    if (this.style || document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = RUN_BUTTON_CSS + EXTRA_CSS;
    document.head.appendChild(style);
    this.style = style;
  }

  /**
   * Put the two buttons right behind the plugin's own run button.
   *
   * The run button is the anchor, so the three of them stay a group: the
   * run button, the low power button, the full load button.
   */
  _insert() {
    const runButton = document.querySelector('[data-testid="rh-taskqueue-run-button"]');
    const queueButton = document.querySelector('[data-testid="queue-button"]');
    const anchor = runButton || queueButton;
    if (!anchor || !anchor.parentNode) return false;
    let insertAfter = anchor;
    for (const entry of this.buttons) {
      if (entry.button.parentNode) entry.button.parentNode.removeChild(entry.button);
      insertAfter.parentNode.insertBefore(entry.button, insertAfter.nextSibling);
      insertAfter = entry.button;
    }
    return true;
  }

  /**
   * Are the three buttons in the right order?
   *
   * ComfyUI re-renders its toolbar, and the run button puts itself back on
   * its own - which would leave the two power buttons in front of it.
   */
  _isInPlace() {
    const runButton = document.querySelector('[data-testid="rh-taskqueue-run-button"]');
    if (!runButton || !this.buttons.length) return false;
    let previous = runButton;
    for (const entry of this.buttons) {
      if (previous.nextSibling !== entry.button) return false;
      previous = entry.button;
    }
    return true;
  }

  /**
   * Put the buttons back when ComfyUI re-renders its toolbar.
   */
  _observe() {
    if (this.observer || typeof MutationObserver === 'undefined') return;
    let pending = false;
    this.observer = new MutationObserver(() => {
      if (pending) return;
      pending = true;
      const restore = () => {
        pending = false;
        if (this._isInPlace()) return;
        this._insert();
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
      else setTimeout(restore, 0);
    });
    this.observer.observe(document.body, { childList: true, subtree: true });
  }

  _createButton(spec) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className =
      'rh-tq-run-btn rh-tq-run-btn--power rh-tq-run-btn--' + spec.id;
    button.dataset.testid = 'rh-taskqueue-power-' + spec.id;
    button.dataset.mode = spec.mode;

    const icon = document.createElement('span');
    icon.className = 'rh-tq-run-btn__icon';
    icon.textContent = spec.icon;

    const label = document.createElement('span');
    label.className = 'rh-tq-run-btn__label';
    label.textContent = this.t(spec.labelKey);

    button.appendChild(icon);
    button.appendChild(label);
    button.setAttribute('aria-label', this.t(spec.tipKey));
    button.addEventListener('click', () => {
      this.onRun(spec.mode);
    });

    this.buttons.push({ spec, button, label });
    return button;
  }

  applyLanguage() {
    for (const entry of this.buttons) {
      entry.label.textContent = this.t(entry.spec.labelKey);
      entry.button.setAttribute('aria-label', this.t(entry.spec.tipKey));
    }
  }
}
