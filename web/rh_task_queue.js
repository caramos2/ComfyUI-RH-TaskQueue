/**
 * ComfyUI-RH-TaskQueue - extension entry point.
 *
 * This is the only file that registers an extension. Everything else is a
 * plain module so the frontend can import it without treating it as a second
 * extension entry point.
 *
 * What this controller does:
 *   1. picks a data source (Jobs API first, legacy /queue + /history second),
 *   2. keeps one merged view of every task it knows about,
 *   3. dispatches the plugin's own queue up to the pre-submit limit,
 *   4. turns finished tasks into duration samples and notifications.
 */

import { app } from '/scripts/app.js';
import { ApiClient } from './core/api_client.js';
import { Settings } from './core/settings.js';
import { TaskStore } from './core/task_store.js';
import { QueueManager } from './core/queue_manager.js';
import { EventBridge } from './core/event_bridge.js';
import { Notifier } from './core/notifier.js';
import { NotifyHub, NOTIFY_HUB_VERSION } from './core/notify_hub.js';
import { JobsApiAdapter } from './adapters/jobs_api.js';
import { LegacyApiAdapter } from './adapters/legacy_api.js';
import { Drawer } from './ui/drawer.js';
import { RunButton } from './ui/run_button.js';
import { PowerButtons } from './ui/power_buttons.js';
import { showToast, shouldToast } from './ui/toast.js';
import { applyPartialFreeze, collectLockedFields } from './core/lock_policy.js';
import { computeSignature } from './core/fingerprint.js';
import { i18n } from './core/i18n.js';
import { freezeSnapshot } from './core/snapshot.js';
import {
  buildTitleIndex,
  describePrompt,
  lookupTitle,
  titleFromWorkflowFile,
} from './core/workflow_name.js';
import {
  STATUS,
  applyTiming,
  formatDuration,
  isTerminal,
  mergeRecord,
  resolveRunningStart,
} from './core/task_model.js';

const STATUS_RANK = {
  [STATUS.RUNNING]: 0,
  [STATUS.BACKEND_PENDING]: 1,
  [STATUS.PLUGIN_QUEUED]: 2,
  [STATUS.SUBMIT_FAILED]: 3,
  [STATUS.FAILED]: 4,
  [STATUS.CANCELLED]: 4,
  [STATUS.COMPLETED]: 5,
};

class TaskQueueController {
  constructor() {
    this.apiClient = new ApiClient();
    this.settings = new Settings();
    this.taskStore = new TaskStore();
    this.notifier = new Notifier(this.settings);
    // Every sound and every desktop notification goes through the hub, so
    // another extension can hand its own tasks over and be governed by the
    // same switch, the same duration gate and the same merge window.
    this.hub = new NotifyHub(this.notifier, this.settings);
    this.records = new Map();
    this.handled = new Set();
    this.signatureByWorkflowId = new Map();
    this.estimates = new Map();
    // A running job's start moment only ever arrives through the websocket
    // event, so every start event is remembered - even for jobs we have not
    // seen yet.
    this.startedAtById = new Map();
    this.workflowTitles = new Map();
    this.detailRequested = new Set();
    this.adapter = null;
    this.drawer = null;
    this.runButton = null;
    this.queueManager = null;
    this.eventBridge = null;
    this.pollTimer = null;
    this.tickTimer = null;
    this.busy = false;
    this.verifyPending = new Set();
    this.policyFetchedAt = 0;
    this.policyDecision = null;
    this.policyPaused = false;
  }

  /** Translate through the shared language layer. */
  t(key, params) {
    return i18n.t(key, params);
  }

