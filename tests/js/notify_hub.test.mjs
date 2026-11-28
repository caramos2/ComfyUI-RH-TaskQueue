/**
 * The notification hub.
 *
 * The hub is what makes the sound switch complete: a task that another
 * extension started is announced by the same switch, the same duration
 * gate and the same merge window as a task the queue started itself.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Notifier } from '../../web/core/notifier.js'
import { NotifyHub, NOTIFY_HUB_VERSION } from '../../web/core/notify_hub.js'

function fakeSettings(values = {}) {
  const store = Object.assign(
    {
      soundEnabled: true,
      soundVolume: 0.3,
      soundMinDurationSeconds: 20,
      notifyEnabled: true,
      notifyOnFailure: true,
    },
    values
  )
  return { get: (key) => store[key] }
}

class FakeParam {
  constructor() {
    this.value = 0
  }
  setValueAtTime() {}
  exponentialRampToValueAtTime() {}
}

class FakeContext {
  constructor() {
    this.currentTime = 0
    this.state = 'running'
    this.destination = { name: 'destination' }
    this.oscillators = 0
    this.gains = 0
    this.limiters = 0
  }
  createGain() {
    this.gains += 1
    return { gain: new FakeParam(), connect() {} }
  }
  createOscillator() {
    this.oscillators += 1
    return {
      type: '',
      frequency: new FakeParam(),
      connect() {},
      start() {},
      stop() {},
    }
  }
  createDynamicsCompressor() {
    this.limiters += 1
    return {
      threshold: new FakeParam(),
      knee: new FakeParam(),
      ratio: new FakeParam(),
      attack: new FakeParam(),
      release: new FakeParam(),
      connect() {},
    }
  }
  resume() {
    return Promise.resolve()
  }
}

/** A desktop notification recorder. */
class FakeNotification {
  constructor(title, options) {
    this.title = title
    this.options = options
    FakeNotification.instances.push(this)
  }
}
FakeNotification.permission = 'granted'
FakeNotification.instances = []

/** Run a piece of code with a fake browser and a fake Notification. */
function withBrowser(fn) {
  const savedWindow = globalThis.window
  const savedNotification = globalThis.Notification
  const context = new FakeContext()
  globalThis.window = {
    AudioContext: function AudioContext() {
      return context
    },
  }
  globalThis.Notification = FakeNotification
  FakeNotification.instances = []
  try {
    return fn(context)
  } finally {
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    if (savedNotification === undefined) delete globalThis.Notification
    else globalThis.Notification = savedNotification
  }
}

function makeHub(settings = {}) {
  const store = fakeSettings(settings)
  const notifier = new Notifier(store)
  return { hub: new NotifyHub(notifier, store), notifier, context: null }
}

test('a task below the minimum duration does not ring', () => {
  withBrowser((context) => {
    const { hub } = makeHub()
    const result = hub.announce({
      id: 'fast-task',
      status: 'completed',
      durationSeconds: 5,
    })
    assert.equal(result.sound, false)
    assert.equal(context.oscillators, 0)
  })
})

test('a task at or above the minimum duration rings', () => {
  withBrowser((context) => {
    const { hub } = makeHub()
    const result = hub.announce({
      id: 'slow-task',
      status: 'completed',
      durationSeconds: 25,
    })
    assert.equal(result.sound, true)
    assert.equal(context.oscillators, 2)
  })
})

test('a task of unknown duration rings', () => {
  withBrowser((context) => {
    const { hub } = makeHub()
    const result = hub.announce({ id: 'unknown-task', status: 'completed' })
    assert.equal(result.sound, true)
  })
})

test('the duration gate silences the sound but not the desktop notification', () => {
  withBrowser(() => {
    const { hub } = makeHub()
    hub.announce({ id: 'fast-task', status: 'completed', durationSeconds: 5 })
    assert.equal(FakeNotification.instances.length, 1)
  })
})

test('the same task is only announced once', () => {
  withBrowser((context) => {
    const { hub } = makeHub()
    const first = hub.announce({
      id: 'same-task',
      status: 'completed',
      durationSeconds: 30,
    })
    const second = hub.announce({
      id: 'same-task',
      status: 'completed',
      durationSeconds: 30,
    })
    assert.equal(first.announced, true)
    assert.equal(second.announced, false)
    assert.equal(second.reason, 'duplicate')
    assert.equal(context.oscillators, 2)
  })
})

test('the switch silences every sound', () => {
  withBrowser((context) => {
    const { hub } = makeHub({ soundEnabled: false })
    const result = hub.announce({
      id: 'muted-task',
      status: 'completed',
      durationSeconds: 300,
    })
    assert.equal(result.sound, false)
    assert.equal(context.oscillators, 0)
  })
})

test('the switch also silences the preview', () => {
  withBrowser((context) => {
    const { hub } = makeHub({ soundEnabled: false })
    const result = hub.testSound()
    assert.equal(result.played, false)
    assert.equal(result.reason, 'soundDisabled')
    assert.equal(context.oscillators, 0)
  })
})

test('the preview sounds when the switch is on', () => {
  withBrowser((context) => {
    const { hub } = makeHub()
    const result = hub.testSound()
    assert.equal(result.played, true)
    assert.equal(context.oscillators, 2)
  })
})

test('a failed task rings the error tone even when it failed fast', () => {
  withBrowser((context) => {
    const { hub } = makeHub()
    const result = hub.announce({
      id: 'failed-task',
      status: 'failed',
      durationSeconds: 1,
      message: 'boom',
    })
    assert.equal(result.sound, true)
    assert.equal(context.oscillators, 2)
  })
})

test('a cancelled task stays quiet', () => {
  withBrowser((context) => {
    const { hub } = makeHub()
    const result = hub.announce({
      id: 'cancelled-task',
      status: 'cancelled',
      durationSeconds: 300,
    })
    assert.equal(result.sound, false)
    assert.equal(context.oscillators, 0)
  })
})

test('the hub reports its configuration', () => {
  const { hub } = makeHub()
  const config = hub.getConfig()
  assert.equal(config.version, NOTIFY_HUB_VERSION)
  assert.equal(config.soundEnabled, true)
  assert.equal(config.soundMinDurationSeconds, 20)
})

test('a zero minimum lets every task ring', () => {
  withBrowser((context) => {
    const { hub } = makeHub({ soundMinDurationSeconds: 0 })
    const result = hub.announce({
      id: 'tiny-task',
      status: 'completed',
      durationSeconds: 0.5,
    })
    assert.equal(result.sound, true)
  })
})
