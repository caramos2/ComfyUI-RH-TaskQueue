"""The apply layer: it may touch this process and nothing else."""

import json
import os
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from backend.power_policy import (
    BELOW_NORMAL_PRIORITY,
    NORMAL_PRIORITY,
    PowerPolicy,
    affinity_mask_for,
    read_affinity_mask,
    read_priority_class,
)

PROBE = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "helpers", "apply_probe.py"
)

# The priority class and the core count of a process are a Windows thing.
# On another platform the apply layer has nothing to adjust, so the checks
# that need a real change are skipped there.
WINDOWS_ONLY = pytest.mark.skipif(
    os.name != "nt",
    reason="the apply layer adjusts a Windows process",
)


def _probe(action):
    """Run the probe in a process of its own and report what it saw."""
    completed = subprocess.run(
        [sys.executable, PROBE, action],
        capture_output=True,
        text=True,
        timeout=90,
        creationflags=0x08000000 if os.name == "nt" else 0,
    )
    assert completed.returncode == 0, completed.stderr
    report = json.loads(completed.stdout.strip().splitlines()[-1])
    return report, completed.stderr


def test_the_switches_are_off_by_default():
    policy = PowerPolicy()
    assert policy.apply_enabled is False
    assert policy.allow_global_gpu is False
    result = policy.apply()
    assert result["applied"] is False
    assert result["reason"] == "apply-disabled"
    assert result["process"] == "self"


def test_a_dry_run_reports_and_changes_nothing():
    before_priority = read_priority_class()
    before_mask = read_affinity_mask()
    policy = PowerPolicy()
    plan = policy.apply(dry_run=True)
    assert plan["dry_run"] is True
    assert plan["applied"] is False
    assert plan["process"] == "self"
    assert plan["priority_name"] == "below_normal"
    assert plan["cpu_cores"] == 8
    # nothing moved
    assert read_priority_class() == before_priority
    assert read_affinity_mask() == before_mask


@WINDOWS_ONLY
def test_the_own_process_can_be_adjusted():
    report, stderr = _probe("apply")
    before = report["before"]
    after = report["after"]
    restored = report["restored"]
    assert report["pid"] != os.getpid()
    # the process starts as a normal one
    assert before["priority_class"] == "Normal"
    # the standard level puts this process below normal and limits its cores
    assert after["priority_class"] == "BelowNormal"
    assert report["apply"]["applied"] is True
    assert report["apply"]["process"] == "self"
    assert report["apply"]["priority"] == BELOW_NORMAL_PRIORITY
    if (os.cpu_count() or 1) > 8:
        assert after["affinity_mask"] == affinity_mask_for(8)
        assert after["affinity_mask"] != before["affinity_mask"]
    # and the restore gives the exact original state back
    assert restored["priority_class"] == before["priority_class"]
    assert restored["affinity_mask"] == before["affinity_mask"]
    # the real values are written into the log
    assert "power policy applied to this process" in stderr
    assert "below_normal" in stderr
    assert "BelowNormal" in stderr


@WINDOWS_ONLY
def test_no_other_process_is_touched():
    before_priority = read_priority_class()
    before_mask = read_affinity_mask()
    report, _ = _probe("apply")
    # the probe ran in a process of its own
    assert report["pid"] != os.getpid()
    # and this process kept its own priority and its own cores
    assert read_priority_class() == before_priority
    assert read_affinity_mask() == before_mask


def test_the_dry_run_in_a_process_of_its_own_changes_nothing():
    report, _ = _probe("dry-run")
    assert report["dry_run"]["dry_run"] is True
    assert report["dry_run"]["applied"] is False
    assert report["after"]["priority_class"] == report["before"]["priority_class"]
    assert report["after"]["affinity_mask"] == report["before"]["affinity_mask"]