  async init(comfyApp) {
    this.app = comfyApp;

    // A browser only lets an AudioContext start inside a user gesture.
    // The first click anywhere in ComfyUI opens it, so the chime is never
    // silently stuck.
    this.notifier.installGestureUnlock(() => this.ensureNotificationPermission());
    this.exposePublicApi();

    this.drawer = new Drawer({
      settings: this.settings,
      onAction: (action, payload) => this.handleAction(action, payload),
    });
    this.drawer.mount(document.body);
    this.drawer.estimates = this.estimates;
    this.workflowTitles = buildTitleIndex(this.app);

    const jobsAdapter = new JobsApiAdapter(this.apiClient);
    if (await jobsAdapter.supported()) {
      this.adapter = jobsAdapter;
    } else {
      const legacyAdapter = new LegacyApiAdapter(this.apiClient);
      this.adapter = (await legacyAdapter.supported()) ? legacyAdapter : jobsAdapter;
    }
    this.drawer.setMode(
      this.adapter.mode === 'jobs_api' ? 'drawer.mode.jobsApi' : 'drawer.mode.legacy',
    );

    try {
      const health = await this.apiClient.health();
      if (health && health.caps) {
        const cancellable = Boolean(health.caps.cancel_api);
        this.drawer.setMode(
          this.adapter.mode === 'jobs_api' ? 'drawer.mode.jobsApi' : 'drawer.mode.legacy',
          { cancellable },
        );
      }
    } catch (err) {
      this.drawer.setMode('drawer.mode.storeNotReady');
    }

    this.queueManager = new QueueManager({
      apiClient: this.apiClient,
      taskStore: this.taskStore,
      settings: this.settings,
      onChange: () => this.render(),
      // The task runs with the canvas as it looks when it is dispatched.
      refreshSnapshot: (record) => this.refreshQueuedSnapshot(record),
    });
    await this.queueManager.start();

    // The plugin's own run button, right next to ComfyUI's. It freezes the
    // canvas into a snapshot and hands that snapshot to the plugin queue.
    this.runButton = new RunButton({
      onRun: () => this.runFromToolbar(),
      getBadge: () => (this.queueManager ? this.queueManager.getLocalTasks().length : 0),
      onInsert: () => this.updateDrawerTop(),
    });
    this.runButton.mount();

    // The two power buttons queue the same way, but under a power policy.
    this.powerButtons = new PowerButtons({
      onRun: (mode) => this.runFromToolbar(mode),
    });
    this.powerButtons.mount();

    this.updateDrawerTop();
    this.onResize = () => this.updateDrawerTop();
    window.addEventListener('resize', this.onResize);

    this.eventBridge = new EventBridge({
      onEvent: (type, data) => this.handleEvent(type, data),
      onStatus: (status) => {
        // A null status means the backend connection is gone.
        if (this.queueManager) this.queueManager.setConnected(status !== null && status !== undefined);
      },
    });
    this.eventBridge.start();

    this.tickTimer = setInterval(() => {
      if (this.drawer) this.drawer.updateTimings();
    }, 1000);

    await this.loadWorkflowTitles();
    await this.sync();
    this.scheduleNext(1200);
  }

  // -- data ---------------------------------------------------------------

  hasActiveTasks() {
    for (const record of this.records.values()) {
      if (
        record.status === STATUS.RUNNING ||
        record.status === STATUS.BACKEND_PENDING ||
        record.status === STATUS.PLUGIN_QUEUED
      ) {
        return true;
      }
    }
    return false;
  }

  async sync() {
    if (this.busy) return;
    this.busy = true;
    try {
      const backendRecords = await this.adapter.list({ limit: 60 });
      // Handle the finished jobs oldest first: the duration archive keeps
      // the most recent run as "last", so it must be written last.
      const ordered = backendRecords
        .slice()
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      for (const record of ordered) {
        const existing = this.records.get(record.id);
        let merged = existing ? mergeRecord(existing, record) : record;
        const pluginRecord = this.queueManager.records.get(record.id);
        if (pluginRecord) {
          merged.origin = 'plugin';
          merged.workflowName = merged.workflowName || pluginRecord.workflowName;
          merged.signature = merged.signature || pluginRecord.signature;
          if (
            (merged.executionStartedAt === null ||
              merged.executionStartedAt === undefined) &&
            pluginRecord.executionStartedAt
          ) {
            merged.executionStartedAt = pluginRecord.executionStartedAt;
          }
        }
        if (!merged.workflowName) {
          merged.workflowName = this.resolveWorkflowName(merged);
        }
        if (!merged.signature && merged.workflowId) {
          const hint = this.signatureByWorkflowId.get(merged.workflowId);
          if (hint) merged.signatureHint = hint;
        }
        this.restoreRunningStart(merged);
        this.records.set(record.id, merged);

        if (isTerminal(merged.status) && !this.handled.has(merged.id)) {
          await this.handleTerminal(merged);
        } else if (!merged.workflowName && !this.detailRequested.has(merged.id)) {
          // The frontend store had no title for this graph: fetch the job
          // detail once so the card can at least describe what it ran.
          this.detailRequested.add(merged.id);
          this.fetchDetailForName(merged.id);
        }
      }

      // Plugin side tasks that the backend does not know about yet.
      for (const record of this.queueManager.getAll()) {
        if (!this.records.has(record.id)) this.records.set(record.id, record);
      }
      // A submitted plugin task changes its id from "local-..." to its
      // prompt id. Drop the stale entry so no phantom card is left behind.
      for (const [id, record] of Array.from(this.records.entries())) {
        if (record.origin === 'plugin' && !this.queueManager.records.has(id)) {
          this.records.delete(id);
        }
      }

      await this.refreshEstimates();
      await this.refreshPolicy();
    } catch (err) {
      console.warn('[rh_queue] sync failed:', err && err.message);
    } finally {
      this.busy = false;
      this.render();
    }
  }

