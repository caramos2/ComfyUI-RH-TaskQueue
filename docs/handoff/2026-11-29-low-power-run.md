# Handoff - low power run mode

Date: 2026-11-29
State: implementation complete, unit tests green, **not yet verified in a browser**
Release: no tag yet - the release decision is still open

---

## What is done

| Part | Where | State |
|---|---|---|
| Notification permission and in-page toast | `web/core/notify_hub.js`, `web/ui/toast.js` | done, unit tested |
| Power policy - read, decide, apply | `backend/power_policy.py` | done, unit tested |
| Six agent routes | `backend/routes.py` | done, unit tested |
| Partial freeze and the seed policy | `web/core/lock_policy.js` | done, unit tested |
| Two run buttons | `web/ui/power_buttons.js` | done, unit tested |
| Run mode and seed settings in the drawer | `web/ui/drawer.js` | done, unit tested |
| Command line wrapper | `tools/rh-power.ps1` | done, verified against a local mock server |
| Documentation | `README.md`, `README.zh-CN.md`, `CHANGELOG.md` | done |

The test suites are `node --test tests/js` (102 tests) and
`python -m pytest tests -q` (37 tests). Both are green.

---

## The decisions that shape it

1. **No watt limit, and the documentation says so.** On a laptop GPU under
   WDDM the power limit is not scriptable and the fan speed is neither
   readable nor settable. The policy therefore works on the dimensions that
   exist: concurrency, the pause between two handovers, the priority and the
   core count of the process, and the heat level. The real power ceiling
   stays a manual choice in the laptop's own control software.
2. **The daytime path never touches the global GPU state.** No clock lock, no
   power plan, no TGP. The apply layer is behind two switches
   (`apply_enabled` and `allow_global_gpu`) that both default to false.
3. **The freeze is partial.** The resolution and the duration are the ones
   from the submit, the seed is fresh for every run, everything else is read
   from the canvas when the task is dispatched.
4. **The two power buttons carry their mode with the task.** A low power
   task paces the queue even when the global mode is permissive, and a full
   load task may use more slots - but it is still downgraded by the heat
   guard and paused by the video memory guard.
5. **The plugin never starts or stops ComfyUI and never touches a port.**
   The startup and the shutdown stay with the user's own launcher.

---

## What is not done

- **No browser verification.** ComfyUI was not running while this work was
  done. The two new buttons, the two new selects in the drawer, the
  notification permission flow and the dispatch with a refreshed prompt have
  not been seen in a real browser yet.
- **No tag and no release.** The version tag is deliberately left open.
- **The apply layer has never been switched on.** It is written, guarded and
  tested, but it stays off until it is asked for explicitly.
- **The command line wrapper was verified against a mock server**, not
  against a live ComfyUI.

---

## Next steps

1. Start ComfyUI, reload the page and open the drawer.
2. Check that the `🌙` and `☀` buttons appear next to the run button and
   that each of them queues a task.
3. Check the two new selects in the drawer - the run mode and the seed - and
   that changing them takes effect.
4. Check the notification permission flow: the first click has to ask for
   the permission, and a denied permission has to explain itself.
5. Watch a dispatch with the queue open: the resolution and the duration of
   the queued task have to stay the ones from the submit, the seed has to
   change, and the other parameters have to follow the canvas.
6. Run `tools/rh-power.ps1 -Precheck` against the live server and compare
   the readings with `nvidia-smi`.
7. Only then decide about the tag and the release.

---

## Backups

Every file that was touched was copied into a timestamped backup directory
before the first edit, and the result was verified by file count and
checksum. The backup lives in the local tooling directory **outside** this
repository - its exact path is machine specific and therefore not written
here. The directory is named after the feature and the moment of the
backup, for example `backup-<feature>-<yyyyMMdd-HHmmss>/`.

---

## Where to look first

| Question | File |
|---|---|
| What does the policy decide and why? | `backend/power_policy.py` |
| Which routes exist? | `backend/routes.py` |
| What does a queued task run with? | `web/core/lock_policy.js` |
| How is the queue paced? | `web/core/queue_manager.js` |
| What do the new buttons do? | `web/ui/power_buttons.js` |
| How is it called from a shell? | `tools/rh-power.ps1` |
