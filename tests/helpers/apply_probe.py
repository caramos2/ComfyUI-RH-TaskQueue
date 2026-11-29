"""Apply the power policy to this process and report what happened.

The probe runs in a process of its own on purpose: the apply layer changes
the priority and the core count of the process that calls it, and that must
never be the test runner.

Usage:
    python apply_probe.py observe
    python apply_probe.py dry-run
    python apply_probe.py apply
"""

import json
import logging
import os
import subprocess
import sys

sys.path.insert(
    0,
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
)

from backend.power_policy import (  # noqa: E402
    PowerPolicy,
    decide,
    read_affinity_mask,
    read_priority_class,
)

# A fixed decision, so the probe never reads the machine and never touches
# the GPU.
FIXED_DECISION = decide(
    {
        "available": True,
        "temperature_c": 45.0,
        "memory_used_mib": 0,
        "memory_total_mib": 24576,
        "other_consumers": [],
    },
    "standard",
    "silent",
)


def priority_class_via_powershell(pid):
    """The priority class as the operating system reports it.

    PowerShell's Get-Process does not go through the ctypes reader, so it
    is the independent truth on a machine where that reader misbehaves.
    """
    if os.name != "nt":
        return None
    script = "(Get-Process -Id %d).PriorityClass" % int(pid)
    try:
        completed = subprocess.run(
            ["powershell", "-NoProfile", "-Command", script],
            capture_output=True,
            text=True,
            timeout=30,
            creationflags=0x08000000,
        )
    except Exception:
        return None
    if completed.returncode != 0:
        return None
    return completed.stdout.strip() or None


def observe():
    return {
        "priority": read_priority_class(),
        "priority_class": priority_class_via_powershell(os.getpid()),
        "affinity_mask": read_affinity_mask(),
    }


def main():
    logging.basicConfig(
        level=logging.INFO, stream=sys.stderr, format="%(message)s"
    )
    action = sys.argv[1] if len(sys.argv) > 1 else "observe"
    policy = PowerPolicy(apply_enabled=True, allow_global_gpu=False)
    report = {"pid": os.getpid(), "before": observe()}
    if action == "dry-run":
        report["dry_run"] = policy.apply(FIXED_DECISION, dry_run=True)
        report["after"] = observe()
    elif action == "apply":
        report["apply"] = policy.apply(FIXED_DECISION)
        report["after"] = observe()
        report["restore"] = policy.restore()
        report["restored"] = observe()
    logging.info(
        "apply probe: before=%s after=%s restored=%s",
        report["before"],
        report.get("after"),
        report.get("restored"),
    )
    print(json.dumps(report))


if __name__ == "__main__":
    main()
