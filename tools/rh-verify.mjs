#!/usr/bin/env node
/**
 * One command that verifies the low power run mode in a real browser.
 *
 * It has two halves:
 *
 *   1. the server half - the routes, the static files and the agent path,
 *      checked over HTTP without a browser,
 *   2. the browser half - the real page, the real buttons and the real
 *      clicks, driven through the Chrome DevTools Protocol.
 *
 * The browser half starts its own browser, so there is nothing to install
 * and nothing to prepare. The clicks are real mouse events, which matters
 * for the notification permission: only a trusted gesture may ask for it.
 *
 * Usage:
 *   node tools/rh-verify.mjs              # everything
 *   node tools/rh-verify.mjs --server URL # another ComfyUI
 *   node tools/rh-verify.mjs --no-browser # the server half only
 *
 * The script needs ComfyUI to be running. It never starts it and never
 * stops it: the server belongs to the user's own launcher.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const SELF_TEST_WORKFLOW = path.join(
  ROOT,
  'example_workflows',
  'zerogpu-selftest.api.json',
);

const args = process.argv.slice(2);
const SERVER = argValue('--server') || 'http://127.0.0.1:8188';
const WITH_BROWSER = !args.includes('--no-browser');

const SEL = {
  run: '[data-testid="rh-taskqueue-run-button"]',
  low: '[data-testid="rh-taskqueue-power-lowpower"]',
  full: '[data-testid="rh-taskqueue-power-full"]',
  policy: '[data-testid="rh-taskqueue-policy"]',
  seed: '[data-testid="rh-taskqueue-seed-policy"]',
};

function argValue(flag) {
  const index = args.indexOf(flag);
  if (index < 0 || index + 1 >= args.length) return null;
  return args[index + 1];
}

/** A JavaScript literal for a string, safe to paste into a page expression. */
function q(text) {
  return JSON.stringify(String(text));
}

const results = [];

function record(status, id, detail) {
  results.push({ status, id, detail: detail || '' });
  console.log(status.padEnd(5) + id.padEnd(24) + (detail || ''));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getJson(url, options) {
  try {
    const response = await fetch(url, options);
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch (err) {
      body = null;
    }
    return { status: response.status, body };
  } catch (err) {
    // A server that answers with half a body is a failure, not a crash.
    return { status: 0, body: null, error: err.message };
  }
}

// -- the server half ----------------------------------------------------

async function waitForServer() {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(SERVER + '/system_stats', {
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) return true;
    } catch (err) {
      /* not up yet */
    }
    await sleep(1000);
  }
  return false;
}

