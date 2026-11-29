# Handoff - low power run mode

Date: 2026-11-29
State: implementation complete, unit tests green, **not yet verified in a browser**
Release: no tag yet - the release decision is still open

---

## How to verify it in one command

```powershell
node tools/rh-verify.mjs
```

It needs ComfyUI to be running - it never starts it and never stops it,
because the server belongs to the user's own launcher. The command starts a
browser of its own, drives the real page with real mouse clicks, checks the
server half and the browser half, and prints one PASS or FAIL line per item
followed by a summary. The exit code is 0 when everything passed.

The items that a human has to do - the permission bubble and the sound -
are listed in `docs/handoff/2026-11-29-browser-checklist.md`, together
with what to click and what to look for in every one of them.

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
| Browser verification | `tools/rh-verify.mjs` + the checklist | done, driven against a local mock server |
| Apply layer - this process only | `backend/power_policy.py` | done, switched on once with real values |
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
- **The apply layer stays off.** It is written, guarded and tested, and it was
  switched on once to verify it - but both switches start at false, so it
  does nothing until it is asked for explicitly.
- **The command line wrapper was verified against a mock server**, not
  against a live ComfyUI.

---

## Next steps

1. Start ComfyUI with the user's own launcher.
2. Run `node tools/rh-verify.mjs` and read the PASS and FAIL lines.
3. Work through the two items a human has to do in
   `docs/handoff/2026-11-29-browser-checklist.md`: the permission bubble
   and the sound.
4. Compare `tools/rh-power.ps1 -Precheck` with `nvidia-smi`.
5. Only then decide about the tag and the release.

---

## Backups

Every file that was touched was copied into a timestamped backup directory
before the first edit, and the result was verified by file count and
checksum. The backup lives in the local tooling directory **outside** this
repository - its exact path is machine specific and therefore not written
here. The directory is named after the feature and the moment of the
backup, for example `backup-<feature>-<yyyyMMdd-HHmmss>/`.

---

## The apply layer, verified with real values

The apply layer was switched on once, against **this process only**, and the
result was read back by an independent reader: PowerShell's `Get-Process`,
which does not go through the API the plugin uses.

| | before | after the apply | after the restore |
|---|---|---|---|
| priority class | Normal | BelowNormal | Normal |
| CPU affinity mask | 16777215 (24 cores) | 255 (8 cores) | 16777215 (24 cores) |
| GPU clock lock | not set | not set | not set |

The log lines it wrote:

```
[ComfyUI-RH-TaskQueue] power policy applied to this process: mode=standard priority=below_normal cores=8 mask=255 global_gpu=False
[ComfyUI-RH-TaskQueue] power policy restored for this process: priority=normal mask=16777215
```

What the run proves:

- **this process can be adjusted** - the priority and the core count of the
  process that asked for it really changed,
- **no other process is touched** - the probe runs in a process of its own,
  and the test runner kept its own priority and its own cores,
- **the switches are off by default** - `apply_enabled` and
  `allow_global_gpu` both start at false, and a request without
  `apply_enabled` changes nothing at all.

What it never did: it set no watt limit, changed no power plan, addressed no
fan and locked no GPU clock (`global_gpu=False` throughout). The clock lock
stays behind `allow_global_gpu`, which was false for the whole run.

### Two defects the verification uncovered

Both were silent - the calls reported success while nothing happened:

1. **The pseudo handle of the current process was truncated.** On a 64 bit
   Windows that handle is a pointer sized value. Without a declared return
   type it was cut to 32 bits, so every call that used it worked on a
   handle that does not exist. The priority change and the core limit had
   therefore **never taken effect**.
2. **`GetPriorityClass` does not fill its value out on this machine.** It
   reports the class in the return value instead. The reader now accepts
   both shapes and answers "unknown" rather than a wrong number.

A dry run was added for the same reason: "switched off" is now a state that
can be tested instead of only a promise.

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
| How is it verified in a browser? | `tools/rh-verify.mjs` |
| What does the apply layer touch? | `backend/power_policy.py` |
