#!/usr/bin/env node
// CCG Session Guards — opt-in checks for risky Bash tool calls. OFF by default.
//
// Two ways this file runs:
//   * Library: subagent-context.js (PreToolUse, matcher Bash|Agent) loads it
//     only when CCG_GUARDS is set and calls evaluatePreToolUse(). With
//     CCG_GUARDS unset this file is never loaded and the hook output is
//     unchanged.
//   * Hook script for PostToolUseFailure (matcher Bash): records failed
//     commands for the repeat-failure guard. It never prints anything.
//
// Environment (read on every call; nothing set = nothing happens):
//   CCG_GUARDS              all, or a comma list of: long-command,
//                           wrapper-concurrency, repeat-failure, ros2
//   CCG_GUARD_MAX_COLCON    max explicit colcon parallel workers (default 4)
//                           (empty / off / none / 0 / false = disabled)
//   CCG_GUARD_MODE          warn (default): add a note to Claude's context
//                           block: deny the tool call with the same reason
//   With the ros2 guard enabled, an explicit deployment.hardwareRequest
//   always requires an additional host confirmation or a hard stop.
//   CCG_GUARD_MAX_COMMAND   long-command limit in characters (default 8000)
//   CCG_GUARD_FORCE_LONG    1 = check long commands on every OS. By default
//                           only win32, where Git Bash passes the command
//                           through a ~8191-char command line and truncates
//                           it silently.
//   CCG_GUARD_MAX_WRAPPERS  live codeagent-wrapper processes (machine-wide)
//                           at which a new wrapper call is flagged (default 4)
//   CCG_GUARD_MAX_REPEAT    identical failures of one command after which the
//                           next identical attempt is flagged (default 3)
//   CCG_GUARD_STATE_DIR     absolute state directory
//                           (default <claude dir>/.ccg/state/guards)
//
// Every guard fails open: an internal error means "no finding", never a block.

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const GUARD_NAMES = ['long-command', 'wrapper-concurrency', 'repeat-failure', 'ros2'];
const OFF_VALUES = new Set(['', '0', 'off', 'none', 'false', 'no']);
const ALL_VALUES = new Set(['all', '1', 'on', 'true', 'yes']);
const MAX_ENTRIES = 50;
const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

function positiveInt(value, fallback) {
  const text = String(value == null ? '' : value).trim();
  if (!/^\d{1,9}$/.test(text)) return fallback;
  const n = Number(text);
  return n > 0 ? n : fallback;
}

function stateDirFrom(env) {
  const custom = String(env.CCG_GUARD_STATE_DIR || '').trim();
  if (custom && path.isAbsolute(custom)) return custom;
  // Installed at <claude dir>/hooks/ccg → <claude dir>/.ccg/state/guards
  return path.join(__dirname, '..', '..', '.ccg', 'state', 'guards');
}

// null when guards are off, so callers can stop before doing any work.
function parseGuardConfig(env) {
  const raw = String(env.CCG_GUARDS || '').trim().toLowerCase();
  if (OFF_VALUES.has(raw)) return null;
  const names = ALL_VALUES.has(raw)
    ? GUARD_NAMES
    : raw.split(',').map(s => s.trim()).filter(s => GUARD_NAMES.includes(s));
  if (names.length === 0) return null;
  return {
    enabled: new Set(names),
    block: String(env.CCG_GUARD_MODE || '').trim().toLowerCase() === 'block',
    maxCommand: positiveInt(env.CCG_GUARD_MAX_COMMAND, 8000),
    forceLong: String(env.CCG_GUARD_FORCE_LONG || '').trim() === '1',
    maxWrappers: positiveInt(env.CCG_GUARD_MAX_WRAPPERS, 4),
    maxColcon: positiveInt(env.CCG_GUARD_MAX_COLCON, 4),
    maxRepeat: positiveInt(env.CCG_GUARD_MAX_REPEAT, 3),
    stateDir: stateDirFrom(env),
    platform: process.platform,
  };
}

function bashCommand(input) {
  if (!input || typeof input !== 'object') return '';
  if (input.tool_name && input.tool_name !== 'Bash') return '';
  const toolInput = input.tool_input || input.input || {};
  return typeof toolInput.command === 'string' ? toolInput.command : '';
}

// --- long-command -----------------------------------------------------------

function checkLongCommand(command, cfg) {
  if (cfg.platform !== 'win32' && !cfg.forceLong) return null;
  if (command.length <= cfg.maxCommand) return null;
  return `[long-command] This Bash command is ${command.length} characters (limit ${cfg.maxCommand}). `
    + 'On Windows, Git Bash receives it through a command line that is cut near 8191 characters without '
    + 'any error, so a long codeagent-wrapper heredoc prompt arrives truncated. Save the prompt to a file '
    + 'with the Write tool and pass it on stdin instead, e.g. '
    + '`codeagent-wrapper --backend <name> - "<workdir>" < prompt.md`.';
}