async function checkServer() {
  const health = await getJson(SERVER + '/rh_queue/health');
  if (health.status === 200 && health.body) {
    record('PASS', 'server-health', 'the plugin backend answers: ' + health.body.mode);
  } else {
    record('FAIL', 'server-health', 'the plugin backend did not answer');
    return false;
  }

  const policy = await getJson(SERVER + '/rh_queue/policy');
  const decision = policy.body && policy.body.decision;
  const decisions = policy.body && policy.body.decisions;
  if (decision && decisions && decisions.standard && decisions.full) {
    record(
      'PASS',
      'policy-decisions',
      'a decision for every mode (standard: ' +
        decisions.standard.concurrency +
        ' slot, full: ' +
        decisions.full.concurrency +
        ' slots)',
    );
  } else {
    record('FAIL', 'policy-decisions', 'the policy did not report every decision');
  }

  const precheck = await getJson(SERVER + '/rh_queue/policy/precheck');
  if (precheck.status === 200 && precheck.body && precheck.body.readings) {
    const readings = precheck.body.readings;
    record(
      'PASS',
      'policy-precheck',
      'the precheck reads the machine: ' +
        readings.temperature_c +
        'C, ' +
        readings.memory_used_mib +
        '/' +
        readings.memory_total_mib +
        ' MiB',
    );
  } else {
    record('FAIL', 'policy-precheck', 'the precheck did not answer');
  }

  const assets = [
    ['ui-power-buttons', '/extensions/ComfyUI-RH-TaskQueue/web/ui/power_buttons.js', 'rh-taskqueue-power-lowpower'],
    ['ui-lock-policy', '/extensions/ComfyUI-RH-TaskQueue/web/core/lock_policy.js', 'applyPartialFreeze'],
    ['ui-locale-zh', '/extensions/ComfyUI-RH-TaskQueue/web/locales/zh-CN.js', 'run.powerLow'],
    ['ui-locale-en', '/extensions/ComfyUI-RH-TaskQueue/web/locales/en.js', 'run.powerLow'],
  ];
  for (const [id, url, marker] of assets) {
    try {
      const response = await fetch(SERVER + url);
      const text = await response.text();
      if (response.ok && text.includes(marker)) {
        record('PASS', id, 'served and carries ' + marker);
      } else {
        record('FAIL', id, 'the file is missing ' + marker);
      }
    } catch (err) {
      record('FAIL', id, 'the file could not be fetched');
    }
  }

  try {
    const prompt = JSON.parse(fs.readFileSync(SELF_TEST_WORKFLOW, 'utf8'));
    const submit = await getJson(SERVER + '/rh_queue/power/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt }),
    });
    const promptId = submit.body && submit.body.prompt_id;
    if (submit.status === 200 && promptId) {
      record('PASS', 'agent-submit', 'the agent route took the task: ' + promptId);
      const deadline = Date.now() + 90000;
      let state = 'unknown';
      while (Date.now() < deadline) {
        const status = await getJson(
          SERVER +
            '/rh_queue/power/status?prompt_id=' +
            encodeURIComponent(promptId),
        );
        if (status.body && status.body.status && status.body.status !== 'unknown') {
          state = status.body.status;
          if (state === 'completed' || state === 'failed' || state === 'cancelled') break;
        }
        await sleep(2000);
      }
      if (state === 'completed') {
        record('PASS', 'agent-status', 'the task ran and finished: ' + state);
      } else {
        record('FAIL', 'agent-status', 'the task ended as: ' + state);
      }
    } else {
      record('FAIL', 'agent-submit', 'the agent route refused the task');
    }
  } catch (err) {
    record('FAIL', 'agent-submit', 'the self test workflow could not be read');
  }
  return true;
}

// -- the browser half ----------------------------------------------------

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function findBrowser() {
  const env = process.env;
  const roots = [
    env.PROGRAMFILES,
    env['PROGRAMFILES(X86)'],
    env.LOCALAPPDATA,
  ].filter(Boolean);
  const names = [
    ['Google', 'Chrome', 'Application', 'chrome.exe'],
    ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
  ];
  for (const root of roots) {
    for (const parts of names) {
      const candidate = path.join(root, ...parts);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

async function connect(port) {
  const deadline = Date.now() + 30000;
  let target = null;
  while (Date.now() < deadline && !target) {
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/json/list');
      const targets = await response.json();
      target = targets.find((item) => item.type === 'page') || null;
    } catch (err) {
      /* not listening yet */
    }
    if (!target) await sleep(500);
  }
  if (!target) throw new Error('the browser did not open a page');

  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('the browser refused the connection'));
  });

  let nextId = 0;
  const pending = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const entry = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  };

  return {
    send(method, params) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params: params || {} }));
      });
    },
    close() {
      try {
        socket.close();
      } catch (err) {
        /* ignore */
      }
    },
  };
}

async function evaluate(client, expression) {
  const result = await client.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || 'the page threw');
  }
  return result.result.value;
}

/** Click an element with a real mouse event, so it counts as a gesture. */
async function click(client, expression) {
  const rect = await evaluate(
    client,
    '(() => { const el = ' +
      expression +
      '; if (!el) return null; const r = el.getBoundingClientRect();' +
      ' return { x: r.left + r.width / 2, y: r.top + r.height / 2,' +
      ' w: r.width, h: r.height }; })()',
  );
  if (!rect || !rect.w || !rect.h) throw new Error('the element is not there');
  const common = { x: rect.x, y: rect.y, button: 'left', clickCount: 1 };
  await client.send('Input.dispatchMouseEvent', {
    ...common,
    type: 'mouseMoved',
    buttons: 0,
  });
  await client.send('Input.dispatchMouseEvent', {
    ...common,
    type: 'mousePressed',
    buttons: 1,
  });
  await client.send('Input.dispatchMouseEvent', {
    ...common,
    type: 'mouseReleased',
    buttons: 0,
  });
  await sleep(250);
}

