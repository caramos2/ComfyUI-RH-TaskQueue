# ComfyUI-RH-TaskQueue

A RunningHub-style **task drawer** for ComfyUI: one panel that shows every task,
how long it really ran, what it produced, and a queue you can see and control.

**English** | [简体中文](README.zh-CN.md)

![The task drawer in English](docs/screenshots/drawer-en.png)

---

## What it is

ComfyUI tells you very little about the work you are doing. The queue is a
number in the corner, a finished job vanishes from the screen, and nothing
tells you how long a workflow actually took, or which workflow that was.

This plugin adds a panel on the right edge of the ComfyUI window that answers
those questions:

- **every task in one list** - running, waiting in the backend, waiting in the
  plugin queue, done or failed, with the name of the workflow that ran,
- **real execution time** - the time a job actually spent running, taken from
  ComfyUI's own `execution_start` event, kept apart from the time it spent
  waiting in a queue,
- **output previews** - images, video, audio, text and 3D files right in the
  card, with a link to the file and a button that opens the output folder,
- **a duration archive** - the last and the average runtime of a workflow, so
  the next run can be compared against reality,
- **a queue you control** - a green `❄ Run` button next to ComfyUI's own run
  button that submits into the plugin's queue, where the waiting tasks are
  visible, cancellable, and capped by a limit you choose,
- **run modes that fit the machine** - a `🌙 Low power` and a `☀ Full load`
  button next to it, so a background batch can stay out of the way of a game
  that is running at the same time,
- **an interface in your language** - English and Simplified Chinese, picked
  from the browser language or pinned in the drawer.