// --- wrapper-concurrency ----------------------------------------------------

// Linux `ps -o comm` truncates to 15 chars ("codeagent-wrapp"); macOS prints the path.
function isWrapperImage(name) {
  const base = path.posix.basename(String(name).trim().replace(/\\/g, '/')).toLowerCase();
  return base.startsWith('codeagent-wrapp');
}

// Process image names, or null if they cannot be listed. Hardened like
// task-utils.runGit: absolute path from PATH only, no shell, short timeout.
function listProcessNames(platform, withArgs = false) {
  const { execFileSync } = require('child_process');
  const { resolveExecutable, childProcessEnv } = require('./task-utils.js');
  const win = platform === 'win32';
  const exe = resolveExecutable(win ? 'tasklist' : 'ps');
  if (!exe) return null;
  const args = win
    ? ['/FI', 'IMAGENAME eq codeagent-wrapper.exe', '/FO', 'CSV', '/NH']
    : ['-A', '-o', withArgs ? 'args=' : 'comm='];
  const out = execFileSync(exe, args, {
    env: childProcessEnv(), timeout: 2000, windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4 * 1024 * 1024,
  }).toString();
  // tasklist CSV rows look like "codeagent-wrapper.exe","1234",...
  return out.split(/\r?\n/).map(line => (win ? line.split('","')[0].replace(/^"/, '') : line));
}

function countWrappers(platform) {
  try {
    const names = listProcessNames(platform);
    return names ? names.filter(isWrapperImage).length : null;
  } catch { return null; }
}

function checkWrapperConcurrency(command, cfg) {
  if (!command.includes('codeagent-wrapper')) return null;
  const live = countWrappers(cfg.platform);
  if (live == null || live < cfg.maxWrappers) return null;
  return `[wrapper-concurrency] ${live} codeagent-wrapper processes are already running (limit ${cfg.maxWrappers}). `
    + 'Wait for the running background wrapper tasks to finish and read their results before starting another one.';
}

// Advisory checks for direct ROS2 shell commands. These do not grant hardware
// authorization, parse arbitrary shell programs or replace the deployment gate.
function deviceAction(line) {
  return /^(?:cansend\s|ros2\s+lifecycle\s+set\s+\S+\s+activate\b|ros2\s+control\s+switch_controllers\b.*\s--activate\b)/.test(line)
    || /(?:>+\s*|\btee\s+)\/dev\/tty(?:USB|ACM|S)\d+\b/.test(line);
}

function checkRos2(command, cfg) {
  const segments = command.split(/&&|\|\||;|\n/).map(s => s.trim().replace(/^sudo\s+/, ''));
  for (const line of segments) {
    if (/^colcon\s+build\b/.test(line)) {
      const workers = line.match(/\s--parallel-workers(?:=|\s+)(\d+)(?:\s|$)/);
      if (workers && Number(workers[1]) > cfg.maxColcon && !/--executor(?:=|\s+)sequential\b/.test(line)) {
        return `[ros2] colcon build requests ${workers[1]} workers (limit ${cfg.maxColcon}). Use --packages-up-to and reduce --parallel-workers on constrained hosts.`;
      }
    }
    if (deviceAction(line)) {
      return '[ros2] Possible device write or activation. Confirm the target, independent safety review and separate explicit hardware authorization. Prefer a simulation or read-only diagnostics.';
    }
    const launch = line.match(/^ros2\s+launch\s+([\w-]+)\s+([\w.-]+)(?:\s|$)/);
    if (launch && cfg.platform !== 'win32') {
      // Compare package and launch file only. Never store or print process arguments.
      const rows = listProcessNames(cfg.platform, true) || [];
      if (rows.some(row => {
        const live = row.match(/^(?:\S*\/)?(?:python[\d.]*\s+)?(?:\S*\/)?ros2\s+launch\s+(\S+)\s+(\S+)/);
        return live && live[1] === launch[1] && live[2] === launch[2];
      })) return '[ros2] The same package and launch file are already running. Check the namespace, ROS_DOMAIN_ID and target before starting another instance.';
    }
  }
  return null;
}

// --- repeat-failure state ---------------------------------------------------

function digest(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 32);
}

// Numbers (durations, timestamps, PIDs) are masked so the same failure matches.
function errorDigest(error) {
  return digest(String(error == null ? '' : error).replace(/\d+/g, '#'));
}

function sessionFile(cfg, sessionId) {
  const sid = String(sessionId == null ? '' : sessionId);
  return SESSION_ID.test(sid) ? path.join(cfg.stateDir, `${sid}.json`) : null;
}

function loadState(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch { return {}; }
}

function saveState(file, state) {
  const keys = Object.keys(state).sort((a, b) => (state[a].ts || 0) - (state[b].ts || 0));
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) delete state[key];
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Remove other sessions' files untouched for a week. Bounded, best effort.
function pruneStale(dir, now) {
  try {
    for (const name of fs.readdirSync(dir).slice(0, 500)) {
      if (!name.endsWith('.json')) continue;
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isFile() && now - st.mtimeMs > STATE_TTL_MS) fs.unlinkSync(full);
    }
  } catch { /* best effort */ }
}

function recordFailure(input, cfg) {
  if (!cfg.enabled.has('repeat-failure') || input.is_interrupt === true) return;
  const command = bashCommand(input);
  const file = command ? sessionFile(cfg, input.session_id) : null;
  if (!file) return;
  const fresh = !fs.existsSync(file);
  const state = loadState(file);
  const key = digest(command);
  const err = errorDigest(input.error);
  const prev = state[key];
  const count = prev && prev.err === err && Number.isInteger(prev.count) ? prev.count + 1 : 1;
  state[key] = { err, count, ts: Date.now() };
  saveState(file, state);
  if (fresh) pruneStale(cfg.stateDir, Date.now());
}

function checkRepeatFailure(command, input, cfg) {
  const file = sessionFile(cfg, input.session_id);
  if (!file) return null;
  const entry = loadState(file)[digest(command)];
  if (!entry || !(entry.count >= cfg.maxRepeat)) return null;
  return `[repeat-failure] This exact command already failed ${entry.count} times in this session with the same error. `
    + 'Running it again unchanged will most likely fail the same way: read the error and change the command '
    + 'or the code first, or ask the user.';
}

// After a deny, let the next identical attempt through (the code may have been
// fixed in between); it takes another run of identical failures to block again.
function forgetFailure(command, input, cfg) {
  try {
    const file = sessionFile(cfg, input.session_id);
    const state = file ? loadState(file) : null;
    if (!state || !state[digest(command)]) return;
    delete state[digest(command)];
    saveState(file, state);
  } catch { /* fail open */ }
}

// --- entry points -----------------------------------------------------------

function safeCheck(fn) {
  try { return fn() || null; } catch { return null; }
}

function collectFindings(command, input, cfg) {
  const on = name => cfg.enabled.has(name);
  return [
    on('long-command') && { guard: 'long-command', text: safeCheck(() => checkLongCommand(command, cfg)) },
    on('wrapper-concurrency') && { guard: 'wrapper-concurrency', text: safeCheck(() => checkWrapperConcurrency(command, cfg)) },
    on('ros2') && { guard: 'ros2', text: safeCheck(() => checkRos2(command, cfg)) },
    on('repeat-failure') && { guard: 'repeat-failure', text: safeCheck(() => checkRepeatFailure(command, input, cfg)) },
  ].filter(f => f && f.text);
}

// PreToolUse verdict: null (nothing to say) or { decision: 'warn'|'deny'|'ask', reason }.
function evaluatePreToolUse(input, env) {
  try {
    const cfg = parseGuardConfig(env || process.env);
    const command = cfg ? bashCommand(input) : '';
    if (!command) return null;
    if (cfg.enabled.has('ros2') && command.split(/&&|\|\||;|\n/).some(s => deviceAction(s.trim().replace(/^sudo\s+/, '')))) {
      const utils = require('./task-utils.js');
      const project = utils.findProjectRoot((env || process.env).CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
      if (project) {
        const current = utils.taskSelection(project);
        let status = utils.hardwareDecision(current.task, command);
        if (!current.task && current.candidates.some(t => utils.hardwareDecision(t))) status = 'blocked';
        if (status) {
          const denied = cfg.block || status === 'blocked';
          return {
            decision: denied ? 'deny' : 'ask',
            reason: denied
              ? '[ros2] Hardware action blocked. Check the recorded decision, input revision, scope and expiry.'
              : '[ros2] Confirm separate hardware authorization in this session. Verify the actual target, current input revision and independent safety review.',
          };
        }
      }
    }
    const findings = collectFindings(command, input, cfg);
    if (findings.length === 0) return null;
    if (cfg.block && findings.some(f => f.guard === 'repeat-failure')) forgetFailure(command, input, cfg);
    const reason = `CCG session guard:\n${findings.map(f => f.text).join('\n')}`;
    return { decision: cfg.block ? 'deny' : 'warn', reason };
  } catch { return null; }
}

async function main() {
  const cfg = parseGuardConfig(process.env);
  // Drain disabled events without retaining or parsing their contents.
  const data = await require('./task-utils.js').readHookInput(Boolean(cfg));
  if (!cfg || !data) return;
  let input = null;
  try { input = JSON.parse(data); } catch { return; }
  if (!input || typeof input !== 'object' || input.hook_event_name !== 'PostToolUseFailure') return;
  recordFailure(input, cfg);
}

module.exports = {
  parseGuardConfig,
  evaluatePreToolUse,
  recordFailure,
  isWrapperImage,
};

if (require.main === module) {
  main().catch(() => { /* fail open */ });
}
