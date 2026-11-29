"""The power policy for background work.

This module turns the state of the machine into "how should the plugin run
right now". It reads the GPU, it decides, and - only when explicitly
enabled - it applies the decision.

Machine facts (measured, not assumed):

* `nvidia-smi -pl` is **not supported** on this laptop under WDDM, so there
  is no watt wall to set. The only scriptable levers are the GPU clock
  lock, the CPU limits, the concurrency and the pacing.
* `fan.speed` reads back as N/A and there is no command to set it, so the
  fan cannot be driven from here. Lowering the power is what lowers the
  fan demand.
* The GPU power plan is owned by Armoury Crate and its configuration is
  encrypted, so the real TGP ceiling can only be chosen by hand.

The levels below reuse the numbers that were already measured in the night
production project; the code here is written from scratch so the plugin
keeps zero dependencies.
"""

from __future__ import annotations

import logging
import os
import shutil
import subprocess
import time

# The levels, with the numbers that were measured on this machine.
LEVELS = {
    "silent": {"gpu_min": 210, "gpu_max": 400, "cpu_max": 40, "cores": 8},
    "pre": {"gpu_min": 210, "gpu_max": 300, "cpu_max": 25, "cores": 6},
    "urgent": {"gpu_min": 210, "gpu_max": 210, "cpu_max": 15, "cores": 4},
}
LEVEL_ORDER = ("silent", "pre", "urgent")

# Temperature thresholds with hysteresis, measured on this machine.
T_ENTER_PRE = 72.0
T_ENTER_URGENT = 80.0
T_CRITICAL = 88.0
T_EXIT = 64.0
SUSTAIN_PRE_S = 180
SUSTAIN_URGENT_S = 120
SUSTAIN_EXIT_S = 300

# A task never starts when the free video memory drops below this.
DEFAULT_VRAM_HEADROOM_MIB = 4096
# Above this much free memory a full load may use three slots.
FULL_LOAD_HEADROOM_MIB = 8192

# How long the standard mode waits between two dispatches.
STANDARD_THROTTLE_SECONDS = 3

MODES = ("auto", "standard", "full")

_GPU_FIELDS = (
    "power_draw",
    "utilization",
    "memory_used_mib",
    "memory_total_mib",
    "temperature_c",
    "clock_mhz",
)


def _to_float(value):
    try:
        text = str(value).strip()
        if not text or text.upper() in ("N/A", "NA", "[N/A]"):
            return None
        return float(text)
    except (TypeError, ValueError):
        return None


def _to_int(value):
    number = _to_float(value)
    if number is None:
        return None
    return int(number)


def parse_gpu_csv(text):
    """Parse one `nvidia-smi --query-gpu=...` line into a dict.

    A field that reads N/A becomes None instead of zero: "not reported" and
    "reported as zero" must not be confused.
    """
    if not text:
        return None
    line = ""
    for candidate in str(text).splitlines():
        if candidate.strip():
            line = candidate.strip()
            break
    if not line:
        return None
    parts = [part.strip() for part in line.split(",")]
    if len(parts) < len(_GPU_FIELDS):
        return None
    values = parts[: len(_GPU_FIELDS)]
    data = {
        "power_draw": _to_float(values[0]),
        "utilization": _to_float(values[1]),
        "memory_used_mib": _to_int(values[2]),
        "memory_total_mib": _to_int(values[3]),
        "temperature_c": _to_float(values[4]),
        "clock_mhz": _to_int(values[5]),
    }
    return data


def parse_process_csv(text):
    """Parse `nvidia-smi --query-compute-apps=pid,process_name` output."""
    result = []
    if not text:
        return result
    for line in str(text).splitlines():
        line = line.strip()
        if not line:
            continue
        pid_text, _, name = line.partition(",")
        pid = _to_int(pid_text)
        name = name.strip()
        if not name:
            continue
        result.append({"pid": pid, "name": name})
    return result