![The plugin run button next to ComfyUI's own run button](docs/screenshots/run-button-en.png)

The plugin registers **no custom nodes** and adds **no dependencies**. It is a
frontend extension plus fourteen small HTTP routes on the ComfyUI server.

---

## Install

Clone the repository into your ComfyUI `custom_nodes` folder:

`@bash
cd <ComfyUI>/custom_nodes
git clone https://github.com/caramos2/ComfyUI-RH-TaskQueue.git
`@

Then restart ComfyUI. A page reload is enough for frontend-only changes, but
the Python backend is only picked up on a restart.

### Manual install

Copy or extract the whole repository into
`<ComfyUI>/custom_nodes/ComfyUI-RH-TaskQueue`. The folder name must stay
`ComfyUI-RH-TaskQueue` - ComfyUI loads every directory under
`custom_nodes` as a plugin.

### Requirements

| | |
|---|---|
| ComfyUI | 0.45.0 or newer (tested on 0.45.0, new frontend) |
| Python | 3.12 or newer |
| Node.js | only to run the test suite, never at runtime |
| Dependencies | none |

The plugin works with both ComfyUI APIs: it uses the `/api/jobs` endpoints
when they are available and falls back to `/queue` plus `/history`
otherwise. The badge in the drawer header tells you which one is in use.

---

## Using it

Open the drawer with the vertical **Task Queue** tab on the right edge.

| Area | What it shows |
|---|---|
| Header | the data source in use (*Jobs API mode* / *Legacy mode*) and whether cancelling is supported |
| Three counters | **Running**, **Backend queue**, **Plugin queue** - three separate numbers, never mixed up |
| Controls | pre-submit limit, auto dispatch, sound, notifications, run mode, seed, *Add to task queue*, *Test sound*, language |
| Filters | All / Running / Queued / Done / Failed |

### The green ❄ Run button

![The plugin run button](docs/screenshots/run-button-en.png)

The button sits directly to the right of ComfyUI's own run button. Hover it for
about a second and a tooltip explains what it does.

Pressing it:

1. **takes a snapshot** of the canvas - a deep copy of the API prompt and the
   workflow, taken at the instant you press the button. The resolution and
   the duration stay as they are; every other parameter is read again when
   the task is dispatched,
2. **puts that snapshot into the plugin's queue**, where the task waits until a
   pre-submit slot is free,
3. **shows the waiting count** on the button badge, and the waiting task in the
   drawer, where it can be cancelled.

The resolution and the duration of a queued task are the ones it had when you
queued it, and the seed is a new one for every run. Every other parameter is
read from the canvas when the task is handed over, so a workflow can still be
refined while a batch is running. The queue itself lives in IndexedDB, so a
page reload does not lose it.

ComfyUI's own *Queue Prompt* button hands the workflow straight to the server,
where it waits in the server's queue. The difference is not the parameters -
ComfyUI captures those when it accepts a prompt - but **control**: the plugin
queue lets you hold tasks back, see them and cancel them.

### What a queued task runs with

Freezing everything was wrong in one place: a frozen seed means every run of
the same workflow produces the same picture. A queued task therefore keeps
only what should not change:

| Part | Where it comes from |
|---|---|
| resolution and duration | the moment you queued the task |
| the seed | a fresh one for every run |
| every other parameter | the canvas, read when the task is dispatched |

The *Seed* setting in the drawer decides what happens to the seed:
*Fresh each run* (the default), *Follow the canvas* or *Keep it*.

### The 🌙 and ☀ buttons

Two more buttons sit next to the run button. They queue a task the same way
and keep the same parameters - they only differ in how the queue behaves
while the task is waiting:

| Button | Mode | What it does |
|---|---|---|
| `❄ Run` | follow | the queue uses the mode set in the drawer |
| `🌙 Low power` | standard | one task at a time, and a pause between two handovers |
| `☀ Full load` | full | as many slots as the free video memory allows |

The full load mode is still bound by the heat guard and the video memory
guard - it never goes past them.

### Run modes and the power policy

The plugin reads the machine before it dispatches anything: the GPU
temperature, the video memory in use and the other programs that use the
GPU. From those readings it decides how the queue should behave.

| Reading | Effect |
|---|---|
| another program uses the GPU | the queue settles down to one slot |
| the GPU is hot | the queue settles down and waits for the machine to cool down |
| less than 4 GB of video memory are free | the dispatch pauses until there is room again |

**There is no watt limit here.** On a laptop GPU under WDDM the power limit
cannot be set from a script, and the fan speed can neither be read nor set.
What the plugin can do is keep the queue small, leave a pause between two
handovers and slow the process down - and the readings say so instead of
pretending to set a watt wall. The real power ceiling belongs to the
laptop's own control software and stays a manual choice.

The *Run mode* setting in the drawer decides what the `❄ Run` button
follows: *Follow the check* (the default, the machine decides), *Standard*
or *Full load*.

The policy can also lower the priority and the core count of the ComfyUI
process itself - and of nothing else. That part sits behind two switches
that are **off by default**: a dry run reports what would happen without
changing anything, and a restore puts back the exact state the process had
before.

### Calling the plugin from an agent

Everything the buttons do is also available over HTTP, so a script or an
agent can queue work without a browser.

| Route | Method | Purpose |
|---|---|---|
| `/rh_queue/policy` | GET | the current mode, the readings and the decision behind them |
| `/rh_queue/policy` | POST | set the mode (`auto`, `standard`, `full`) |
| `/rh_queue/policy/precheck` | GET | read the machine and get a recommendation - changes nothing |
| `/rh_queue/power/submit` | POST | hand a task over under a chosen mode |
| `/rh_queue/power/status` | GET | the state of a task handed over that way |
| `/rh_queue/power/restore` | POST | give the process its normal priority and cores back |
| `/rh_queue/power/apply` | POST | apply the decision to this process, or only report it |

`/rh_queue/power/submit` takes the same body as ComfyUI's own `/prompt`
route, so an existing workflow file can be handed over as it is.

The same routes are wrapped in a small command line script:

```powershell
# what does the machine look like right now?
powershell -File tools/rh-power.ps1 -Precheck

# run in the low power mode from now on
powershell -File tools/rh-power.ps1 -Mode standard

# hand a task over and keep its id
powershell -File tools/rh-power.ps1 -Submit workflow.api.json -Mode full

# see what the apply layer would do, without doing it
powershell -File tools/rh-power.ps1 -DryRun

# apply it to the server process only
powershell -File tools/rh-power.ps1 -Apply
```

The script needs no installation and no path of its own; it talks to
`http://127.0.0.1:8188` unless `-Server` says otherwise. On a machine that
blocks unsigned scripts, add `-ExecutionPolicy Bypass` to that one call.

### Pre-submit limit

A stock ComfyUI instance has a single `prompt_worker`. Many tasks can sit in
the queue, but they run **one after another**.

The *pre-submit limit* (1 to 8, default 1) controls how many tasks the plugin
hands over to ComfyUI at a time. Everything above that stays in the plugin's
own *Plugin queue*. It is **not** a GPU parallelism setting - real parallelism
needs several ComfyUI instances.

### Durations

A card shows three different things, and never mixes them up:

- **Backend queue** - the task is with ComfyUI and has not started yet,
- **Running** - the task is executing right now,
- **Duration** - how long it took once it finished.

The running timer starts from the server's own `execution_start` event, so
it is not an estimate.

### Output previews

| Type | How it is shown |
|---|---|
| Image | thumbnail grid, click for the full size |
| Video / Audio | inline player |
| Text | the text itself, plus a link to the file |
| 3D | the file name with an open/download link |
| Unknown | the file name and a download link - **never dropped silently** |

Every media URL goes through ComfyUI's own `/view` endpoint. The plugin never
builds a disk path, and it never accepts one from the browser.

### The duration archive

Every **successful** run is stored in a local SQLite database
(`data/duration_history.sqlite3`, git-ignored) and keyed by a signature of
the workflow:

- the signature is `SHA256(canonical_json(normalized_api_prompt))` with
  `signature_version = 1`,
- normalisation recursively strips `seed` and `noise_seed`, so a new random
  seed does not create a new record - but a different model, step count,
  resolution or prompt does,
- only successful runs count; failures and cancellations do not,
- every `prompt_id` is counted once, so a page reload cannot inflate the
  statistics.

A card then shows *last run* and *average (n runs)*. These are **references**,
not a prediction of the remaining time: hardware load, caches, model state and
parameter changes all affect the real duration.

### Sound and notifications

When a task finishes you can get a chime and a desktop notification.

Several tasks often finish within the same second, so the chimes are **merged**
into one - playing them all at once would sum their amplitude and burst. Every
chime also runs through one shared limiter.

The **sound** switch is absolute: it covers the completion chime, the error
tone and the preview alike. With the sound off nothing this plugin plays is
audible, and *Test sound* says so instead of failing silently.

**Minimum sound duration** sets how long a task has to run before it is worth
a chime. The default is 20 seconds: a shorter task raises a desktop
notification but stays silent, because a queue that answers in a second should
not interrupt. Set it to `0` to ring for every finished task. The gate
applies to the completion chime only - a failure always makes a sound, even
when the task died within a second.

The browser only allows audio after a user gesture, so the first click
anywhere in ComfyUI opens the audio context.

### Notifying from another extension

Every sound and every desktop notification of this plugin goes through one
notification hub. Another extension can hand its own task results to that hub
and is then governed by the same switch, the same minimum duration and the
same merge window as the queue's own tasks.

```js
window.RHTaskQueue.announce({
  id: promptId,            // dedupe key: one announcement per prompt id
  status: 'completed',     // 'completed' | 'failed' | 'cancelled'
  durationSeconds: 12.3,   // optional; unknown means "do not gate"
  outputCount: 2,
  message: 'the error text',
  source: 'my-extension',
});
```

| Call | Purpose |
|---|---|
| `RHTaskQueue.announce(payload)` | announce a finished task |
| `RHTaskQueue.testSound()` | play the preview (respects the sound switch) |
| `RHTaskQueue.isSoundEnabled()` | is the sound switch on? |
| `RHTaskQueue.getConfig()` | the current notification settings |

The hub only exists while this extension is loaded. An extension that
announces into it should stay quiet when `window.RHTaskQueue` is undefined.

---

## The plugin's own HTTP API

All routes live under `/rh_queue` and are only used by the plugin itself.

| Route | Method | Purpose |
|---|---|---|
| `/rh_queue/health` | GET | version, database state, capability probe (Jobs API / Legacy / cancel) |
| `/rh_queue/estimate` | POST | last duration, average duration, sample count for a signature |
| `/rh_queue/record` | POST | store one successful run (idempotent per prompt id) |
| `/rh_queue/history` | GET | paged duration records |
| `/rh_queue/history/{signature}` | DELETE | delete one duration record |
| `/rh_queue/workflow_titles` | GET | graph id to workflow title map |
| `/rh_queue/reveal` | POST | open the output folder in the file explorer |
| `/rh_queue/policy` | GET | the current run mode, the readings and the decision |
| `/rh_queue/policy` | POST | set the run mode |
| `/rh_queue/policy/precheck` | GET | read the machine and get a recommendation |
| `/rh_queue/power/submit` | POST | hand a task over under a chosen mode |
| `/rh_queue/power/status` | GET | the state of a task handed over that way |
| `/rh_queue/power/restore` | POST | give the process its normal priority and cores back |
| `/rh_queue/power/apply` | POST | apply the decision to this process, or only report it |

**The backend stores no task state, runs no queue and keeps no outputs.**
Those always come from ComfyUI's own API.

The power routes are meant to be called from outside as well - from a script
or an agent - and the command line wrapper in `tools/` is a thin client for
them. The backend never starts or stops ComfyUI and never touches a port:
it only adjusts its own process.

---

## Known limits

- With the browser completely closed, the plugin queue is not dispatched and no
  system notification appears - that is a browser limitation. A real
  background daemon would be needed for that.
- With several tabs open, only one tab dispatches the queue (a localStorage
  lease plus a BroadcastChannel). The others stay in sync. If the tab holding
  the lease loses the connection to the backend, it hands the lease over.
- A task that was submitted by **another** client - the API, another browser,
  another machine - has no `execution_start` event for this tab. The running
  timer then starts from the moment the task was first seen running, so it can
  be slightly late. The plugin cannot know when such a task really started.
- ComfyUI's own history retention still applies. The plugin stores duration
  summaries only; it is not an output archive.
- On a backend without a per-job cancel API, the *Cancel* button reports that
  cancelling is not supported instead of pretending to succeed.
- The power policy **cannot set a watt limit and cannot touch the fan**. On a
  laptop GPU the power limit is not scriptable and the fan speed is not
  readable. The policy limits the concurrency, leaves a pause between two
  handovers and lowers the priority and the core count of the process - and
  it reports that honestly instead of claiming a power wall it does not have.
- The readings are only as good as `nvidia-smi`. When it is missing or
  reports nothing, the policy holds its current state and says so instead of
  guessing.
- The apply layer only ever touches the ComfyUI process: its priority and
  its core count. It never touches another program, never sets a watt
  limit, never changes the power plan and never addresses the fan. Both
  switches are off by default, so out of the box nothing is changed at all.

---

## Development

`@powershell
# Frontend unit tests - pure logic, no browser required
node --test tests/js

# Backend unit tests
python -m pytest tests -q

# End-to-end check - needs ComfyUI on 127.0.0.1:8188
node tests/verify/verify_duration.mjs

# Verify the low power run mode in a real browser - needs ComfyUI running
node tools/rh-verify.mjs
`@

The last command starts a browser of its own, drives the real page with
real mouse clicks and prints one PASS or FAIL line per item. The items that
need a human - the notification permission and the sound - are listed in
[docs/handoff/2026-11-29-browser-checklist.md](docs/handoff/2026-11-29-browser-checklist.md).

Two self-test workflows ship with the plugin:

- `example_workflows/zerogpu-selftest.api.json` - a string literal saved to a
  text file, it never touches the GPU,
- `example_workflows/min-sdxl-512.api.json` - a 512x512 SDXL run in four steps.

### Project layout

`@text
ComfyUI-RH-TaskQueue/
├── __init__.py                  # WEB_DIRECTORY + backend route registration
├── backend/
│   ├── routes.py                # the thirteen /rh_queue/* routes
│   ├── duration_store.py        # SQLite (WAL + transactions + idempotency)
│   ├── fingerprint.py           # signature format validation
│   └── power_policy.py          # read the machine, decide, apply (off)
├── web/
│   ├── rh_task_queue.js         # the only file that registers an extension
│   ├── core/                    # api_client, task_model, task_store,
│   │                            # queue_manager, event_bridge, fingerprint,
│   │                            # snapshot, lock_policy, notifier,
│   │                            # notify_hub, settings, i18n
│   ├── locales/                 # zh-CN.js, en.js
│   ├── adapters/                # jobs_api, legacy_api
│   └── ui/                      # drawer, task_card, timing_text,
│                                # run_button, power_buttons, toast,
│                                # output_preview, styles
├── tools/                       # rh-power.ps1, the command line wrapper
├── tests/                       # pytest + node:test + end-to-end script
├── example_workflows/
└── docs/
`@

Only `web/rh_task_queue.js` calls `app.registerExtension`. Everything else
is a plain ES module, so the frontend cannot mistake it for a second extension
entry point.

### Adding a language or a string

Language packs live in `web/locales/`. Both packs must carry exactly the
same keys - the test suite compares the two key lists, so a missing
translation fails the tests instead of blanking a label. See
[CONTRIBUTING.md](CONTRIBUTING.md).

---

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| No drawer appears | check the ComfyUI log for `[ComfyUI-RH-TaskQueue] registered /rh_queue/* routes`; without it the frontend still loads but the duration archive does not work |
| The drawer says *Duration store not ready* | `/rh_queue/health` is not reachable - check that the plugin folder is under `custom_nodes` and that ComfyUI was restarted |
| The header says *Legacy mode* | this ComfyUI has no `/api/jobs`, so the plugin fell back to `/queue` + `/history` |
| Tasks stay in *Plugin queue* | the pre-submit limit is used up, or auto dispatch is switched off |
| No chime | browsers block audio until the user interacts - press *Test sound* once |
| No desktop notification | notifications have to be enabled and granted; a denied permission is not asked again |
| The run button is missing | the button is inserted next to ComfyUI's own run button; if ComfyUI re-renders the toolbar, the plugin puts it back automatically |
| The `🌙` and `☀` buttons are missing | they are inserted after the run button; if ComfyUI re-renders the toolbar, reload the page |
| The queue never dispatches | the video memory headroom may be too small - the drawer says so; check `/rh_queue/policy/precheck` |
| The command line script is blocked | the machine blocks unsigned scripts - run it with `-ExecutionPolicy Bypass` for that call |

---

## License

[MIT](LICENSE) - Copyright (c) 2026 caramos2.

In plain words: anyone may use, copy, modify, merge, publish, distribute,
sub-license and sell this software, as long as the copyright notice and the
license text are kept. The software is provided **as is**, without warranty of
any kind - the authors are not liable for any claim, damage or other
liability arising from the use of it.

See [NOTICE.md](NOTICE.md) for the third-party notices. **This project
contains no third-party code**: everything was written for it, including the
SHA-256 implementation in `web/core/fingerprint.js`, which follows the
public FIPS 180-4 specification.

## Acknowledgements

- [ComfyUI](https://github.com/comfyanonymous/ComfyUI) - the host application.
  This plugin is not affiliated with it.
- The workflow duration archive idea came from the RunningHub task panel, which
  this plugin imitates in spirit but not in code.
