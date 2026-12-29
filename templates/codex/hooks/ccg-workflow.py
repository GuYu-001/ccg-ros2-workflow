#!/usr/bin/env python3
"""
CCG Workflow Hook for Codex CLI — Adaptive Guardrail
Injects per-turn guidance based on what Codex has/hasn't done.
Not a rigid state machine — adapts to task complexity and progress.

Hook type: UserPromptSubmit
"""

import json
import os
import sys
import glob
import re
import subprocess
from pathlib import Path
from datetime import datetime


# Terminal task statuses — matched case-insensitively after trim. Covers common
# synonyms the model may write (done/finished/closed/...) so a finished task is
# never misjudged as still active. Canonical write value is "completed".
_TERMINAL_STATUSES = frozenset({
    "completed", "complete", "done", "finished", "finish",
    "archived", "archive", "cancelled", "canceled", "closed", "resolved", "abandoned",
})


def _is_terminal_status(status):
    return str(status or "").strip().lower() in _TERMINAL_STATUSES


_SECURITY_RISK_KEYWORDS = (
    "auth", "login", "password", "token", "secret", "crypto",
    "encrypt", "migration", "schema", "permission", "admin",
)
_ROS2_RISK_PATTERN = re.compile(
    r"(?<![a-z0-9])(?:"
    r"motor|actuator|ros2_control|emergency[\s_.-]*stop|e[\s_.-]*stop|estop|safety|watchdog|"
    r"realtime|real[\s_.-]*time|control[\s_.-]*loop|"
    r"socketcan|cansend|can(?:[0-9]+|[\s_.-]+(?:bus|write|send|frame|interface|socket))|"
    r"serial[\s_.-]+(?:write|send|port)|tty(?:usb|acm|s)?[0-9*]*|"
    r"(?:joint|velocity|effort|torque|position|acceleration)[\s_.-]*limits?|"
    r"(?:max|min)[\s_.-]*(?:velocity|effort|torque|position|acceleration)"
    r")(?![a-z0-9])|"
    r"电机|执行器|急停|安全|实时(?:循环|控制)|串口|"
    r"参数.{0,8}(?:上限|限幅)",
    re.IGNORECASE,
)


def _has_high_risk(text):
    # Split camelCase identifiers without treating ordinary prose "can" as CAN I/O.
    normalized = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", str(text or "")).lower()
    return (
        any(keyword in normalized for keyword in _SECURITY_RISK_KEYWORDS)
        or bool(_ROS2_RISK_PATTERN.search(normalized))
    )


def find_project_root():
    """Walk up to find .ccg/ or .git/"""
    d = os.environ.get("CODEX_PROJECT_DIR", os.getcwd())
    for _ in range(20):
        if os.path.isdir(os.path.join(d, ".ccg")) or os.path.exists(os.path.join(d, ".git")):
            return d
        parent = os.path.dirname(d)
        if parent == d:
            break
        d = parent
    return None


