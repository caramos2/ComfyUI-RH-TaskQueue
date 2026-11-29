/**
 * In-page toasts.
 *
 * The desktop notification needs the browser's permission, and the browser
 * only grants it from a user gesture. Until that happens the task end never
 * reaches the notification bar, so a toast in the corner of the page says
 * it instead - it needs no permission at all.
 *
 * The toast lives in the light DOM on purpose: the drawer sits inside a
 * shadow root that is anchored to the right edge, and a toast that follows
 * the drawer would be covered by it.
 */

const CONTAINER_ID = 'rh-taskqueue-toasts';
const STYLE_ID = 'rh-taskqueue-toast-style';
const DEFAULT_DURATION_MS = 7000;

const CSS = `
.rh-tq-toast {
  min-width: 240px;
  max-width: 340px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid #3a3a3a;
  background: #1f1f1f;
  color: #e6e6e6;
  box-shadow: 0 6px 22px rgba(0, 0, 0, 0.5);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  font-size: 12px;
  line-height: 1.55;
  pointer-events: auto;
  cursor: pointer;
  animation: rh-tq-toast-in 0.18s ease-out;
}
.rh-tq-toast--success { border-left: 3px solid #59c98a; }
.rh-tq-toast--failure { border-left: 3px solid #e06c6c; }
.rh-tq-toast__title { font-weight: 600; color: #ffffff; margin-bottom: 3px; }
.rh-tq-toast__body { color: #c3c3c3; white-space: pre-wrap; word-break: break-word; }
@keyframes rh-tq-toast-in {
  from { opacity: 0; transform: translateX(16px); }
  to { opacity: 1; transform: translateX(0); }
}
`;

function ensureStyle() {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (document.head || document.body).appendChild(style);
}

function ensureContainer() {
  if (typeof document === 'undefined') return null;
  ensureStyle();
  let container = document.getElementById(CONTAINER_ID);
  if (container) return container;
  container = document.createElement('div');
  container.id = CONTAINER_ID;
  container.style.cssText =
    'position:fixed;right:16px;bottom:16px;z-index:10020;display:flex;' +
    'flex-direction:column;gap:8px;pointer-events:none;';
  document.body.appendChild(container);
  return container;
}

/**
 * Should a toast be shown when the desktop notification did not go out?
 *
 * The desktop notification takes over as soon as the browser granted the
 * permission. Without that permission the toast is the only way to say
 * something - unless the user turned the plugin's notifications off, which
 * is a deliberate silence.
 */
export function shouldToast({ permissionState, notifyEnabled } = {}) {
  if (permissionState === 'granted') return false;
  if (notifyEnabled === false) return false;
  return true;
}

/** Show one toast in the corner of the page. */
export function showToast({ title, body, kind = 'success', duration = DEFAULT_DURATION_MS } = {}) {
  const container = ensureContainer();
  if (!container) return false;
  try {
    const card = document.createElement('div');
    card.className = 'rh-tq-toast rh-tq-toast--' + (kind === 'failure' ? 'failure' : 'success');

    const heading = document.createElement('div');
    heading.className = 'rh-tq-toast__title';
    heading.textContent = title || '';
    card.appendChild(heading);

    if (body) {
      const text = document.createElement('div');
      text.className = 'rh-tq-toast__body';
      text.textContent = body;
      card.appendChild(text);
    }

    let timer = null;
    const dismiss = () => {
      if (timer) clearTimeout(timer);
      if (card.parentNode) card.parentNode.removeChild(card);
    };
    card.addEventListener('click', dismiss);
    container.appendChild(card);

    // Three at most: a burst of finished tasks should not bury the page.
    while (container.children.length > 3) {
      container.removeChild(container.children[0]);
    }
    if (duration > 0) timer = setTimeout(dismiss, duration);
    return true;
  } catch (err) {
    return false;
  }
}
