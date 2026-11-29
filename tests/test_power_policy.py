"""The power policy: reading the machine and deciding what to do."""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from backend.power_policy import (
    DEFAULT_VRAM_HEADROOM_MIB,
    LEVELS,
    PowerPolicy,
    decide,
    parse_gpu_csv,
    parse_process_csv,
    thermal_level,
)


def _readings(**overrides):
    data = {
        "available": True,
        "power_draw": 43.0,
        "utilization": 14.0,
        "memory_used_mib": 6107,
        "memory_total_mib": 24463,
        "temperature_c": 49.0,
        "clock_mhz": 660,
        "other_consumers": [],
    }
    data.update(overrides)
    return data


def test_parse_gpu_csv_reads_the_numbers():
    data = parse_gpu_csv("43.30, 14, 6107, 24463, 49.12, 660\n")
    assert data["power_draw"] == 43.3
    assert data["utilization"] == 14.0
    assert data["memory_used_mib"] == 6107
    assert data["memory_total_mib"] == 24463
    assert data["temperature_c"] == 49.12
    assert data["clock_mhz"] == 660


def test_parse_gpu_csv_keeps_not_reported_fields_empty():
    data = parse_gpu_csv("43.30, N/A, 6107, 24463, 49.12, 660")
    assert data["utilization"] is None
    assert data["power_draw"] == 43.3


def test_parse_gpu_csv_rejects_garbage():
    assert parse_gpu_csv("") is None
    assert parse_gpu_csv("no numbers here") is None


def test_parse_process_csv_reads_pid_and_name():
    rows = parse_process_csv("2292, C:\\Windows\\System32\\dwm.exe\n12264, Game.exe\n")
    assert len(rows) == 2
    assert rows[1]["pid"] == 12264
    assert rows[1]["name"] == "Game.exe"


def test_decide_full_when_the_gpu_is_free():
    readings = _readings(memory_used_mib=500)
    out = decide(readings, "auto", "silent")
    assert out["mode"] == "full"
    assert out["concurrency"] == 3
    assert out["throttle_seconds"] == 0
    assert out["paused"] is False


def test_decide_standard_when_another_program_uses_the_gpu():
    readings = _readings(other_consumers=[{"pid": 1, "name": "Game.exe"}])
    out = decide(readings, "auto", "silent")
    assert out["mode"] == "standard"
    assert out["concurrency"] == 1
    assert out["throttle_seconds"] == 3
    assert out["cpu_max_percent"] == LEVELS["silent"]["cpu_max"]
    assert out["cpu_cores"] == LEVELS["silent"]["cores"]


def test_decide_pauses_when_the_vram_headroom_is_too_small():
    readings = _readings(memory_used_mib=23000)
    out = decide(readings, "auto", "silent")
    assert out["paused"] is True
    assert out["mode"] == "standard"
    assert out["vram_headroom_mib"] == 1463


def test_decide_standard_when_the_machine_is_hot():
    out = decide(_readings(), "auto", "urgent")
    assert out["mode"] == "standard"
    assert any("thermal" in reason for reason in out["reasons"])


def test_decide_keeps_the_standard_mode_when_asked():
    out = decide(_readings(), "standard", "silent")
    assert out["mode"] == "standard"
    assert out["concurrency"] == 1


def test_decide_full_uses_two_slots_when_the_memory_is_tight():
    readings = _readings(memory_used_mib=19000)
    out = decide(readings, "full", "silent")
    assert out["mode"] == "full"
    assert out["concurrency"] == 2


def test_decide_without_a_gpu_falls_back_to_standard():
    out = decide({"available": False}, "auto", "silent")
    assert out["mode"] == "standard"
    assert out["concurrency"] == 1


def test_thermal_level_needs_the_threshold_to_hold():
    state = {"level": "silent", "since": 1000.0}
    level, reason = thermal_level(75.0, state, 1000.0)
    assert level == "silent"
    level, reason = thermal_level(75.0, state, 1200.0)
    assert level == "pre"
    assert "pre" in reason


def test_thermal_level_does_not_fall_back_on_a_short_spike():
    state = {"level": "pre", "since": 1000.0}
    level, _ = thermal_level(50.0, state, 1100.0)
    assert level == "pre"
    level, _ = thermal_level(50.0, state, 1400.0)
    assert level == "silent"


def test_thermal_level_ignores_a_missing_temperature():
    level, reason = thermal_level(None, {"level": "pre", "since": 0.0}, 100.0)
    assert level == "pre"
    assert reason == "no-temperature"


class FakeReader:
    def __init__(self, gpu=None, gpu_processes=None):
        self.gpu = gpu if gpu is not None else _readings()
        self._gpu_processes = gpu_processes or []

    def read(self):
        return dict(self.gpu)

    def processes(self):
        return list(self._gpu_processes)


def test_policy_precheck_reads_without_changing_anything():
    reader = FakeReader(gpu_processes=[{"pid": os.getpid(), "name": "python.exe"}])
    policy = PowerPolicy(reader=reader)
    report = policy.precheck()
    # our own process is not a foreign consumer
    assert report["readings"]["other_consumers"] == []
    assert report["recommended_mode"] in ("auto", "standard", "full")
    assert "power limit cannot be set" in report["note"]


def test_policy_precheck_sees_a_foreign_consumer():
    reader = FakeReader(gpu_processes=[{"pid": 4242, "name": "Game.exe"}])
    policy = PowerPolicy(reader=reader)
    report = policy.precheck()
    assert report["recommended_mode"] == "standard"
    assert report["concurrency"] == 1


def test_policy_does_not_apply_anything_by_default():
    reader = FakeReader()
    policy = PowerPolicy(reader=reader)
    result = policy.apply()
    assert result["applied"] is False
    assert result["reason"] == "apply-disabled"


def test_policy_remembers_the_mode():
    policy = PowerPolicy(reader=FakeReader())
    assert policy.set_mode("standard")["ok"] is True
    assert policy.mode == "standard"
    assert policy.set_mode("nonsense")["ok"] is False


def test_policy_restore_is_safe_without_a_gpu():
    policy = PowerPolicy(reader=FakeReader())
    result = policy.restore()
    assert result["restored"] is True


def test_status_exposes_a_decision_for_every_mode():
    reader = FakeReader(gpu=_readings(memory_used_mib=500))
    policy = PowerPolicy(reader=reader)
    status = policy.status()
    assert set(status["decisions"]) == {"standard", "full"}
    assert status["decisions"]["standard"]["concurrency"] == 1
    assert status["decisions"]["standard"]["throttle_seconds"] == 3
    assert status["decisions"]["full"]["concurrency"] == 3
    assert status["decisions"]["full"]["throttle_seconds"] == 0


def test_an_explicit_full_load_is_not_downgraded_by_another_program():
    reader = FakeReader(
        gpu=_readings(memory_used_mib=500),
        gpu_processes=[{"pid": 4242, "name": "Game.exe"}],
    )
    policy = PowerPolicy(reader=reader)
    status = policy.status()
    # the global mode follows the machine and settles down
    assert status["decision"]["mode"] == "standard"
    # a task that asks for the full load gets it
    assert status["decisions"]["full"]["mode"] == "full"


def test_a_hot_machine_downgrades_the_full_load():
    reader = FakeReader(gpu=_readings(memory_used_mib=500, temperature_c=95.0))
    policy = PowerPolicy(reader=reader)
    status = policy.status()
    assert status["decisions"]["full"]["mode"] == "standard"
    assert status["decisions"]["full"]["level"] == "urgent"