def thermal_level(temp, state, now=None):
    """The heat level of the machine, with hysteresis.

    `state` carries the current level and the moment it was entered. A
    level is only entered after the threshold held for the required time,
    and only left after the machine stayed cool for the exit time - that is
    what keeps a short spike from flapping the policy.
    """
    now = time.time() if now is None else now
    level = (state or {}).get("level") or "silent"
    since = (state or {}).get("since") or now
    if temp is None:
        return level, "no-temperature"
    if temp >= T_CRITICAL:
        return "urgent", "critical %.0fC" % temp
    if temp >= T_ENTER_URGENT and (now - since) >= SUSTAIN_URGENT_S:
        return "urgent", "urgent %.0fC for %ds" % (temp, now - since)
    if temp >= T_ENTER_PRE and (now - since) >= SUSTAIN_PRE_S:
        return "pre", "pre %.0fC for %ds" % (temp, now - since)
    if temp < T_EXIT and (now - since) >= SUSTAIN_EXIT_S:
        index = LEVEL_ORDER.index(level) if level in LEVEL_ORDER else 0
        return LEVEL_ORDER[max(0, index - 1)], "cool %.0fC for %ds" % (temp, now - since)
    return level, "hold %.0fC" % temp


def decide(readings, mode="auto", level="silent", vram_headroom_mib=DEFAULT_VRAM_HEADROOM_MIB):
    """Turn the readings into a decision. Pure function.

    The decision says which mode to run in, how many tasks may be in flight
    at once, how long to wait between two dispatches and how much CPU the
    process may use.
    """
    readings = readings or {}
    reasons = []
    if mode not in MODES:
        mode = "auto"

    available = bool(readings.get("available"))
    if not available:
        reasons.append("gpu-state-unavailable")
        level = "pre"
        mode = "standard"

    memory_used = readings.get("memory_used_mib")
    memory_total = readings.get("memory_total_mib")
    headroom = None
    if isinstance(memory_used, int) and isinstance(memory_total, int):
        headroom = memory_total - memory_used
    other = readings.get("other_consumers") or []

    if level != "silent":
        reasons.append("thermal-level-%s" % level)
        mode = "standard"
    if other:
        reasons.append("other-gpu-consumers=%d" % len(other))
        if mode == "auto":
            mode = "standard"

    if mode == "auto":
        mode = "full"
    if mode == "full":
        reasons.append("mode-full")
    else:
        reasons.append("mode-standard")

    paused = False
    if headroom is not None and headroom < vram_headroom_mib:
        paused = True
        reasons.append("vram-headroom-%dM" % headroom)
        mode = "standard"

    if mode == "full":
        concurrency = 3 if headroom is None or headroom >= FULL_LOAD_HEADROOM_MIB else 2
        throttle = 0
        cpu_max = 100
        cores = None
    else:
        concurrency = 1
        throttle = STANDARD_THROTTLE_SECONDS
        cpu_max = LEVELS["silent"]["cpu_max"]
        cores = LEVELS["silent"]["cores"]

    return {
        "mode": mode,
        "level": level,
        "concurrency": concurrency,
        "throttle_seconds": throttle,
        "cpu_max_percent": cpu_max,
        "cpu_cores": cores,
        "gpu_clock_lock": None,
        "paused": paused,
        "vram_headroom_mib": headroom,
        "reasons": reasons,
    }


def _default_runner(args, timeout=10):
    try:
        completed = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            creationflags=0x08000000 if os.name == "nt" else 0,
        )
    except Exception as exc:  # pragma: no cover - depends on the machine
        logging.debug("[ComfyUI-RH-TaskQueue] command failed: %s", exc)
        return ""
    return completed.stdout or ""