async function waitFor(client, expression, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await evaluate(client, expression);
      if (value) return value;
    } catch (err) {
      /* the page is not ready yet */
    }
    await sleep(1000);
  }
  return null;
}

/** The drawer lives in a shadow root, so it needs a second step. */
const DRAWER = 'document.querySelector(".rh-tq-host") && document.querySelector(".rh-tq-host").shadowRoot';

async function checkBrowser() {
  const browser = findBrowser();
  if (!browser) {
    record('SKIP', 'browser-half', 'no Chrome or Edge was found on this machine');
    return;
  }
  const port = await findFreePort();
  // A profile of its own for this run. A profile that is still locked by a
  // browser that did not shut down would make the new one hand the command
  // over to the old one and open no page at all.
  const profile = path.join(
    os.tmpdir(),
    'rh-verify-profile-' + process.pid + '-' + Date.now(),
  );
  let child = null;
  let client = null;
  try {
    child = spawn(
      browser,
      [
        '--remote-debugging-port=' + port,
        '--user-data-dir=' + profile,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--window-size=1600,1000',
        SERVER,
      ],
      { stdio: 'ignore' },
    );
    client = await connect(port);
    await client.send('Runtime.enable');
    await client.send('Page.enable');

    const loaded = await waitFor(
      client,
      'Boolean(window.__rhTaskQueue && window.RHTaskQueue)',
      90000,
    );
    if (!loaded) {
      record('FAIL', 'browser-half', 'the plugin did not load in the page');
      return;
    }
    record('PASS', 'plugin-loaded', 'the extension is live in the page');

    const buttons = await evaluate(
      client,
      '(() => [' +
        JSON.stringify(['run', SEL.run]) +
        ', ' +
        JSON.stringify(['low', SEL.low]) +
        ', ' +
        JSON.stringify(['full', SEL.full]) +
        '].map((entry) => {' +
        '  const el = document.querySelector(entry[1]);' +
        '  if (!el) return { name: entry[0], found: false };' +
        '  const r = el.getBoundingClientRect();' +
        '  return { name: entry[0], found: true, w: r.width, h: r.height };' +
        '}))()',
    );
    const missing = buttons.filter((item) => !item.found || !item.w);
    if (missing.length) {
      record(
        'FAIL',
        'run-buttons',
        'missing or invisible: ' + missing.map((item) => item.name).join(', '),
      );
    } else {
      record('PASS', 'run-buttons', 'the run, low power and full load buttons are there');
    }

    for (const [id, selector, mode] of [
      ['lowpower-button', SEL.low, 'standard'],
      ['fullpower-button', SEL.full, 'full'],
    ]) {
      try {
        await click(
          client,
          'document.querySelector(' + q(selector) + ')',
        );
        const found = await waitFor(
          client,
          'window.__rhTaskQueue.queueManager.getAll().some((r) => r.policy === ' +
            q(mode) +
            ')',
          15000,
        );
        if (found) {
          record('PASS', id, 'the button queued a task with the mode ' + mode);
        } else {
          record('FAIL', id, 'the button did not queue a task with the mode ' + mode);
        }
      } catch (err) {
        record('FAIL', id, 'the button could not be clicked: ' + err.message);
      }
    }

    const selects = await evaluate(
      client,
      '(() => { const root = ' +
        DRAWER +
        '; if (!root) return null;' +
        ' return {' +
        '  policy: Boolean(root.querySelector(' +
        q(SEL.policy) +
        ')),' +
        '  seed: Boolean(root.querySelector(' +
        q(SEL.seed) +
        ')),' +
        ' }; })()',
    );
    if (selects && selects.policy && selects.seed) {
      record('PASS', 'drawer-selects', 'the run mode and the seed select are there');
    } else {
      record('FAIL', 'drawer-selects', 'the drawer is missing one of the two selects');
    }

    const seedSelect =
      '(() => { const root = ' +
      DRAWER +
      '; const select = root && root.querySelector(' +
      q(SEL.seed) +
      ');' +
      ' if (!select) return null;' +
      ' select.value = "fixed";' +
      ' select.dispatchEvent(new Event("change", { bubbles: true }));' +
      ' return window.__rhTaskQueue.settings.get("seedPolicy"); })()';
    try {
      const seedValue = await evaluate(client, seedSelect);
      if (seedValue === 'fixed') {
        record('PASS', 'seed-policy', 'the seed select changed the setting to fixed');
      } else {
        record('FAIL', 'seed-policy', 'the seed select did not change the setting');
      }
      await evaluate(
        client,
        '(() => { const root = ' +
          DRAWER +
          '; const select = root && root.querySelector(' +
          q(SEL.seed) +
          ');' +
          ' if (!select) return null;' +
          ' select.value = "random";' +
          ' select.dispatchEvent(new Event("change", { bubbles: true }));' +
          ' return true; })()',
      );
    } catch (err) {
      record('FAIL', 'seed-policy', 'the seed select could not be changed');
    }

    const policySelect =
      '(() => { const root = ' +
      DRAWER +
      '; const select = root && root.querySelector(' +
      q(SEL.policy) +
      ');' +
      ' if (!select) return null;' +
      ' select.value = "standard";' +
      ' select.dispatchEvent(new Event("change", { bubbles: true }));' +
      ' return true; })()';
    try {
      await evaluate(client, policySelect);
      let mode = null;
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const policy = await getJson(SERVER + '/rh_queue/policy');
        if (policy.body && policy.body.mode) {
          mode = policy.body.mode;
          if (mode === 'standard') break;
        }
        await sleep(1000);
      }
      if (mode === 'standard') {
        record('PASS', 'run-mode-select', 'the run mode select reached the backend');
      } else {
        record('FAIL', 'run-mode-select', 'the backend still reports: ' + mode);
      }
      await evaluate(
        client,
        '(() => { const root = ' +
          DRAWER +
          '; const select = root && root.querySelector(' +
          q(SEL.policy) +
          ');' +
          ' if (!select) return null;' +
          ' select.value = "auto";' +
          ' select.dispatchEvent(new Event("change", { bubbles: true }));' +
          ' return true; })()',
      );
    } catch (err) {
      record('FAIL', 'run-mode-select', 'the run mode select could not be changed');
    }

    try {
      const freeze = await evaluate(
        client,
        '(async () => {' +
          '  const manager = window.__rhTaskQueue.queueManager;' +
          '  const record = manager.getAll().find((r) => r.policy === "standard");' +
          '  if (!record) return { error: "no queued task" };' +
          '  const before = record.snapshot.prompt;' +
          '  const out = await window.__rhTaskQueue.refreshQueuedSnapshot(record);' +
          '  const locked = record.snapshot.locked || {};' +
          '  const lockedHeld = Object.keys(locked).every((key) => {' +
          '    const parts = key.split(".");' +
          '    const node = out.prompt[parts[0]];' +
          '    return node && node.inputs && node.inputs[parts[1]] === locked[key];' +
          '  });' +
          '  const seeds = [];' +
          '  for (const [nodeId, node] of Object.entries(out.prompt)) {' +
          '    for (const [field, value] of Object.entries(node.inputs || {})) {' +
          '      if (field !== "seed" && field !== "noise_seed") continue;' +
          '      seeds.push({ before: before[nodeId].inputs[field], after: value });' +
          '    }' +
          '  }' +
          '  return { lockedCount: Object.keys(locked).length, lockedHeld, seeds };' +
          '})()',
      );
      if (freeze && !freeze.error && freeze.lockedCount > 0 && freeze.lockedHeld) {
        record(
          'PASS',
          'partial-freeze',
          'the resolution and the duration stayed (' +
            freeze.lockedCount +
            ' locked fields)',
        );
      } else if (freeze && freeze.lockedCount === 0) {
        record(
          'SKIP',
          'partial-freeze',
          'the queued workflow has no resolution field to hold',
        );
      } else {
        record('FAIL', 'partial-freeze', 'the queued task did not keep its locked fields');
      }
      if (freeze && freeze.seeds && freeze.seeds.length) {
        const fresh = freeze.seeds.every(
          (item) => item.before === undefined || item.before !== item.after,
        );
        if (fresh) {
          record('PASS', 'fresh-seed', 'the seed is a new one for every dispatch');
        } else {
          record('FAIL', 'fresh-seed', 'the seed did not change');
        }
      } else {
        record('SKIP', 'fresh-seed', 'the queued workflow has no seed field');
      }
    } catch (err) {
      record('FAIL', 'partial-freeze', 'the queued task could not be checked');
    }

    const permission = await evaluate(
      client,
      'typeof Notification === "undefined" ? "unsupported" : Notification.permission',
    );
    record(
      'INFO',
      'notification-permission',
      'the browser says: ' +
        permission +
        (permission === 'default'
          ? ' - the permission bubble waits for a human, see the checklist'
          : ''),
    );
    try {
      const toast = await evaluate(
        client,
        '(() => {' +
          '  const controller = window.__rhTaskQueue;' +
          '  const shown = controller.notifyFallback({ announced: true }, "success", "00:30", 2);' +
          '  const cards = document.querySelectorAll("#rh-taskqueue-toasts .rh-tq-toast");' +
          '  return { shown, count: cards.length, text: cards.length ? cards[0].textContent : "" };' +
          '})()',
      );
      if (permission === 'granted') {
        record(
          'PASS',
          'toast-fallback',
          'the permission is granted, so the system notification takes over',
        );
      } else if (toast && toast.count > 0) {
        record('PASS', 'toast-fallback', 'the in page toast appeared: ' + toast.text);
      } else {
        record('FAIL', 'toast-fallback', 'no toast appeared while the permission is missing');
      }
    } catch (err) {
      record('FAIL', 'toast-fallback', 'the toast could not be checked');
    }

    try {
      await evaluate(
        client,
        '(() => { const controller = window.__rhTaskQueue;' +
          ' controller.drawer.flashHint("drawer.control.notifyDenied");' +
          ' return true; })()',
      );
      const hint = await evaluate(
        client,
        '(() => { const root = ' +
          DRAWER +
          '; const hint = root && root.querySelector(".rh-tq-hint");' +
          ' return hint ? { flash: hint.dataset.flash || "", text: hint.textContent } : null; })()',
      );
      if (hint && hint.flash === '1' && hint.text) {
        record('PASS', 'denied-hint', 'the drawer explains the refusal: ' + hint.text);
      } else {
        record('FAIL', 'denied-hint', 'the drawer did not explain the refusal');
      }
    } catch (err) {
      record('FAIL', 'denied-hint', 'the hint could not be checked');
    }
  } catch (err) {
    record('FAIL', 'browser-half', 'the browser could not be driven: ' + err.message);
  } finally {
    if (client) client.close();
    if (child) {
      // The whole tree, not just the launcher: a browser that stays behind
      // would hold its profile and the next run would find no page.
      try {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
        });
      } catch (err) {
        try {
          child.kill();
        } catch (inner) {
          /* ignore */
        }
      }
    }
  }
}

