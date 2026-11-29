# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Low power and full load run modes, a partial freeze for queued tasks, and an
HTTP plus command line path for agents.

### Added

- **Desktop notification permission** - the browser only grants it from inside
  a user gesture, so the first click anywhere in ComfyUI asks for it. A
  denied permission explains itself in the drawer, and an in-page toast takes
  over while the notification bar is not available yet.
- **Power policy** - a backend layer that reads the GPU temperature, the
  video memory and the other programs that use the GPU, and turns those
  readings into a decision: how many tasks may be in flight, how long to wait
  between two handovers, and how far the process is slowed down.
- **Two run buttons** - a `🌙 Low power` and a `☀ Full load` button next to
  the run button. They queue a task like the run button does and only differ
  in how the queue behaves while it waits. The full load mode is still bound
  by the heat guard and the video memory guard.
- **Run mode and seed settings** - the drawer decides what the run button
  follows (*Follow the check*, *Standard* or *Full load*) and what happens to
  the seed of a queued task (*Fresh each run*, *Follow the canvas* or *Keep
  it*).
- **Agent routes** - seven new routes under `/rh_queue`: read and set the run
  mode, run a precheck before a submission, hand a task over under a chosen
  mode, ask for the state of such a task, restore the normal priority and
  core count, and apply the decision to the process.
- **A dry run for the apply layer** - the apply layer can report what it
  would do without changing anything, so "switched off" is a state that can
  be tested and not only a promise.
- **Command line wrapper** - `tools/rh-power.ps1` is a thin client for those
  routes, so a script or an agent can queue work without a browser.
- **In-page toast** - while the browser has not granted the notification
  permission, a task that ends is announced in the corner of the page.
- **One command to verify it** - `node tools/rh-verify.mjs` starts a browser
  of its own, drives the real page with real mouse clicks and prints one
  PASS or FAIL line per item. The items that need a human - the permission
  bubble and the sound - are listed in a checklist next to it.

### Changed

- **The freeze is now a partial freeze.** A queued task keeps the resolution
  and the duration it was submitted with, gets a fresh seed for every run and
  reads every other parameter from the canvas when it is dispatched. A fully
  frozen snapshot kept the seed of the submission, so every run of the same
  workflow produced the same picture.
- The queue pauses itself when less than 4 GB of video memory are free, and
  waits between two handovers in the low power mode.

### Fixed

- Two parallel dispatches could hand the same task over twice. The dispatch
  is serialised now, and a task is claimed for the duration of its handover.

## [0.2.0] - 2026-11-28

Notification hub, minimum sound duration and a complete sound switch.

### Added

- **Minimum sound duration** - a task that finished faster than the configured
  threshold (20 seconds by default) raises a desktop notification but does not
  ring. The threshold is a setting in the drawer; `0` rings for every
  finished task.
- **Error tone** - a failed task makes a sound of its own, and a cancelled
  task stays quiet.
- **Notification hub** - every sound and every desktop notification of the
  plugin goes through one hub, and other extensions can hand their own task
  results to it through `window.RHTaskQueue.announce()`. A task started by
  another extension is then governed by the same switch, the same minimum
  duration and the same merge window as the queue's own tasks.

### Changed

- The sound switch covers every sound the plugin makes now: the completion
  chime, the error tone and the preview. *Test sound* explains the refusal
  instead of doing nothing at all.
- The audio context is opened by the first click anywhere in ComfyUI, so the
  chime is no longer silent until the preview button is pressed.

### Fixed

- A minimum sound duration typed into the drawer is stored even when it is
  never confirmed with a blur.

## [0.1.0] - 2026-11-17

First public release.

### Added

- **Task drawer** - a RunningHub-style panel on the right edge of ComfyUI that
  lists every task the plugin knows about, with status, workflow name, output
  count and the reason for a failure.
- **Real execution timing** - the drawer separates *waiting in the backend*
  from *actually running*, and counts the running time from the server's own
  `execution_start` event instead of guessing it from a poll.
- **Workflow names** - the backend indexes the workflow files in
  `user/default/workflows` and reports a graph id to title map, so a card can
  show the name of the workflow that ran.
- **Frozen-parameter run button** - a green `❄ Run` button next to ComfyUI's
  own run button. It freezes the canvas into a snapshot and queues that
  snapshot, so a queued task keeps the parameters it had when it was queued
  instead of whatever the canvas carries when its turn arrives.
- **Plugin-managed queue** - the plugin's own submission queue with a
  configurable pre-submit limit (1-8), auto dispatch, and a badge on the run
  button showing how many tasks are waiting. Queued tasks survive a page
  reload and are shared between browser tabs.
- **Output previews** - images, video, audio, 3D files and text are rendered
  per media type. Unknown media types are kept as a downloadable entry rather
  than dropped silently.
- **Open folder** - reveals the first output file of a task in the file
  explorer.
- **Workflow duration archive** - successful runs are stored in a local
  SQLite database, keyed by a SHA-256 signature of the workflow, so a card can
  show "last run" and "average" as a reference.
- **Completion chime and desktop notifications** - several tasks finishing at
  the same moment are merged into a single chime, and every chime runs through
  one shared limiter so they cannot stack into a blast of sound.
- **Bilingual interface** - Simplified Chinese and English, chosen from the
  browser language or pinned in the drawer.

### Fixed

- The drawer panel no longer covers ComfyUI's toolbar row, so the native queue
  button and the plugin's own run button stay clickable while the drawer is
  open.

[Unreleased]: https://github.com/caramos2/ComfyUI-RH-TaskQueue/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/caramos2/ComfyUI-RH-TaskQueue/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/caramos2/ComfyUI-RH-TaskQueue/releases/tag/v0.1.0