class GpuReader:
    """Reads the GPU state. Every command is read-only."""

    def __init__(self, runner=None, smi="nvidia-smi", timeout=10):
        self.runner = runner or _default_runner
        self.smi = smi
        self.timeout = timeout

    def available(self):
        return shutil.which(self.smi) is not None or self.runner is not _default_runner

    def read(self):
        if not self.available():
            return {"available": False}
        query = ",".join(_GPU_FIELDS)
        out = self.runner(
            [
                self.smi,
                "--query-gpu=" + query,
                "--format=csv,noheader,nounits",
            ],
            self.timeout,
        )
        data = parse_gpu_csv(out)
        if data is None:
            return {"available": False}
        data["available"] = True
        return data

    def processes(self):
        if not self.available():
            return []
        out = self.runner(
            [self.smi, "--query-compute-apps=pid,process_name", "--format=csv,noheader"],
            self.timeout,
        )
        return parse_process_csv(out)


# The priority classes this plugin uses. The names are what a human
# reads in the task manager.
BELOW_NORMAL_PRIORITY = 0x00004000
NORMAL_PRIORITY = 0x00000020
PRIORITY_CLASSES = {
    0x00000000: "idle",
    NORMAL_PRIORITY: "normal",
    BELOW_NORMAL_PRIORITY: "below_normal",
    0x00008000: "above_normal",
    0x00010000: "high",
    0x00020000: "realtime",
}


# The pseudo handle of the current process is a pointer sized value.
# Without a declared return type it is truncated to 32 bits on a 64 bit
# Windows, and every call that uses it then works on a handle that does not
# exist - which fails quietly.
_KERNEL32 = None
_KERNEL32_READY = False


def _kernel32():
    """kernel32 with the signatures this module needs."""
    global _KERNEL32, _KERNEL32_READY
    if not _KERNEL32_READY:
        _KERNEL32_READY = True
        if os.name != "nt":
            _KERNEL32 = None
        else:
            try:
                import ctypes
                from ctypes import wintypes

                kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
                kernel32.GetCurrentProcess.restype = ctypes.c_void_p
                kernel32.GetPriorityClass.argtypes = [
                    ctypes.c_void_p,
                    ctypes.POINTER(ctypes.c_ulong),
                ]
                kernel32.GetPriorityClass.restype = wintypes.BOOL
                kernel32.SetPriorityClass.argtypes = [
                    ctypes.c_void_p,
                    ctypes.c_ulong,
                ]
                kernel32.SetPriorityClass.restype = wintypes.BOOL
                kernel32.GetProcessAffinityMask.argtypes = [
                    ctypes.c_void_p,
                    ctypes.POINTER(ctypes.c_size_t),
                    ctypes.POINTER(ctypes.c_size_t),
                ]
                kernel32.GetProcessAffinityMask.restype = wintypes.BOOL
                kernel32.SetProcessAffinityMask.argtypes = [
                    ctypes.c_void_p,
                    ctypes.c_void_p,
                ]
                kernel32.SetProcessAffinityMask.restype = wintypes.BOOL
                _KERNEL32 = kernel32
            except Exception as exc:  # pragma: no cover - platform specific
                logging.debug(
                    "[ComfyUI-RH-TaskQueue] kernel32 unavailable: %s", exc
                )
                _KERNEL32 = None
    return _KERNEL32


def _current_process():
    """The pseudo handle of this process, or None."""
    kernel32 = _kernel32()
    if kernel32 is None:
        return None
    try:
        return kernel32.GetCurrentProcess()
    except Exception as exc:  # pragma: no cover - platform specific
        logging.debug("[ComfyUI-RH-TaskQueue] handle lookup failed: %s", exc)
        return None


# A priority class is never this value, so it can tell a call that did not
# write its result out from a real one.
_NO_PRIORITY = 0xFFFFFFFF


