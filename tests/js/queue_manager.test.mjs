/**
 * The plugin's own queue and the leader lease that keeps one tab in charge.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { QueueManager } from '../../web/core/queue_manager.js'

const LEADER_KEY = 'rh_taskqueue_leader'

function fakeStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  }
}

function withBrowser(fn) {
  const savedWindow = globalThis.window
  const savedChannel = globalThis.BroadcastChannel
  const storage = fakeStorage()
  globalThis.window = { localStorage: storage, addEventListener() {}, removeEventListener() {} }
  // Node has a BroadcastChannel too; it would keep the test runner alive.
  globalThis.BroadcastChannel = undefined
  try {
    return fn(storage)
  } finally {
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    if (savedChannel === undefined) delete globalThis.BroadcastChannel
    else globalThis.BroadcastChannel = savedChannel
  }
}

// A BroadcastChannel keeps the node process alive, so the channel is
// switched off while the queue is built.
function withoutChannel(fn) {
  const saved = globalThis.BroadcastChannel
  globalThis.BroadcastChannel = undefined
  try {
    return fn()
  } finally {
    if (saved === undefined) delete globalThis.BroadcastChannel
    else globalThis.BroadcastChannel = saved
  }
}

function makeQueue() {
  return withoutChannel(() => {
    const queue = new QueueManager({
      settings: { get: () => false },
      taskStore: { listLocal: async () => [] },
      onChange() {},
    })
    queue.tabId = 'tab-under-test'
    return queue
  })
}

test('a tab that lost the backend gives the leader lease back', () => {
  withBrowser((storage) => {
    const queue = makeQueue()
    queue._claimLeadership()
    assert.ok(storage.getItem(LEADER_KEY))
    queue.setConnected(false)
    assert.equal(storage.getItem(LEADER_KEY), null)
  })
})

test('a disconnected tab does not take the lease over', () => {
  withBrowser((storage) => {
    const queue = makeQueue()
    queue.setConnected(false)
    queue._heartbeat()
    assert.equal(storage.getItem(LEADER_KEY), null)
  })
})

test('a tab only ever releases its own lease', () => {
  withBrowser((storage) => {
    storage.setItem(LEADER_KEY, JSON.stringify({ id: 'another-tab', ts: Date.now() }))
    const queue = makeQueue()
    queue.setConnected(false)
    assert.ok(storage.getItem(LEADER_KEY), 'the other tab keeps the lease')
  })
})

test('the leader picks up a task that another tab queued', async () => {
  await withBrowser(async (storage) => {
    const shared = [
      {
        id: 'local-from-other-tab',
        status: 'plugin_queued',
        origin: 'plugin',
        createdAt: 1,
        snapshot: { prompt: { '1': { class_type: 'String Literal' } } },
      },
    ];
    const store = {
      listLocal: async () => shared,
      deleteLocal: async () => true,
    };
    const queue = new QueueManager({
      settings: { get: () => false },
      taskStore: store,
      onChange() {},
    })
    queue.tabId = 'tab-leader'
    queue._claimLeadership()
    assert.equal(queue.records.size, 0)
    await queue.mergeFromStore()
    const picked = queue.records.get('local-from-other-tab')
    assert.ok(picked, 'the task of the other tab is known now')
    assert.equal(picked.snapshot.prompt['1'].class_type, 'String Literal')
  })
})

test('a connected tab keeps the lease alive', () => {
  withBrowser((storage) => {
    const queue = makeQueue()
    queue._claimLeadership()
    queue._heartbeat()
    assert.ok(storage.getItem(LEADER_KEY))
  })
})

// -- the power policy ---------------------------------------------------

function makeDispatchQueue({ submitted, preSubmitLimit = 8 } = {}) {
  return withoutChannel(() => {
    const queue = new QueueManager({
      settings: {
        get: (key) => {
          if (key === 'preSubmitLimit') return preSubmitLimit
          return false
        },
      },
      taskStore: {
        listLocal: async () => [],
        deleteLocal: async () => true,
        putLocal: async () => true,
      },
      apiClient: {
        submitPrompt: async (payload) => {
          submitted.push(payload.prompt)
          // A real server hands out a fresh id every time.
          return { promptId: 'prompt-under-test-' + submitted.length }
        },
      },
      onChange() {},
      // The canvas has moved on since the task was queued.
      refreshSnapshot: async () => ({ prompt: { '1': { inputs: { steps: 42 } } } }),
    })
    queue.tabId = 'tab-dispatch'
    return queue
  })
}

test('the throttle is read from the backend spelling too', () => {
  const queue = makeQueue()
  queue.setPolicy({ concurrency: 1, throttle_seconds: 3 })
  assert.equal(queue.policy.throttleSeconds, 3)
  assert.equal(queue.policy.paused, false)
})

test('a task with its own policy uses that policy', () => {
  const queue = makeQueue()
  queue.setPolicy({ concurrency: 3, throttle_seconds: 0, mode: 'auto', level: 'silent' })
  queue.setModePolicies({
    standard: { concurrency: 1, throttle_seconds: 3, mode: 'standard', level: 'silent' },
    full: { concurrency: 3, throttle_seconds: 0, mode: 'full', level: 'silent' },
  })
  assert.equal(queue.decisionFor({ policy: 'standard' }).concurrency, 1)
  assert.equal(queue.decisionFor({ policy: 'standard' }).throttleSeconds, 3)
  assert.equal(queue.decisionFor({ policy: 'full' }).concurrency, 3)
  // a task that follows the current policy uses the global decision
  assert.equal(queue.decisionFor({ policy: 'follow' }).concurrency, 3)
  assert.equal(queue.decisionFor(null).concurrency, 3)
})

test('the dispatch hands the refreshed prompt to ComfyUI', async () => {
  await withBrowser(async () => {
    const submitted = []
    const queue = makeDispatchQueue({ submitted })
    queue._claimLeadership()
    await queue.enqueue({ prompt: { '1': { inputs: { steps: 1 } } }, name: 'test' })
    await queue.dispatch()
    assert.equal(submitted.length, 1)
    assert.equal(submitted[0]['1'].inputs.steps, 42)
  })
})

test('the dispatch stops when the video memory headroom is too small', async () => {
  await withBrowser(async () => {
    const submitted = []
    const queue = makeDispatchQueue({ submitted })
    queue.setPolicy({ concurrency: 3, throttle_seconds: 0, paused: true })
    queue._claimLeadership()
    await queue.enqueue({ prompt: { '1': { inputs: { steps: 1 } } }, name: 'test' })
    await queue.dispatch()
    assert.equal(submitted.length, 0)
  })
})

test('a low power task keeps the queue at one slot', async () => {
  await withBrowser(async () => {
    const submitted = []
    const queue = makeDispatchQueue({ submitted })
    queue.setPolicy({ concurrency: 3, throttle_seconds: 0, mode: 'auto', level: 'silent' })
    queue.setModePolicies({
      standard: { concurrency: 1, throttle_seconds: 0, mode: 'standard', level: 'silent' },
    })
    queue._claimLeadership()
    await queue.enqueue({ prompt: { '1': { inputs: { steps: 1 } } }, name: 'a', policy: 'standard' })
    await queue.enqueue({ prompt: { '1': { inputs: { steps: 1 } } }, name: 'b', policy: 'standard' })
    await queue.dispatch()
    assert.equal(submitted.length, 1)
  })
})

test('a full load task may use more slots', async () => {
  await withBrowser(async () => {
    const submitted = []
    const queue = makeDispatchQueue({ submitted })
    queue.setPolicy({ concurrency: 3, throttle_seconds: 0, mode: 'auto', level: 'silent' })
    queue.setModePolicies({
      full: { concurrency: 3, throttle_seconds: 0, mode: 'full', level: 'silent' },
    })
    queue._claimLeadership()
    await queue.enqueue({ prompt: { '1': { inputs: { steps: 1 } } }, name: 'a', policy: 'full' })
    await queue.enqueue({ prompt: { '1': { inputs: { steps: 1 } } }, name: 'b', policy: 'full' })
    await queue.dispatch()
    assert.equal(submitted.length, 2)
  })
})

test('two parallel dispatches do not break the concurrency limit', async () => {
  await withBrowser(async () => {
    const submitted = []
    const queue = makeDispatchQueue({ submitted })
    queue.setPolicy({ concurrency: 1, throttle_seconds: 0, mode: 'auto', level: 'silent' })
    queue._claimLeadership()
    await queue.enqueue({ prompt: { '1': { inputs: { steps: 1 } } }, name: 'a' })
    await queue.enqueue({ prompt: { '1': { inputs: { steps: 1 } } }, name: 'b' })
    // Two dispatches at once must not hand over more than one task.
    await Promise.all([queue.dispatch(), queue.dispatch()])
    assert.equal(submitted.length, 1)
  })
})

test('the pace waits between two handovers', async () => {
  const queue = makeQueue()
  queue.lastDispatchAt = Date.now()
  const started = Date.now()
  const waited = await queue._waitForPace(0.2)
  assert.equal(waited, true)
  assert.ok(Date.now() - started >= 180, 'the pause was not kept')
})

test('no pace means no wait', async () => {
  const queue = makeQueue()
  queue.lastDispatchAt = Date.now()
  const started = Date.now()
  const waited = await queue._waitForPace(0)
  assert.equal(waited, false)
  assert.ok(Date.now() - started < 80)
})