// -- the report ----------------------------------------------------------

async function main() {
  console.log('ComfyUI-RH-TaskQueue - verification of the low power run mode');
  console.log('server: ' + SERVER);
  console.log('');

  const up = await waitForServer();
  if (!up) {
    console.log('ComfyUI is not answering on ' + SERVER + '.');
    console.log(
      'Start it with your own launcher first - this script never starts it.',
    );
    process.exit(2);
  }

  await checkServer();
  if (WITH_BROWSER) {
    console.log('');
    await checkBrowser();
  }

  const failed = results.filter((item) => item.status === 'FAIL');
  const skipped = results.filter((item) => item.status === 'SKIP');
  const passed = results.filter((item) => item.status === 'PASS');
  console.log('');
  console.log(
    passed.length +
      ' passed, ' +
      failed.length +
      ' failed, ' +
      skipped.length +
      ' skipped',
  );
  if (failed.length) {
    console.log('');
    for (const item of failed) {
      console.log('FAILED: ' + item.id + ' - ' + item.detail);
    }
    console.log('');
    console.log('The checklist in docs/handoff says what to do with each one.');
    process.exit(1);
  }
  if (skipped.length) {
    console.log('');
    console.log('The skipped ones need a human - see the checklist.');
  }
  console.log('');
  console.log('Everything that could be checked automatically is fine.');
}

main().catch((err) => {
  console.error('the verification itself failed: ' + (err && err.message));
  process.exit(3);
});
