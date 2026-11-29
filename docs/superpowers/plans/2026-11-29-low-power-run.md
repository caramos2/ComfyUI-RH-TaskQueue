# 低功耗运行模式 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让插件在游戏等重负载并行时，仍能安全地后台生产：新增低功耗/满负荷运行按钮、只锁分辨率与时长的部分冻结语义、可被 agent 调用的 HTTP 路由与命令行封装。

**Architecture:** 后端新增 `backend/power_policy.py`（只读读数 + 纯函数决策 + 受开关约束的施加层），并挂出 6 条 `/rh_queue/*` 路由；前端新增 `web/core/lock_policy.js`（部分冻结与种子策略）与 `web/ui/power_buttons.js`（两个新运行键）；命令行封装 `tools/rh-power.ps1` 复用同一套路由。

**Tech Stack:** Python 3.12 标准库（aiohttp 已在用）、`node:test`、`nvidia-smi`（只读读数）、PowerShell 5.1。

## Global Constraints

- **不设瓦数墙**：本机 `nvidia-smi -pl` 不支持（GeForce 笔记本 + WDDM），设计不得出现"设定瓦数上限"的实现。
- **不锁风扇**：`fan.speed` 返回 N/A，风扇不可脚本化；降功耗只能间接降低风量需求。
- **白天路径不动全局 GPU 状态**：不锁 GPU 时钟、不改电源计划、不碰 TGP；只调整本进程优先级/亲和性与本插件队列的并发。
- **档位参数照抄已实测值**：静默 210-400MHz/CPU40%/8核；预降 210-300/25%/6核；紧急 210-210/15%/4核；温度滞回 72℃→预降(180s)、80℃→紧急(120s)、88℃→临界、<64℃→回落(300s)。
- **插件零依赖**：不得 import 任何本机绝对路径下的模块。
- **锁参语义**：分辨率与时长以提交时为准；种子每次运行自动换新；其余参数派发时取当前画布。
- **去重键**：prompt id。
- **对外文案**：专业表述，不出现口语化称呼；公开文档不得出现本机绝对路径。
- **不启停 ComfyUI、不占 8188/8189**；GPU 动作需另行许可。

---

### Task 1: 后端策略层（读数 + 决策 + 自检）

**Files:**
- Create: `backend/power_policy.py`
- Test: `tests/test_power_policy.py`

**Interfaces:**
- Produces: `LEVELS: dict`, `THERMAL_LEVELS`, `parse_gpu_csv(text) -> dict|None`, `parse_process_csv(text) -> list[dict]`, `thermal_level(temp, state, now) -> (level, reason)`, `decide(readings, mode, level, vram_headroom_mib) -> dict`, `class GpuReader`, `class PowerPolicy`。

- [x] **Step 1: 写失败的测试**

```python
def test_parse_gpu_csv_reads_the_numbers():
    text = "43.30, 14, 6107, 24463, 49.12, 660\n"
    data = parse_gpu_csv(text)
    assert data["power_draw"] == 43.3
    assert data["memory_used_mib"] == 6107
    assert data["temperature_c"] == 49.12

def test_decide_full_when_the_gpu_is_free():
    readings = {"available": True, "temperature_c": 45.0, "memory_used_mib": 500,
                "memory_total_mib": 24463, "other_consumers": []}
    out = decide(readings, "auto", "silent")
    assert out["mode"] == "full"
    assert out["concurrency"] == 3

def test_decide_standard_when_another_program_uses_the_gpu():
    readings = {"available": True, "temperature_c": 45.0, "memory_used_mib": 6000,
                "memory_total_mib": 24463, "other_consumers": [{"pid": 1, "name": "Game.exe"}]}
    out = decide(readings, "auto", "silent")
    assert out["mode"] == "standard"
    assert out["concurrency"] == 1

def test_decide_pauses_when_the_vram_headroom_is_too_small():
    readings = {"available": True, "temperature_c": 45.0, "memory_used_mib": 23000,
                "memory_total_mib": 24463, "other_consumers": []}
    out = decide(readings, "auto", "silent")
    assert out["paused"] is True
```

- [x] **Step 2: 运行测试确认失败**

Run: `python -m pytest tests/test_power_policy.py -v`
Expected: FAIL with "cannot import name 'parse_gpu_csv'"

- [x] **Step 3: 写最小实现**

`backend/power_policy.py` 需包含：档位常量、`parse_gpu_csv`（逗号分隔，首行表头，`N/A` 记为 None）、`parse_process_csv`、`thermal_level`（带滞回与持续时长）、`decide`（纯函数，输出 mode/level/concurrency/throttle_seconds/cpu_max_percent/cpu_cores/paused/reasons）、`GpuReader`（可注入 runner 便于测试）、`PowerPolicy`（持有状态、`status()`/`precheck()`/`set_mode()`/`restore()`；施加层受 `apply_enabled` 与 `allow_global_gpu` 双开关约束，默认全关）。