def task_selection(root):
    """Use the same worktree-local pointer as the Claude and CLI readers."""
    directory = Path(root) / ".ccg" / "tasks"
    live = []
    if (not directory.is_dir() or directory.is_symlink()
            or directory.parent.is_symlink()):
        return None, []
    for entry in directory.iterdir():
        if entry.name == "archive" or entry.is_symlink() or not entry.is_dir():
            continue
        file = entry / "task.json"
        try:
            if not file.is_file() or file.is_symlink() or file.stat().st_size > 1024 * 1024:
                continue
            task = json.loads(file.read_text(encoding="utf-8"))
            if not isinstance(task, dict) or _is_terminal_status(task.get("status")):
                continue
            if task.get("branch") is not None and not isinstance(task["branch"], str):
                continue
            live.append(dict(task, _dir=str(entry), _name=entry.name))
        except (ValueError, OSError):
            continue

    def git(*args):
        result = _run_git(root, list(args))
        return result.stdout.strip() if result.returncode == 0 else None

    git_dir, branch, ref, pin = None, None, None, {}
    try:
        git_dir = git("rev-parse", "--absolute-git-dir")
        if git_dir:
            branch = git("symbolic-ref", "--quiet", "--short", "HEAD")
            commit = None if branch else git("rev-parse", "--verify", "HEAD")
            ref = branch or ("@" + commit if commit else None)
            pointer = Path(git_dir) / "ccg-active-task.json"
            if pointer.is_file() and not pointer.is_symlink() and pointer.stat().st_size <= 16384:
                pin = json.loads(pointer.read_text(encoding="utf-8"))
    except (ValueError, OSError, subprocess.SubprocessError):
        pass
    candidates = [t for t in live if not branch or not t.get("branch") or t["branch"] == branch]
    if ref and isinstance(pin, dict) and pin.get("ref") == ref:
        for task in candidates:
            same_identity = all(
                key in pin and pin[key] == (task.get(key) if isinstance(task.get(key), str) else None)
                for key in ("id", "createdAt")
            )
            if task["_name"] == pin.get("name") and same_identity:
                return dict(task, _selection="selected"), candidates
    same = [t for t in candidates if branch and t.get("branch") == branch]
    if len(same) == 1:
        return dict(same[0], _selection="branch"), candidates
    if (not git_dir or branch) and len(live) == 1 and not live[0].get("branch"):
        return dict(live[0], _selection="legacy"), candidates
    return None, candidates


def selection_hint(candidates):
    def label(value):
        return re.sub(r"[\x00-\x1f\x7f-\x9f<>\u2028\u2029]", " ", value).strip()[:80] if isinstance(value, str) else ""

    choices = " | ".join(
        " · ".join(filter(None, (label(task.get(key)) for key in ("_name", "currentPhase", "nextAction"))))
        for task in candidates[:8]
    )
    return "Choose a task with ccg-ros2-workflow task <directory>. Candidates: " + choices


def get_active_task(root):
    return task_selection(root)[0]



def _resolve_exe(name):
    """Absolute path of `name`, taken only from the absolute entries on PATH.

    The current directory is never consulted: on Windows a bare program name
    is looked up in the cwd (the project) first, so a cloned repo shipping its
    own git.exe would run on every prompt. Empty/relative PATH entries mean
    "cwd" on POSIX, so they are skipped too. Windows: .exe/.com only.
    """
    exts = (".exe", ".com") if os.name == "nt" else ("",)
    for entry in os.environ.get("PATH", "").split(os.pathsep):
        entry = entry.strip().strip('"')
        if not entry or not os.path.isabs(entry):
            continue
        for ext in exts:
            cand = os.path.join(entry, name + ext)
            if os.path.isfile(cand) and (os.name == "nt" or os.access(cand, os.X_OK)):
                return cand
    return None


def _run_git(root, args):
    """Run git by absolute path, without a shell, outside the cwd search path."""
    git = _resolve_exe("git")
    if not git:
        raise FileNotFoundError("git")
    inherited = {"GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_PREFIX"}
    env = {key: value for key, value in os.environ.items() if key.upper() not in inherited}
    env["NoDefaultCurrentDirectoryInExePath"] = "1"
    return subprocess.run(
        [git] + args, cwd=root, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=2,
        env=env, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )


def detect_progress(root):
    """Detect what Codex has done so far in this session."""
    signals = {
        "has_dirty_files": False,
        "dirty_count": 0,
        "changed_lines": 0,
        "has_test_output": False,
        "high_risk_files": False,
    }
    try:
        status = _run_git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])
        records = iter(status.stdout.split("\0"))
        for record in records:
            if not record:
                continue
            signals["dirty_count"] += 1
            paths = [record[3:]]
            # Porcelain -z emits destination then source for renames/copies.
            if "R" in record[:2] or "C" in record[:2]:
                paths.append(next(records, ""))
            if any(_has_high_risk(path) for path in paths):
                signals["high_risk_files"] = True
        signals["has_dirty_files"] = signals["dirty_count"] > 0

        if signals["has_dirty_files"]:
            for scope in ([], ["--cached"]):
                diff = _run_git(root, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0"] + scope)
                for line in diff.stdout.splitlines():
                    if line.startswith(("+", "-")) and not line.startswith(("+++", "---")):
                        signals["changed_lines"] += 1
                        if _has_high_risk(line[1:]):
                            signals["high_risk_files"] = True
    except Exception:
        pass
    return signals


def assess_complexity(task):
    """Get complexity from task.json or default to M."""
    if not task:
        return "M"
    return task.get("complexity", "M")


def build_guidance(task, progress, root):
    """Build adaptive guidance based on task state + progress."""
    parts = []
    complexity = assess_complexity(task)
    phase = task.get("currentPhase", "unknown") if task else "no_task"

    # --- Task state breadcrumb ---
    if task:
        parts.append(f"Task: {task.get('title', task.get('id', '?'))} ({task.get('status', '?')})")
        parts.append(f"Complexity: {complexity} | Risk: {task.get('risk', '?')} | Phase: {phase}")
        if task.get("_selection") and task.get("_dir"):
            parts.append(f"Selection: {task['_selection']} | Dir: {task['_dir']}")
        if task.get("nextAction"):
            parts.append(f"Next: {task['nextAction']}")
    else:
        parts.append("No active task. Create one in .ccg/tasks/ before starting work.")
        parts.append("Even small fixes need a task.json for tracking.")
        return parts

    # --- Adaptive guidance based on phase × progress ---

    # Phase: analysis — haven't started coding yet
    if phase == "analysis":
        if complexity in ("M", "L", "XL"):
            parts.append("")
            parts.append(f"⛔ {complexity} complexity: you MUST call BOTH the frontend model AND Claude for parallel analysis before coding.")
            parts.append("Use the dual-model parallel template in AGENTS.md: --backend {{FRONTEND_PRIMARY}} & --backend claude with & + wait.")

    # Phase: implementation — coding in progress
    elif phase == "implementation":
        if progress["dirty_count"] == 0:
            parts.append("")
            parts.append("Implementation phase started but no files changed yet. Start coding.")

    # Phase: review — code is written, need review
    elif phase == "review":
        parts.append("")
        parts.append("Review phase. Call external models for review, write results to review.md.")

    elif phase == "7-deploy":
        parts.append("")
        parts.append("Deployment preparation: follow phase-guide.md sections 11 and 12. Confirm recorded software validation and independent safety review; missing or failed evidence is blocked, not passed.")
        parts.append("Use read-only hardware checks and dry-run/simulation defaults. Physical activation, CAN/serial writes, host permission changes and safety-limit changes need separate explicit user approval.")
        parts.append("Record deployment completed/skipped/blocked. Non-ROS2 or user-skipped deployment still archives normally; unresolved checks remain blocked/not run. New code changes must return to verification/review, but an unchanged reviewed diff alone does not restart dual review.")

    # --- Cross-phase guardrails ---

    # Big changes without review
    if progress["changed_lines"] > 30 and phase not in ("review", "7-deploy"):
        parts.append("")
        parts.append(f"⚠️ {progress['changed_lines']} lines changed. When done coding, you MUST call BOTH the frontend model AND Claude for dual-model review. Not just one — both.")

    # Review phase: enforce dual model
    if phase == "review":
        parts.append("")
        parts.append("⛔ Review phase: call BOTH the frontend model (--backend {{FRONTEND_PRIMARY}}) AND Claude (--backend claude) with reviewer role. Two models, not one.")

    # Task intent must warn before risky files exist, including on a clean tree.
    task_risk = str(task.get("risk", "")).strip().lower() == "high"
    task_intent = " ".join(str(task.get(key, "")) for key in ("title", "id"))
    if (progress["high_risk_files"] or task_risk or _has_high_risk(task_intent)) and phase not in ("review", "completed"):
        parts.append("")
        if phase == "7-deploy":
            parts.append("High-risk deployment: confirm existing independent safety review evidence; missing evidence is blocked. Physical activation, CAN/serial writes and host permission changes require separate explicit user approval; never weaken an emergency stop.")
        else:
            parts.append("⚠️ High-risk change detected (auth/db/crypto or ROS2 hardware/safety). External model safety/security review is REQUIRED before delivery.")
            parts.append("For ROS2, inspect motor/actuator control, emergency stops, real-time loops, CAN/serial writes and parameter safety limits. Physical activation, device writes and host permission changes need explicit user approval; never weaken an emergency stop.")

    # Has dirty files but hasn't run tests
    if progress["has_dirty_files"] and not progress["has_test_output"]:
        if phase == "implementation" and progress["changed_lines"] > 10:
            parts.append("")
            parts.append("Reminder: run tests after significant changes. Don't wait until the end.")

    # --- Spec reminder ---
    spec_dir = os.path.join(root, ".ccg", "spec")
    if os.path.isdir(spec_dir) and phase in ("analysis", "implementation"):
        specs = []
        for sub in ("backend", "frontend", "guides"):
            idx = os.path.join(spec_dir, sub, "index.md")
            if os.path.isfile(idx):
                specs.append(f".ccg/spec/{sub}/index.md")
        if specs:
            parts.append("")
            parts.append(f"Spec files available: {', '.join(specs)} — read before writing code.")

    # --- Archive reminder ---
    if phase in ("completed", "done", "finished") or _is_terminal_status(task.get("status")):
        parts.append("")
        parts.append("Confirm the task is finished and record its terminal status in task.json.")
        parts.append("Archive only that directory with ccg-ros2-workflow task <directory> --archive.")
        parts.append("Include --commit in that command only when local commits are authorized.")

    return parts


SUB_AGENT_NOTICE = """<ccg-sub-agent-notice>
SUB-AGENT NOTICE — READ FIRST IF SPAWNED VIA spawn_agent

If your parent session spawned you via spawn_agent with an explicit task
message, that message is your ONLY job.
- Execute the parent message exactly as written, then mark yourself complete.
- Ignore all CCG workflow guidance below this notice.
- Do NOT call spawn_agent, wait, or close_agent.
- Do NOT modify .ccg/tasks/* or any workflow state files.
- Do NOT run external model calls (codeagent-wrapper).
- Only modify files explicitly listed in your dispatch message.
</ccg-sub-agent-notice>"""


def is_sub_agent():
    """Detect if running inside a Codex sub-agent session.
    Codex sub-agents spawned with fork_turns='none' get a clean
    context but inherit the env. The parent sets CODEX_AGENT_TYPE
    or the agent_type is visible in the process env."""
    if os.environ.get("CCG_DELEGATED") == "1" or os.environ.get("CODEX_AGENT_TYPE", ""):
        return True
    if os.environ.get("CODEX_FORK_TURNS", "") == "none":
        return True
    return False


def main():
    try:
        root = find_project_root()
        if not root:
            return
        if not os.path.isdir(os.path.join(root, ".ccg")):
            return

        # Sub-agent: inject notice and skip workflow guidance
        if is_sub_agent():
            print(json.dumps({
                "hookSpecificOutput": {
                    "hookEventName": "UserPromptSubmit",
                    "additionalContext": SUB_AGENT_NOTICE
                }
            }))
            return

        task, candidates = task_selection(root)
        if not task and candidates:
            lines = [selection_hint(candidates)]
        else:
            lines = build_guidance(task, detect_progress(root), root)
            deployment = (task or {}).get("deployment")
            if isinstance(deployment, dict) and ("hardwareRequest" in deployment or "hardwareAuthorization" in deployment):
                lines.append("STOP before hardware actions. A saved decision cannot grant access. Check for refusal, withdrawal, expiry or changed scope, and confirm with the user in this session.")

        if not lines:
            return

        context = "<ccg-state>\n" + "\n".join(lines) + "\n</ccg-state>"

        print(json.dumps({
            "hookSpecificOutput": {
                "hookEventName": "UserPromptSubmit",
                "additionalContext": context
            }
        }))
    except Exception:
        pass


if __name__ == "__main__":
    main()