def read_priority_class():
    """The priority class of this process. Reads, changes nothing.

    Some systems ship a GetPriorityClass that never fills the value out.
    Such a call is reported as unknown instead of a wrong number.
    """
    kernel32 = _kernel32()
    if kernel32 is None:
        return None
    try:
        import ctypes

        value = ctypes.c_ulong(_NO_PRIORITY)
        handle = _current_process()
        returned = kernel32.GetPriorityClass(handle, ctypes.byref(value))
        if value.value != _NO_PRIORITY:
            return int(value.value)
        # Some systems report the class in the return value and never fill
        # the value out. A return value that is one of the known classes is
        # the class itself.
        code = int(returned or 0)
        if code in PRIORITY_CLASSES:
            return code
        return None
    except Exception as exc:  # pragma: no cover - platform specific
        logging.debug("[ComfyUI-RH-TaskQueue] priority read failed: %s", exc)
        return None


def read_affinity_mask():
    """The CPU affinity mask of this process. Reads, changes nothing."""
    kernel32 = _kernel32()
    if kernel32 is None:
        return None
    try:
        import ctypes

        handle = _current_process()
        process_mask = ctypes.c_size_t(0)
        system_mask = ctypes.c_size_t(0)
        ok = kernel32.GetProcessAffinityMask(
            handle, ctypes.byref(process_mask), ctypes.byref(system_mask)
        )
        if not ok:
            return None
        return int(process_mask.value)
    except Exception as exc:  # pragma: no cover - platform specific
        logging.debug("[ComfyUI-RH-TaskQueue] affinity read failed: %s", exc)
        return None


def affinity_mask_for(cores):
    """The mask a number of cores would mean. Computes, changes nothing."""
    count = os.cpu_count() or 1
    if not cores:
        return (1 << count) - 1
    return (1 << min(int(cores), count)) - 1


def _set_priority_class(value):
    """Set an absolute priority class on this process. Returns what was set."""
    kernel32 = _kernel32()
    if kernel32 is None or not value:
        return None
    try:
        handle = _current_process()
        if not kernel32.SetPriorityClass(handle, int(value)):
            return None
        return int(value)
    except Exception as exc:  # pragma: no cover - platform specific
        logging.debug("[ComfyUI-RH-TaskQueue] priority change failed: %s", exc)
        return None


def _set_priority(level):
    """Set the priority of this process by policy level."""
    if level == "standard":
        return _set_priority_class(BELOW_NORMAL_PRIORITY)
    return _set_priority_class(NORMAL_PRIORITY)


def _set_affinity_mask(mask):
    """Set an absolute affinity mask on this process. Returns what was set."""
    kernel32 = _kernel32()
    if kernel32 is None or mask is None:
        return None
    try:
        import ctypes

        handle = _current_process()
        if not kernel32.SetProcessAffinityMask(handle, ctypes.c_void_p(int(mask))):
            return None
        return int(mask)
    except Exception as exc:  # pragma: no cover - platform specific
        logging.debug("[ComfyUI-RH-TaskQueue] affinity change failed: %s", exc)
        return None


def _set_affinity(cores):
    """Limit this process to a number of CPU cores. 0 means no limit."""
    if os.name != "nt":
        return None
    return _set_affinity_mask(affinity_mask_for(cores))


def _lock_gpu_clocks(level):
    """Lock the GPU clocks. Only used when the caller allows it."""
    spec = LEVELS.get(level)
    if not spec:
        return False
    out = _default_runner(
        [
            "nvidia-smi",
            "-lgc",
            "%d,%d" % (spec["gpu_min"], spec["gpu_max"]),
        ]
    )
    return "not supported" not in (out or "").lower()


def _reset_gpu_clocks():
    _default_runner(["nvidia-smi", "-rgc"])


