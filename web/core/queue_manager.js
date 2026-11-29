/**
 * The plugin's own submission queue.
 *
 * ComfyUI executes one prompt at a time. The "pre-submit limit" therefore
 * does NOT create parallel GPU work: it controls how many tasks the plugin
 * hands to ComfyUI ahead of time. Anything above the limit waits in the
 * plugin's own list and is released when a slot frees up.
 *
 * Only plugin-originated tasks are counted against the limit; tasks queued
 * through the native Queue Prompt button are none of our business.
 */

import { STATUS } from './task_model.js';
import { computeSignature } from './fingerprint.js';

const LEADER_KEY = 'rh_taskqueue_leader';
const LEADER_TTL = 8000;
const LEADER_HEARTBEAT = 2500;
const CHANNEL_NAME = 'rh-taskqueue';

function makeId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return 'local-' + crypto.randomUUID();
  return 'local-' + Date.now() + '-' + Math.floor(Math.random() * 1e9);
}

function nowMs() {
  return Date.now();
}

export class QueueManager {
  constructor({ apiClient, taskStore, settings, onChange, refreshSnapshot }) {
    this.apiClient = apiClient;
    this.taskStore = taskStore;
    this.settings = settings;
    this.onChange = onChange || (() => {});
    // Called right before a task is handed to ComfyUI. It returns the
    // prompt the task really runs with.
    this.refreshSnapshot = refreshSnapshot || null;
    // The power policy may lower the pre-submit limit and slow the
    // dispatch down, so the queue never outruns the machine.
    this.policy = {
      concurrency: 0,
      throttleSeconds: 0,
      mode: 'auto',
      level: 'silent',
      paused: false,
    };
    // The decision of every explicit mode, so a task that asks for the
    // standard or the full load gets exactly that.
    this.modePolicies = {};
    // The moment of the last handover to ComfyUI.
    this.lastDispatchAt = 0;
    // The tasks that are being handed over right now. A slow handover must
    // not be started a second time by a dispatch that runs in parallel.
    this.submitting = new Set();
    this.records = new Map();
    this.tabId = makeId();
    this.timer = null;
    this.channel = null;
    // Whether this tab can still reach the backend. A tab that lost the
    // server must not keep the leader lease, or the other tabs starve.
    this.connected = true;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        this.channel = new BroadcastChannel(CHANNEL_NAME);
        this.channel.onmessage = (event) => {
          const data = event.data;
          if (!data) return;
          if (data.type === 'state-changed') {
            this.onChange();
            return;
          }
          if (data.type === 'task-submitted') {
            // Another tab took this task out of the shared queue. Drop our
            // copy so the card does not stay stuck on "plugin queued".
            if (data.id) this.records.delete(data.id);
            this.onChange();
          }
        };
      }
    } catch (err) {
      this.channel = null;
    }
  }

  // -- leader lease ------------------------------------------------------

  isLeader() {
    try {
      const raw = window.localStorage.getItem(LEADER_KEY);
      if (!raw) return this._claimLeadership();
      const lease = JSON.parse(raw);
      if (!lease || lease.id === this.tabId) return this._claimLeadership();
      if (nowMs() - (lease.ts || 0) > LEADER_TTL) return this._claimLeadership();
      return false;
    } catch (err) {
      return true;
    }
  }

  _claimLeadership() {
    try {
      window.localStorage.setItem(
        LEADER_KEY,
        JSON.stringify({ id: this.tabId, ts: nowMs() }),
      );
      return true;
    } catch (err) {
      return true;
    }
  }

  _heartbeat() {
    // A tab that cannot reach the backend must give the lease back: the
    // queue would otherwise stall in the other tabs forever.
    if (!this.connected) {
      this._releaseLease();
      return;
    }
    try {
      const raw = window.localStorage.getItem(LEADER_KEY);
      const lease = raw ? JSON.parse(raw) : null;
      if (!lease || lease.id === this.tabId) {
        this._claimLeadership();
      }
    } catch (err) {
      /* ignore */
    }
  }

  /** Give the leader lease back so another tab can take over. */
  _releaseLease() {
    try {
      const raw = window.localStorage.getItem(LEADER_KEY);
      const lease = raw ? JSON.parse(raw) : null;
      if (lease && lease.id === this.tabId) {
        window.localStorage.removeItem(LEADER_KEY);
      }
    } catch (err) {
      /* ignore */
    }
  }

  /**
   * Tell the queue whether this tab still has a working backend connection.
   *
   * The lease is only worth holding while the tab can actually dispatch.
   */
  setConnected(connected) {
    this.connected = connected !== false;
    if (!this.connected) this._releaseLease();
    return this.connected;
  }

  broadcast(message) {
    if (!this.channel) return;
    try {
      this.channel.postMessage(message || { type: 'state-changed' });
    } catch (err) {
      /* ignore */
    }
  }

  // -- lifecycle ---------------------------------------------------------

  async start() {
    await this.taskStore.open();
    const stored = await this.taskStore.listLocal();
    for (const record of stored) {
      if (record && record.id) this.records.set(record.id, record);
    }
    // Hand the lease over immediately when this tab goes away. Without
    // this a reloaded page would have to wait for the lease to time out.
    this._releaseOnUnload = () => this._releaseLease();
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', this._releaseOnUnload);
      window.addEventListener('beforeunload', this._releaseOnUnload);
    }
    this.timer = setInterval(() => {
      this._heartbeat();
      this.dispatch();
    }, LEADER_HEARTBEAT);
    this.dispatch();
    this.onChange();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // -- queue operations --------------------------------------------------

  getLocalTasks() {
    return Array.from(this.records.values()).filter(
      (record) => record.status === STATUS.PLUGIN_QUEUED,
    );
  }

  getAll() {
    return Array.from(this.records.values());
  }

  inFlightCount() {
    let count = 0;
    for (const record of this.records.values()) {
      if (record.origin !== 'plugin') continue;
      if (
        record.status === STATUS.BACKEND_PENDING ||
        record.status === STATUS.RUNNING
      ) {
        count += 1;
      }
    }
    return count;
  }

  async enqueue(snapshot) {
    const prompt = snapshot && snapshot.prompt;
    if (!prompt) throw new Error('enqueue needs a workflow snapshot');
    let signature = null;
    let signatureVersion = null;
    try {
      const computed = computeSignature(prompt);
      signature = computed.signature;
      signatureVersion = computed.signature_version;
    } catch (err) {
      /* the queue works fine without a signature */
    }
    const record = {
      id: makeId(),
      status: STATUS.PLUGIN_QUEUED,
      origin: 'plugin',
      workflowName: (snapshot && snapshot.name) || null,
      workflowId: (snapshot && snapshot.workflow && snapshot.workflow.id) || null,
      createdAt: nowMs(),
      submittedAt: null,
      executionStartedAt: null,
      executionEndedAt: null,
      queueWaitSeconds: null,
      executionSeconds: null,
      outputsCount: 0,
      previewableOutputsCount: 0,
      outputs: null,
      error: null,
      signature,
      signature_version: signatureVersion,
      notified: false,
      queuePosition: null,
      policy: (snapshot && snapshot.policy) || 'follow',
      snapshot: {
        prompt,
        workflow: (snapshot && snapshot.workflow) || null,
        extraData: (snapshot && snapshot.extraData) || null,
        locked: (snapshot && snapshot.locked) || {},
        seedPolicy: (snapshot && snapshot.seedPolicy) || 'random',
      },
    };
    this.records.set(record.id, record);
    await this.taskStore.putLocal(record);
    this.onChange();
    this.dispatch();
    return record;
  }

  async remove(id) {
    const record = this.records.get(id);
    if (!record) return false;
    if (record.status !== STATUS.PLUGIN_QUEUED) return false;
    this.records.delete(id);
    await this.taskStore.deleteLocal(id);
    this.onChange();
    return true;
  }

  async clearQueued() {
    const queued = this.getLocalTasks();
    for (const record of queued) {
      this.records.delete(record.id);
      await this.taskStore.deleteLocal(record.id);
    }
    this.onChange();
    return queued.length;
  }

  nextQueued() {
    const queued = this.getLocalTasks()
      .filter((record) => !this.submitting.has(record.id))
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return queued.length ? queued[0] : null;
  }

  /**
   * Pick up tasks that another tab queued.
   *
   * The queue itself lives in the shared store, but every tab keeps its own
   * copy in memory. The tab that holds the leader lease is the one that
   * dispatches, so it has to read the shared queue first - otherwise a task
   * queued in another tab would never be submitted.
   */
  async mergeFromStore() {
    try {
      const stored = await this.taskStore.listLocal();
      for (const record of stored) {
        if (!record || !record.id) continue;
        if (this.records.has(record.id)) continue;
        this.records.set(record.id, record);
      }
    } catch (err) {
      /* the store is optional */
    }
  }

  /**
   * The power policy may lower the limit and slow the dispatch down.
   *
   * The backend speaks snake_case, the frontend speaks camelCase, so both
   * spellings are accepted - a mismatch here would silently switch the
   * pacing off.
   */
  setPolicy(policy) {
    if (!policy) return this.policy;
    this.policy = this._readDecision(policy);
    return this.policy;
  }

  /**
   * The decisions of the explicit modes.
   *
   * They are read from the same reading, so the standard and the full load
   * of one moment stay comparable.
   */
  setModePolicies(decisions) {
    if (!decisions || typeof decisions !== 'object') return this.modePolicies;
    for (const [mode, decision] of Object.entries(decisions)) {
      if (!decision) continue;
      this.modePolicies[mode] = this._readDecision(decision);
    }
    return this.modePolicies;
  }

  _readDecision(decision) {
    const throttle =
      decision.throttleSeconds !== undefined
        ? decision.throttleSeconds
        : decision.throttle_seconds;
    return {
      concurrency: Number(decision.concurrency) || 0,
      throttleSeconds: Number(throttle) || 0,
      mode: decision.mode || 'auto',
      level: decision.level || 'silent',
      paused: Boolean(decision.paused),
    };
  }

  /**
   * The decision that governs a task.
   *
   * A task that carries its own policy uses that one; a task that follows
   * the current policy uses the global decision.
   */
  decisionFor(record) {
    const mode = record && record.policy;
    if (mode === 'standard' || mode === 'full') {
      const override = this.modePolicies[mode];
      if (override) return override;
    }
    return this.policy;
  }

  /**
   * Hand the queued tasks over to ComfyUI.
   *
   * Only one dispatch runs at a time: two parallel dispatches would both
   * see the same free slot and hand over more tasks than the policy
   * allows.
   */
  async dispatch() {
    this.dispatchChain = (this.dispatchChain || Promise.resolve()).then(
      () => this._dispatch(),
      () => this._dispatch(),
    );
    return this.dispatchChain;
  }

  async _dispatch() {
    if (this.settings.get('paused')) return;
    if (!this.isLeader()) return;
    await this.mergeFromStore();
    // The task at the head of the queue decides how the dispatch behaves:
    // a low power task paces the queue even when the global policy is
    // permissive, and a full load task may use more slots.
    const head = this.nextQueued();
    const decision = this.decisionFor(head);
    // Not enough video memory left: nothing is dispatched until the
    // machine has room again.
    if (decision.paused) return;
    let limit = Math.max(1, Number(this.settings.get('preSubmitLimit')) || 1);
    if (decision.concurrency > 0) limit = Math.min(limit, decision.concurrency);
    let guard = 0;
    while (this.inFlightCount() < limit && guard < 16) {
      guard += 1;
      const next = this.nextQueued();
      if (!next) break;
      // The pause between two handovers: the GPU is not hammered with back
      // to back tasks.
      await this._waitForPace(this.decisionFor(next).throttleSeconds);
      await this.submit(next);
    }
  }

  /**
   * Wait until the pause between two handovers has passed.
   *
   * The pause is measured from the last handover, so a queue of short
   * tasks slows down while a long task does not add an empty wait.
   */
  async _waitForPace(throttleSeconds) {
    const throttle = Number(throttleSeconds) || 0;
    if (throttle <= 0) return false;
    const elapsed = (Date.now() - (this.lastDispatchAt || 0)) / 1000;
    if (elapsed >= throttle) return false;
    await new Promise((resolve) => setTimeout(resolve, (throttle - elapsed) * 1000));
    return true;
  }

  /**
   * Hand a task over to ComfyUI.
   *
   * The task is claimed for the duration of the call: a dispatch that runs
   * in parallel must not hand the same task over a second time.
   */
  async submit(record) {
    if (this.submitting.has(record.id)) return null;
    this.submitting.add(record.id);
    try {
      return await this._submit(record);
    } finally {
      this.submitting.delete(record.id);
    }
  }

  async _submit(record) {
    const snapshot = record.snapshot || {};
    let prompt = snapshot.prompt;
    // The stored snapshot only carries the locked fields; the rest is read
    // from the canvas at this moment, right before the task is handed over.
    if (typeof this.refreshSnapshot === 'function') {
      try {
        const refreshed = await this.refreshSnapshot(record);
        if (refreshed && refreshed.prompt) prompt = refreshed.prompt;
      } catch (err) {
        console.warn(
          '[rh_queue] snapshot refresh failed, using the stored one:',
          err && err.message,
        );
      }
    }
    try {
      const { promptId } = await this.apiClient.submitPrompt({
        prompt,
        workflow: snapshot.workflow,
      });
      if (!promptId) throw new Error('ComfyUI did not return a prompt_id');
      const submittedAt = nowMs();
      // The moment of the handover, so the pace between two of them can be
      // measured.
      this.lastDispatchAt = submittedAt;
      // The signature belongs to the prompt that really runs.
      let signature = record.signature;
      let signatureVersion = record.signature_version;
      try {
        const computed = computeSignature(prompt);
        signature = computed.signature;
        signatureVersion = computed.signature_version;
      } catch (err) {
        /* the queue works fine without a signature */
      }
      const next = Object.assign({}, record, {
        id: promptId,
        signature,
        signature_version: signatureVersion,
        localId: record.id,
        status: STATUS.BACKEND_PENDING,
        submittedAt,
        executionStartedAt: null,
        executionEndedAt: null,
        snapshot: undefined,
      });
      this.records.delete(record.id);
      this.records.set(promptId, next);
      await this.taskStore.deleteLocal(record.id);
      this.broadcast({ type: 'task-submitted', id: record.id, promptId });
      this.onChange();
      return next;
    } catch (err) {
      record.status = STATUS.SUBMIT_FAILED;
      record.error = { exception_message: err.message };
      // Keep the record so the user can see why it failed; it no longer
      // counts towards the pre-submit limit.
      await this.taskStore.deleteLocal(record.id);
      this.broadcast();
      this.onChange();
      throw err;
    }
  }

  /**
   * Called when a task reached a terminal state.
   *
   * The record status has to be updated as well, otherwise the task keeps
   * counting towards the pre-submit limit and the next queued task would
   * never be released.
   */
  markFinished(promptId, status) {
    const record = this.records.get(promptId);
    if (record) {
      record.status = status || STATUS.COMPLETED;
    }
    this.dispatch();
  }

  /** Record the moment ComfyUI really started executing a task. */
  markRunning(promptId, startedAt) {
    const record = this.records.get(promptId);
    if (!record) return null;
    if (record.executionStartedAt === null || record.executionStartedAt === undefined) {
      record.executionStartedAt = startedAt;
    }
    record.status = STATUS.RUNNING;
    this.onChange();
    return record;
  }
}