- [x] **Step 4: 运行测试确认通过**

Run: `python -m pytest tests/test_power_policy.py -v` → Expected: PASS

- [x] **Step 5: 提交**

```bash
git add backend/power_policy.py tests/test_power_policy.py
git commit -m "feat: read the GPU state and decide a power policy"
```

---

### Task 2: 后端路由

**Files:**
- Modify: `backend/routes.py`
- Test: `tests/test_power_policy.py`（追加路由装配测试）

**Interfaces:**
- Consumes: Task 1 的 `PowerPolicy`。
- Produces: 6 条路由 —— `GET/POST /rh_queue/policy`、`GET /rh_queue/policy/precheck`、`POST /rh_queue/power/submit`、`GET /rh_queue/power/status`、`POST /rh_queue/power/restore`。

- [x] **Step 1-4:** 先写"路由表包含这 6 条路径"的测试，再实现，再跑，再提交。
  路由实现要求：`register_routes(routes, store, policy=None)` 接受可选 policy，缺省时自己构造；提交路由接受 API 格式 prompt，向本机 `/prompt` 转发并返回 prompt_id；状态路由读本机 `/history/{prompt_id}`。

---

### Task 3: 前端部分冻结与种子策略

**Files:**
- Create: `web/core/lock_policy.js`
- Test: `tests/js/lock_policy.test.mjs`

**Interfaces:**
- Produces: `LOCKED_FIELD_NAMES`, `SEED_FIELD_NAMES`, `collectLockedFields(prompt) -> object`, `isSeedField(name) -> bool`, `randomSeed() -> number`, `applyPartialFreeze(snapshotPrompt, currentPrompt, {locked, seedPolicy, seed}) -> object`。

- [x] **Step 1: 写失败的测试**

```javascript
test('the locked fields keep the value from the submit', () => {
  const snapshot = { '10': { inputs: { width: 1280, height: 720 } }, '20': { inputs: { seed: 1 } } };
  const current = { '10': { inputs: { width: 1920, height: 1080 } }, '20': { inputs: { seed: 2 } } };
  const locked = collectLockedFields(snapshot);
  const out = applyPartialFreeze(snapshot, current, { locked, seedPolicy: 'random' });
  assert.equal(out['10'].inputs.width, 1280);
  assert.notEqual(out['20'].inputs.seed, 1);
});

test('the seed follows the canvas when the policy says so', () => {
  const snapshot = { '20': { inputs: { seed: 1 } } };
  const current = { '20': { inputs: { seed: 2 } } };
  const out = applyPartialFreeze(snapshot, current, { locked: {}, seedPolicy: 'canvas' });
  assert.equal(out['20'].inputs.seed, 2);
});
```

- [x] **Step 2-5:** 运行确认失败 → 实现 → 运行确认通过 → 提交。

---

### Task 4: 队列派发时刷新快照 + 新运行键

**Files:**
- Modify: `web/core/queue_manager.js`、`web/rh_task_queue.js`、`web/ui/run_button.js`（导出 CSS）、`web/ui/drawer.js`、`web/locales/zh-CN.js`、`web/locales/en.js`
- Create: `web/ui/power_buttons.js`
- Test: `tests/js/queue_manager.test.mjs`（追加）、`tests/js/lock_policy.test.mjs`

**Interfaces:**
- Consumes: Task 3 的 `applyPartialFreeze` / `collectLockedFields`。
- Produces: `QueueManager` 的 `refreshSnapshot` 回调；控制器 `runFromToolbar(policy)`；`PowerButtons` 类（两个键：低功耗 standard / 满负荷 full）；新 i18n 键 `run.powerLow`、`run.powerLowTip`、`run.powerFull`、`run.powerFullTip`、`run.policy`、`run.policyFollow`、`run.policyStandard`、`run.policyFull`、`seed.policy`、`seed.policyRandom`、`seed.policyCanvas`、`seed.policyFixed`。

- [x] **Step 1-5:** 先写"派发前会用刷新后的 prompt 提交"的测试，再实现，再跑，再提交。

---

### Task 5: 命令行封装

**Files:**
- Create: `tools/rh-power.ps1`
- Test: 人工执行 `powershell -File tools/rh-power.ps1 -Action precheck`（需要 ComfyUI 在跑）

- [x] **Step 1-3:** 写脚本（纯 ASCII、无绝对路径）→ 用 `-Action status` 验证参数解析 → 提交。

---

### Task 6: 文档与变更记录

**Files:**
- Modify: `README.md`、`README.zh-CN.md`、`CHANGELOG.md`
- Create: `docs/superpowers/plans/2026-11-29-low-power-run.md`（本文件）、`docs/handoff/2026-11-29-low-power-run.md`

- [x] **Step 1-3:** 补文档与变更记录 → 自检（无绝对路径、无占位符、中英对齐）→ 提交并推送（**不打 tag**）。
