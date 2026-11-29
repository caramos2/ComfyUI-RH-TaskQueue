# Browser checklist - the low power run mode

One command covers everything that can be checked automatically:

```powershell
node tools/rh-verify.mjs
```

It starts a browser of its own, drives the real page with real mouse clicks
and prints one PASS or FAIL line per item, then a summary. It needs ComfyUI
to be running; it never starts it and never stops it, because the server
belongs to your own launcher.

Two things cannot be automated: the permission bubble and the sound live in
the browser's own chrome, not in the page. They are at the end of this list.

---

## What the script checks

| Item | What it proves |
|---|---|
| `server-health` | the plugin backend is registered |
| `policy-decisions` | the policy reports a decision for the standard and the full mode |
| `policy-precheck` | the precheck reads the machine |
| `ui-*` | the new files are served and carry the expected markers |
| `agent-submit`, `agent-status` | an agent can queue a task and read its state back |
| `plugin-loaded` | the extension is live in the page |
| `run-buttons` | the run, the low power and the full load button are there |
| `lowpower-button`, `fullpower-button` | each power button queues a task with its own mode |
| `drawer-selects` | the run mode and the seed select are in the drawer |
| `seed-policy` | the seed select really changes the setting |
| `run-mode-select` | the run mode select reaches the backend |
| `partial-freeze` | a queued task keeps the resolution and the duration |
| `fresh-seed` | a queued task gets a new seed for every dispatch |
| `toast-fallback` | the in page toast appears while the permission is missing |
| `denied-hint` | the drawer explains a refused permission |

## What the script cannot check

| Item | Why |
|---|---|
| the permission bubble | it is the browser's own window, not the page |
| the sound | it needs an audio device and a human ear |

---

## The manual part, item by item

Start ComfyUI with your own launcher, then run the command above first. It
covers everything below that can be automated; the remaining items are for
the eye and the ear.

### 1. The three run buttons

| | |
|---|---|
| Where | the toolbar, right next to ComfyUI's own run button |
| Do | look at the toolbar |
| Expect | `❄ Run`, `🌙 Low power` and `☀ Full load`, in that order |
| Pass | all three are there and nothing overlaps the drawer |
| Fail | one of the power buttons is missing - reload the page, the toolbar was re-rendered |

### 2. The low power button queues a task

| | |
|---|---|
| Where | the `🌙 Low power` button |
| Do | press it once |
| Expect | the button flashes a count, and a card appears in the drawer |
| Pass | a card appears and the badge on the run button shows the waiting count |
| Fail | nothing appears - the console log of the browser says why |

### 3. The full load button queues a task

Same as above, with `☀ Full load`.

### 4. Which mode a task got

| | |
|---|---|
| Where | the browser console |
| Do | run `__rhTaskQueue.queueManager.getAll().map((r) => r.policy)` |
| Expect | `standard` for the low power task and `full` for the full load one |
| Pass | both modes are there |
| Fail | the mode is `follow` - the button did not carry its mode with the task |

### 5. The run mode in the drawer

| | |
|---|---|
| Where | the drawer, the control area, the *Run mode* select |
| Do | change it to *Standard* |
| Expect | the backend reports the same: `/rh_queue/policy` answers `"mode": "standard"` |
| Pass | the backend follows the select |
| Fail | the backend still says `auto` - the request never reached it |

Set it back to *Follow the check* afterwards.

### 6. The seed in the drawer

| | |
|---|---|
| Where | the drawer, the control area, the *Seed* select |
| Do | change it to *Keep it*, then reload the page |
| Expect | the select still shows *Keep it* |
| Pass | the setting survives the reload |
| Fail | it falls back - the setting was not stored |

### 7. A queued task keeps its resolution and gets a new seed

| | |
|---|---|
| Where | a workflow with a resolution and a seed field |
| Do | queue it with the low power button, change the resolution on the canvas, let it be dispatched |
| Expect | the run uses the resolution of the moment you queued it, and a seed that is not the one of the snapshot |
| Pass | the resolution stayed and the seed changed |
| Fail | the resolution followed the canvas - the partial freeze is not working |

### 8. The notification permission - the part a human has to do

| | |
|---|---|
| Where | the bubble at the left of the address bar |
| Do | click anywhere in the ComfyUI page the first time, then answer the bubble |
| Expect | the bubble appears, and after allowing it the *Notifications* switch in the drawer is on |
| Pass | the bubble appeared and the switch is on |
| Fail | no bubble - the browser has the permission blocked for this site; allow it in the icon left of the address bar |

### 9. The refused permission

| | |
|---|---|
| Where | the drawer, the hint line under the controls |
| Do | block the permission for the site, then click in the page |
| Expect | a yellow hint in the drawer saying the browser refused the notification |
| Pass | the hint appears and names the reason |
| Fail | nothing - the refusal is silent and the user does not know why |

### 10. The toast fallback

| | |
|---|---|
| Where | the bottom right corner of the page |
| Do | with no permission granted, run a task and let it end |
| Expect | a small dark card with the title and the duration |
| Pass | the card appears |
| Fail | nothing appears - the browser had the permission granted after all, or the sound switch is off |

### 11. The sound

| | |
|---|---|
| Where | the speakers |
| Do | press *Test sound* in the drawer |
| Expect | one chime |
| Pass | it rings |
| Fail | it stays silent - the browser needs a click in the page first, and the sound switch must be on |

A task that ends faster than the *Minimum sound* setting stays silent on
purpose and only raises a notification.

---

## What to do when the script reports a failure

| Failing item | Where to look |
|---|---|
| `server-health` | the ComfyUI log: `[ComfyUI-RH-TaskQueue] registered /rh_queue/* routes` |
| `ui-*` | the plugin folder has to be under `custom_nodes`, and a backend change needs a restart |
| `run-buttons` | reload the page; if it stays, the browser console has the reason |
| `*button` | the browser console, `[rh_queue]` lines |
| `drawer-selects` | the drawer may be too narrow - widen it and look again |
| `seed-policy`, `run-mode-select` | the browser console, and the backend log |
| `partial-freeze`, `fresh-seed` | the workflow may have no resolution or no seed field - the script says which |
| `toast-fallback`, `denied-hint` | the permission state of the browser for this site |

## What the script touches

- It starts a browser of its own with a profile of its own, and closes it
  again.
- It submits the self test workflow that ships with the plugin, which never
  touches the GPU.
- It changes the run mode and the seed setting, and puts them back.
- It never starts ComfyUI, never stops it and never touches a port.