  /**
   * Load the workflow id -> title map from the backend.
   *
   * The frontend's own workflow store does not know the graph id of every
   * saved workflow (the content is loaded lazily), but the workflow FILES do:
   * the file name is the title and the file holds the graph id.
   */
  async loadWorkflowTitles() {
    try {
      const data = await this.apiClient.workflowTitles();
      const titles = data && data.titles;
      if (titles && typeof titles === 'object') {
        for (const [id, title] of Object.entries(titles)) {
          if (id && title) this.workflowTitles.set(id, title);
        }
      }
    } catch (err) {
      /* the titles are optional */
    }
  }

  /**
   * The name of the workflow a task ran.
   *
   * The jobs API carries no name at all, so the frontend's workflow store is
   * consulted by graph id first (the backend reports workflow_id as the
   * graph id), and the prompt is used to describe the workflow when even
   * that fails.
   */
  resolveWorkflowName(record) {
    if (!record) return null;
    if (record.workflowName) return record.workflowName;
    if (!this.workflowTitles.size) this.workflowTitles = buildTitleIndex(this.app);
    const title = lookupTitle(this.workflowTitles, record.workflowId);
    if (title) return title;
    const prompt = record.workflow && record.workflow.prompt;
    return describePrompt(prompt) || null;
  }

  /** Fetch one job detail so an unnamed workflow can still be described. */
  async fetchDetailForName(id) {
    try {
      const detail = await this.adapter.detail(id);
      if (!detail) return;
      const record = this.records.get(id);
      if (!record || record.workflowName) return;
      const name =
        this.resolveWorkflowName(detail) ||
        describePrompt(detail.workflow && detail.workflow.prompt);
      if (name) record.workflowName = name;
      this.render();
    } catch (err) {
      /* the detail is optional */
    }
  }

  /**
   * Restore the start moment of a running job.
   *
   * The jobs API never reports execution_start_time for a running job, so
   * the websocket event is the only source. When even that was missed, the
   * moment the job was first seen running is used, so the timer runs instead
   * of staying stuck at --:--.
   */
  restoreRunningStart(merged) {
    // No websocket event for this task means it was submitted by another
    // client, or the event was missed while the connection was down. The
    // helper then falls back to the moment the task was first seen running,
    // so the timer runs instead of staying stuck at --:--.
    resolveRunningStart(merged, this.startedAtById.get(merged.id));
  }

  async refreshEstimates() {
    const wanted = new Set();
    for (const record of this.records.values()) {
      const signature = record.signature || record.signatureHint;
      if (signature) wanted.add(signature);
    }
    for (const signature of wanted) {
      if (this.estimates.has(signature)) continue;
      try {
        const estimate = await this.apiClient.estimate(signature);
        this.estimates.set(signature, estimate);
      } catch (err) {
        /* the reference duration is optional */
      }
    }
  }