class PowerPolicy:
    """The policy of the running plugin."""

    def __init__(
        self,
        reader=None,
        mode="auto",
        apply_enabled=False,
        allow_global_gpu=False,
        vram_headroom_mib=DEFAULT_VRAM_HEADROOM_MIB,
    ):
        self.reader = reader or GpuReader()
        self.mode = mode if mode in MODES else "auto"
        self.apply_enabled = bool(apply_enabled)
        self.allow_global_gpu = bool(allow_global_gpu)
        self.vram_headroom_mib = int(vram_headroom_mib)
        self.state = {"level": "silent", "since": time.time()}
        self.last_decision = None
        # A dry run reports what would happen and changes nothing.
        self.dry_run = False
        # What this process looked like before the plugin touched it, so a
        # restore puts the exact original state back instead of guessing.
        self.original_priority = read_priority_class()
        self.original_affinity = read_affinity_mask()

    # -- reading -----------------------------------------------------------

    def readings(self):
        data = self.reader.read()
        data.setdefault("available", False)
        data["other_consumers"] = [
            entry for entry in self.reader.processes() if entry.get("pid") != os.getpid()
        ]
        return data

    def current_level(self):
        readings = self.reader.read()
        level, reason = thermal_level(readings.get("temperature_c"), self.state)
        if level != self.state.get("level"):
            self.state = {"level": level, "since": time.time()}
        return level, reason

    # -- deciding ----------------------------------------------------------

    def decide(self, readings=None, mode=None):
        data = readings if readings is not None else self.readings()
        level, _ = self.current_level()
        decision = decide(
            data,
            mode or self.mode,
            level,
            self.vram_headroom_mib,
        )
        self.last_decision = decision
        return decision

    def status(self):
        readings = self.readings()
        decision = self.decide(readings)
        level = decision["level"]
        # A decision for every explicit mode. A task that asks for the
        # standard or the full load gets exactly that - not the fallback the
        # global mode happens to be in.
        decisions = {
            "standard": decide(readings, "standard", level, self.vram_headroom_mib),
            "full": decide(readings, "full", level, self.vram_headroom_mib),
        }
        return {
            "mode": self.mode,
            "available_modes": list(MODES),
            "level": level,
            "decision": decision,
            "decisions": decisions,
            "readings": readings,
            "apply_enabled": self.apply_enabled,
            "allow_global_gpu": self.allow_global_gpu,
            "levels": LEVELS,
            "thresholds": {
                "enter_pre": T_ENTER_PRE,
                "enter_urgent": T_ENTER_URGENT,
                "critical": T_CRITICAL,
                "exit": T_EXIT,
                "sustain_pre_s": SUSTAIN_PRE_S,
                "sustain_urgent_s": SUSTAIN_URGENT_S,
                "sustain_exit_s": SUSTAIN_EXIT_S,
            },
        }

    def precheck(self):
        """What the machine looks like right now and what it means.

        This is the check that runs before a submission: it reads only and
        changes nothing.
        """
        readings = self.readings()
        decision = self.decide(readings)
        return {
            "checked_at": time.time(),
            "readings": readings,
            "recommended_mode": decision["mode"],
            "recommended_level": decision["level"],
            "concurrency": decision["concurrency"],
            "throttle_seconds": decision["throttle_seconds"],
            "paused": decision["paused"],
            "vram_headroom_mib": decision["vram_headroom_mib"],
            "reasons": decision["reasons"],
            "note": (
                "The GPU power limit cannot be set from a script on this "
                "machine; the decision only covers concurrency, pacing, CPU "
                "limits and the heat level."
            ),
        }

    def set_mode(self, mode, apply_enabled=None, allow_global_gpu=None):
        if mode not in MODES:
            return {"ok": False, "error": "unknown mode"}
        self.mode = mode
        if apply_enabled is not None:
            self.apply_enabled = bool(apply_enabled)
        if allow_global_gpu is not None:
            self.allow_global_gpu = bool(allow_global_gpu)
        return {"ok": True, "mode": self.mode, "apply_enabled": self.apply_enabled}

    # -- applying ----------------------------------------------------------

    def set_switches(self, apply_enabled=None, allow_global_gpu=None):
        """Change the two switches that guard the apply layer."""
        if apply_enabled is not None:
            self.apply_enabled = bool(apply_enabled)
        if allow_global_gpu is not None:
            self.allow_global_gpu = bool(allow_global_gpu)
        return {
            "apply_enabled": self.apply_enabled,
            "allow_global_gpu": self.allow_global_gpu,
        }

    def _plan(self, decision):
        """What the apply layer would do. Computes, changes nothing."""
        mode = decision.get("mode")
        cores = decision.get("cpu_cores")
        priority = (
            BELOW_NORMAL_PRIORITY if mode == "standard" else NORMAL_PRIORITY
        )
        return {
            "applied": False,
            "dry_run": True,
            "process": "self",
            "mode": mode,
            "priority": priority,
            "priority_name": PRIORITY_CLASSES.get(priority, "unknown"),
            "cpu_cores": cores,
            # The full mode leaves the cores alone, so it reports the mask
            # this process already has.
            "affinity_mask": affinity_mask_for(cores) if cores else read_affinity_mask(),
            "gpu_clock_lock": None,
            "apply_enabled": bool(self.apply_enabled),
            "allow_global_gpu": bool(self.allow_global_gpu),
            "note": (
                "A dry run only reports. It changes no process and no GPU "
                "state."
            ),
        }

    def apply(self, decision=None, dry_run=None):
        """Apply the decision to this process. Nothing happens unless enabled.

        The scope is this process and nothing else: its priority and its
        core count. No other program is touched, no watt limit is set, no
        power plan is changed and the fan is never addressed.
        """
        decision = decision or self.last_decision or self.decide()
        if dry_run is None:
            dry_run = self.dry_run
        if dry_run:
            return self._plan(decision)
        if not self.apply_enabled:
            return {
                "applied": False,
                "reason": "apply-disabled",
                "process": "self",
            }
        mode = decision.get("mode")
        cores = decision.get("cpu_cores")
        priority = _set_priority(mode)
        if cores:
            mask = _set_affinity(cores)
        else:
            # The full mode leaves the core count as it is.
            mask = read_affinity_mask()
        results = {
            "applied": True,
            "process": "self",
            "mode": mode,
            "priority": priority,
            "priority_name": PRIORITY_CLASSES.get(priority, "unknown"),
            # What the operating system reports back. None on a machine
            # whose reader does not work - never a guessed number.
            "priority_readback": read_priority_class(),
            "cpu_cores": cores,
            "affinity_mask": mask,
            "gpu_clock_lock": None,
        }
        if self.allow_global_gpu:
            # Only ever the clock lock of this GPU. The plugin sets no watt
            # limit, changes no power plan and never addresses the fan.
            results["gpu_clock_lock"] = _lock_gpu_clocks(decision.get("level"))
        logging.info(
            "[ComfyUI-RH-TaskQueue] power policy applied to this process: "
            "mode=%s priority=%s cores=%s mask=%s global_gpu=%s",
            mode,
            results["priority_name"],
            cores,
            mask,
            bool(self.allow_global_gpu),
        )
        return results

    def restore(self, dry_run=None):
        """Give this process back the state it had before."""
        if dry_run is None:
            dry_run = self.dry_run
        if dry_run:
            return {
                "restored": False,
                "dry_run": True,
                "process": "self",
                "priority": self.original_priority,
                "priority_name": PRIORITY_CLASSES.get(
                    self.original_priority, "unknown"
                ),
                "affinity_mask": self.original_affinity,
                "gpu_clock_lock_reset": False,
            }
        priority = _set_priority_class(self.original_priority)
        mask = _set_affinity_mask(self.original_affinity)
        results = {
            "restored": True,
            "process": "self",
            "priority": priority,
            "priority_name": PRIORITY_CLASSES.get(priority, "unknown"),
            "affinity_mask": mask,
            "gpu_clock_lock_reset": False,
        }
        if self.allow_global_gpu:
            _reset_gpu_clocks()
            results["gpu_clock_lock_reset"] = True
        logging.info(
            "[ComfyUI-RH-TaskQueue] power policy restored for this process: "
            "priority=%s mask=%s",
            results["priority_name"],
            mask,
        )
        return results