  async handleTerminal(record) {
    this.handled.add(record.id);
    let merged = record;
    try {
      const detail = await this.adapter.detail(record.id);
      if (detail) merged = mergeRecord(record, detail);
      this.records.set(merged.id, merged);

      let signature = merged.signature;
      const prompt = merged.workflow && merged.workflow.prompt;
      if (!signature && prompt) {
        try {
          const computed = computeSignature(prompt);
          signature = computed.signature;
          merged.signature = signature;
          merged.signature_version = computed.signature_version;
        } catch (err) {
          /* a workflow we cannot fingerprint simply has no reference duration */
        }
      }
      if (merged.workflowId && signature) {
        this.signatureByWorkflowId.set(merged.workflowId, signature);
      }

      if (
        merged.status === STATUS.COMPLETED &&
        merged.executionSeconds &&
        merged.executionSeconds > 0 &&
        signature
      ) {
        try {
          await this.apiClient.recordDuration({
            signature,
            signature_version: merged.signature_version || 1,
            duration: merged.executionSeconds,
            prompt_id: merged.id,
          });
          // Re-read the authoritative numbers instead of guessing them
          // locally: the backend knows the real sample count.
          this.estimates.delete(signature);
          try {
            const fresh = await this.apiClient.estimate(signature);
            this.estimates.set(signature, fresh);
          } catch (err) {
            /* the next refresh will pick it up */
          }
        } catch (err) {
          /* keep the sample for the next attempt */
        }
      }

      const durationText = formatDuration(merged.executionSeconds);
      if (merged.status === STATUS.COMPLETED) {
        const result = this.hub.announce({
          id: merged.id,
          status: 'completed',
          durationSeconds: merged.executionSeconds,
          durationText,
          outputCount: merged.outputsCount || 0,
          source: 'taskqueue',
        });
        this.notifyFallback(result, 'success', durationText, merged.outputsCount || 0);
      } else if (merged.status === STATUS.FAILED || merged.status === STATUS.CANCELLED) {
        const message =
          (merged.error && (merged.error.exception_message || merged.error.exception_type)) ||
          '';
        const result = this.hub.announce({
          id: merged.id,
          status: merged.status === STATUS.FAILED ? 'failed' : 'cancelled',
          durationSeconds: merged.executionSeconds,
          durationText,
          message,
          source: 'taskqueue',
        });
        this.notifyFallback(result, 'failure', durationText, message);
      }
    } catch (err) {
      console.warn('[rh_queue] terminal handling failed:', err && err.message);
    } finally {
      if (this.queueManager) this.queueManager.markFinished(record.id, merged.status);
    }
  }

  /** Mark a task cancelled locally, without waiting for the backend. */
  markCancelled(id) {
    const record = this.records.get(id);
    if (!record) return;
    record.status = STATUS.CANCELLED;
    if (record.executionEndedAt === null || record.executionEndedAt === undefined) {
      record.executionEndedAt = Date.now();
    }
    this.handled.add(id);
    // Releasing the pre-submit slot matters: a cancelled backend job never
    // comes back from the API, so the slot would stay blocked forever.
    if (this.queueManager) this.queueManager.markFinished(id, STATUS.CANCELLED);
    this.render();
  }

  // -- events -------------------------------------------------------------

  handleEvent(type, data) {
    const promptId = data && (data.prompt_id || data.promptId);
    if (!promptId) return;
    if (type === 'execution_start') {
      // Remember the start even when the job is not known yet: this event is
      // the only source of the start moment for a running job. The server
      // stamps the event with an authoritative timestamp; the local clock is
      // only the fallback for a server that does not.
      const startedAt =
        typeof data.timestamp === 'number' && Number.isFinite(data.timestamp)
          ? data.timestamp
          : Date.now();
      this.startedAtById.set(promptId, startedAt);
      const record = this.records.get(promptId);
      if (record) {
        // The server knows better than our own guess, so the start moment is
        // corrected here - but a finished task never goes back to running.
        record.executionStartedAt = startedAt;
        if (!isTerminal(record.status)) record.status = STATUS.RUNNING;
        applyTiming(record);
      }
      if (this.queueManager) this.queueManager.markRunning(promptId, startedAt);
      this.render();
      this.scheduleNext(600);
      return;
    }
    // A terminal event only hints at the outcome; the API decides.
    this.verifyPending.add(promptId);
    this.scheduleNext(400);
  }

  scheduleNext(delay) {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(async () => {
      await this.sync();
      const open = Boolean(this.settings.get('drawerOpen'));
      const next = open ? 2500 : this.hasActiveTasks() ? 8000 : 30000;
      this.scheduleNext(next);
    }, delay);
  }

  // -- rendering ----------------------------------------------------------

  render() {
    if (!this.drawer) return;
    const list = Array.from(this.records.values()).sort((a, b) => {
      const rankA = STATUS_RANK[a.status] ?? 9;
      const rankB = STATUS_RANK[b.status] ?? 9;
      if (rankA !== rankB) return rankA - rankB;
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
    let running = 0;
    let pending = 0;
    let queued = 0;
    for (const record of list) {
      if (record.status === STATUS.RUNNING) running += 1;
      else if (record.status === STATUS.BACKEND_PENDING) pending += 1;
      else if (record.status === STATUS.PLUGIN_QUEUED) queued += 1;
    }
    this.drawer.records = list;
    this.drawer.stats = { running, pending, queued };
    this.drawer.render();
    if (this.runButton) this.runButton.updateBadge();
  }

  // -- actions ------------------------------------------------------------

  async snapshotCurrentGraph() {
    const comfyApp = this.app;
    if (!comfyApp || typeof comfyApp.graphToPrompt !== 'function') {
      throw new Error(this.t('error.workflowUnreachable'));
    }
    const result = await comfyApp.graphToPrompt();
    const output = result && result.output;
    if (!output || !Object.keys(output).length) {
      throw new Error(this.t('error.workflowEmpty'));
    }
    // Freeze the parameters: a queued task must keep the values it had
    // when it was queued, no matter how the canvas changes afterwards.
    const prompt = freezeSnapshot(output);
    const workflow = freezeSnapshot((result && result.workflow) || null);
    // The graph carries no title of its own: the frontend keeps the title in
    // its workflow store, keyed by the graph id.
    const svc = this.app.extensionManager && this.app.extensionManager.workflow;
    const active = svc && svc.activeWorkflow;
    const name =
      titleFromWorkflowFile(active) ||
      lookupTitle(this.workflowTitles, workflow && workflow.id) ||
      describePrompt(prompt) ||
      this.t('card.untitled');
    return {
      prompt,
      workflow,
      name,
      // The resolution and the duration stay as they are now; every other
      // parameter is read from the canvas when the task is dispatched.
      locked: collectLockedFields(prompt),
      seedPolicy: this.settings.get('seedPolicy') || 'random',
    };
  }

  /**
   * Keep the drawer clear of ComfyUI's toolbar row.
   *
   * The toolbar carries both ComfyUI's own queue button and the plugin's run
   * button. The drawer panel lives on the right edge, so it has to start
   * below that row - otherwise it swallows the clicks on both buttons.
   */
  updateDrawerTop() {
    if (!this.drawer || !this.runButton || !this.runButton.button) return;
    const rect = this.runButton.button.getBoundingClientRect();
    if (!rect || !rect.height) return;
    this.drawer.setTopOffset(rect.bottom + 8);
  }

  /**
   * The toolbar run button.
   *
   * The canvas is frozen into a snapshot and the snapshot is queued, so the
   * task runs with the parameters it had when it was pressed - not with the
   * ones the canvas happens to carry when its turn comes.
   */
  async runFromToolbar(policy = 'follow') {
    const snapshot = await this.snapshotCurrentGraph();
    snapshot.policy = policy;
    const record = await this.queueManager.enqueue(snapshot);
    this.render();
    const waiting = this.queueManager.getLocalTasks().length;
    return {
      messageKey: waiting > 0 ? 'run.flash.queued' : 'run.flash.submitted',
      params: waiting > 0 ? { count: waiting } : null,
      record,
    };
  }

  /**
   * Ask the browser for the notification permission.
   *
   * The browser only grants it from inside a user gesture, and until it is
   * granted the task end never reaches the notification bar - which is why
   * the first click anywhere in ComfyUI asks for it.
   */
  async ensureNotificationPermission() {
    if (typeof Notification === 'undefined') return 'unsupported';
    const state = this.notifier.permissionState();
    if (state === 'denied') {
      if (this.drawer) this.drawer.flashHint('drawer.control.notifyDenied');
      return 'denied';
    }
    if (state === 'granted') return 'granted';
    const result = await this.notifier.requestPermission();
    if (result === 'granted') {
      // The browser allows it now, so the plugin uses it.
      this.settings.set('notifyEnabled', true);
      if (this.drawer && this.drawer.elements.notify) {
        this.drawer.elements.notify.checked = true;
      }
    } else if (this.drawer) {
      this.drawer.flashHint('drawer.control.notifyDenied');
    }
    return result;
  }

  /**
   * Say it in the page when the notification bar cannot.
   *
   * The desktop notification needs the browser's permission; until it is
   * granted, a toast in the corner of the page is the only way to show that
   * a task ended.
   */
  notifyFallback(result, kind, durationText, detail) {
    if (!result || !result.announced) return false;
    const allowed = shouldToast({
      permissionState: this.notifier.permissionState(),
      notifyEnabled: this.settings.get('notifyEnabled'),
    });
    if (!allowed) return false;
    if (kind === 'failure') {
      return showToast({
        title: this.t('notify.failureTitle'),
        body: this.t('notify.failureBody', {
          duration: durationText || '--:--',
          message: detail || this.t('notify.unknownError'),
        }),
        kind: 'failure',
      });
    }
    return showToast({
      title: this.t('notify.successTitle'),
      body: this.t('notify.successBody', { duration: durationText || '--:--', count: detail || 0 }),
      kind: 'success',
    });
  }

  /**
   * The public API other extensions can use.
   *
   * The hub is the only place that makes a sound, so an extension that
   * hands its task results over is governed by the same switch, the same
   * duration gate and the same merge window as the queue's own tasks.
   */
  exposePublicApi() {
    if (typeof window === 'undefined') return null;
    const hub = this.hub;
    const api = {
      version: NOTIFY_HUB_VERSION,
      announce: (payload) => hub.announce(payload || {}),
      testSound: () => hub.testSound(),
      isSoundEnabled: () => hub.isSoundEnabled(),
      getConfig: () => hub.getConfig(),
    };
    window.RHTaskQueue = api;
    return api;
  }

  /**
   * The prompt a queued task really runs with.
   *
   * The resolution and the duration keep the value they had at the
   * submit, every other parameter comes from the canvas right now, and the
   * seed is replaced according to the seed policy.
   */
  async refreshQueuedSnapshot(record) {
    const snapshot = (record && record.snapshot) || {};
    let current = null;
    try {
      const result = await this.app.graphToPrompt();
      current = (result && result.output) || null;
    } catch (err) {
      current = null;
    }
    const prompt = applyPartialFreeze(snapshot.prompt, current, {
      locked: snapshot.locked || {},
      seedPolicy:
        snapshot.seedPolicy || this.settings.get('seedPolicy') || 'random',
    });
    return { prompt, workflow: snapshot.workflow || null };
  }

  /**
   * Read the power policy of the backend and let the queue obey it.
   *
   * The policy may lower the pre-submit limit and slow the dispatch down,
   * so the plugin never outruns the machine.
   */
  async refreshPolicy(force) {
    // The policy moves slowly, so it is not read on every poll: that would
    // run nvidia-smi over and over for nothing.
    const now = Date.now();
    if (!force && this.policyFetchedAt && now - this.policyFetchedAt < 8000) {
      return this.policyDecision;
    }
    this.policyFetchedAt = now;
    try {
      const payload = await this.apiClient.policy();
      const decision = payload && payload.decision;
      if (!decision) return null;
      if (this.queueManager) {
        this.queueManager.setPolicy(decision);
        // The standard and the full load come from the same reading, so a
        // task with its own policy gets exactly that one.
        this.queueManager.setModePolicies(payload.decisions || {});
      }
      const mode = payload.mode || 'auto';
      if (mode !== this.settings.get('policyMode')) {
        this.settings.set('policyMode', mode);
        if (this.drawer && this.drawer.elements.policy) {
          this.drawer.elements.policy.value = mode;
        }
      }
      // The queue pauses itself when the video memory runs short.
      if (decision.paused && !this.policyPaused && this.drawer) {
        this.drawer.flashHint('run.policyPaused');
      }
      this.policyPaused = Boolean(decision.paused);
      this.policyDecision = decision;
      return decision;
    } catch (err) {
      /* the policy is optional */
      return null;
    }
  }

  async handleAction(action, payload) {
    switch (action) {
      case 'enqueue': {
        try {
          const snapshot = await this.snapshotCurrentGraph();
          await this.queueManager.enqueue(snapshot);
        } catch (err) {
          console.warn('[rh_queue] enqueue failed:', err && err.message);
        }
        break;
      }
      case 'pause':
        this.settings.set('paused', Boolean(payload));
        this.queueManager.dispatch();
        break;
      case 'limit':
        this.settings.set('preSubmitLimit', Math.max(1, Math.min(8, Number(payload) || 1)));
        this.queueManager.dispatch();
        break;
      case 'sound':
        this.settings.set('soundEnabled', Boolean(payload));
        if (payload) this.notifier.unlock();
        break;
      case 'notify': {
        this.settings.set('notifyEnabled', Boolean(payload));
        if (payload) {
          const permission = await this.notifier.requestPermission();
          if (permission !== 'granted') {
            this.settings.set('notifyEnabled', false);
            if (this.drawer) this.drawer.elements.notify.checked = false;
          }
        }
        break;
      }
      case 'sound-threshold': {
        const seconds = Math.max(0, Math.min(3600, Math.round(Number(payload) || 0)));
        this.settings.set('soundMinDurationSeconds', seconds);
        if (this.drawer && this.drawer.elements.minSound) {
          this.drawer.elements.minSound.value = String(seconds);
        }
        break;
      }
      case 'test-sound': {
        // The sound switch covers the preview as well, so the button has to
        // say why nothing was heard instead of doing nothing at all.
        const result = this.hub.testSound();
        if (!result.played && this.drawer) {
          this.drawer.flashHint('drawer.control.soundOffHint');
        }
        break;
      }
      case 'seed-policy':
        this.settings.set('seedPolicy', payload);
        break;
      case 'policy-mode': {
        // The global mode is the one the plain run button follows.
        const mode = String(payload || 'auto');
        try {
          await this.apiClient.setPolicyMode(mode);
          this.settings.set('policyMode', mode);
          await this.refreshPolicy(true);
        } catch (err) {
          console.warn('[rh_queue] policy mode failed:', err && err.message);
        }
        break;
      }
      case 'language':
        // The drawer and the run button redraw themselves on the change.
        i18n.setLanguage(payload);
        break;
      case 'cancel': {
        try {
          if (payload && payload.status === STATUS.PLUGIN_QUEUED) {
            // Never submitted: just drop it from the plugin queue.
            await this.queueManager.remove(payload.id);
            this.records.delete(payload.id);
            this.render();
            break;
          }
          const cancelled = await this.adapter.cancel(payload.id);
          if (cancelled) {
            // A cancelled pending job is removed from the backend queue and
            // never reaches the history, so /api/jobs will not report it
            // again. The local record has to be updated right here or the
            // card stays stuck on "waiting in the backend" forever.
            this.markCancelled(payload.id);
          } else {
            this.scheduleNext(200);
          }
        } catch (err) {
          console.warn('[rh_queue] cancel failed:', err && err.message);
          this.scheduleNext(200);
        }
        break;
      }
      case 'reveal': {
        try {
          await this.apiClient.revealOutput(payload.target || {});
        } catch (err) {
          console.warn('[rh_queue] reveal failed:', err && err.message);
        }
        break;
      }
      case 'remove':
        await this.queueManager.remove(payload.id);
        break;
      default:
        break;
    }
  }
}

const controller = new TaskQueueController();

// Debug hook: lets the browser console (and automated checks) inspect the
// live controller state. Read-only, it exposes no new capabilities.
if (typeof window !== 'undefined') {
  window.__rhTaskQueue = controller;
}

app.registerExtension({
  name: 'ComfyUI-RH-TaskQueue',
  async setup(comfyApp) {
    try {
      await controller.init(comfyApp);
    } catch (err) {
      console.error('[rh_queue] initialisation failed:', err);
    }
  },
});
