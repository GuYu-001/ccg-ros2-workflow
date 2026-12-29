#!/usr/bin/env node
// CCG Hook Shared Utilities
// Pure Node.js, zero external dependencies

const fs = require('fs');
const path = require('path');

// Hook hosts write JSON over a pipe. Wait for EOF without synchronously
// reading a nonblocking descriptor, and decode split UTF-8 characters once.
async function readHookInput(collect = true) {
  if (process.stdin.isTTY) return '';
  let input = '';
  const stream = collect ? process.stdin.setEncoding('utf8') : process.stdin;
  for await (const chunk of stream) {
    if (collect) input += chunk;
  }
  return input;
}

function findProjectRoot(startDir) {
  let dir = startDir || process.cwd();
  for (let i = 0; i < 20; i++) {
    if (fs.existsSync(path.join(dir, '.ccg', 'tasks'))) return dir;
    if (fs.existsSync(path.join(dir, '.ccg'))) return dir;
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// Terminal task statuses — a task in any of these is no longer active, so the
// hooks stop injecting its breadcrumb. Matched case-insensitively after trim,
// covering common synonyms the model may write (done/finished/closed/...) so a
// committed-and-finished task is never misjudged as still in progress. The
// canonical write-side value is "completed" (see go.md), but the read side must
// be forgiving because status is free-text written by the model.
const TERMINAL_STATUSES = new Set([
  'completed', 'complete', 'done', 'finished', 'finish',
  'archived', 'archive', 'cancelled', 'canceled', 'closed', 'resolved', 'abandoned'
]);

function isTerminalStatus(status) {
  return TERMINAL_STATUSES.has(String(status == null ? '' : status).trim().toLowerCase());
}

// Mutable fields (phase/status) must not invalidate a selection. A replacement
// task with the same directory name but a new creation time must not inherit it.
function taskIdentity(t) {
  return { id: typeof t.id === 'string' ? t.id : null, createdAt: typeof t.createdAt === 'string' ? t.createdAt : null };
}

function matchesTaskPin(task, pin) {
  if (!pin || pin.name !== task._name) return false;
  const { id, createdAt } = taskIdentity(task);
  return pin.id === id && pin.createdAt === createdAt;
}

function readPin(pointer) {
  try {
    const stat = pointer && fs.lstatSync(pointer);
    return stat && stat.isFile() && stat.size <= 16384 ? readJsonSafe(pointer) : null;
  } catch { return null; }
}

function taskSelection(projectRoot) {
  const root = path.join(projectRoot, '.ccg', 'tasks');
  const live = [];
  try {
    if (fs.lstatSync(path.dirname(root)).isDirectory() && fs.lstatSync(root).isDirectory()) {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === 'archive') continue;
        const dir = path.join(root, entry.name);
        const file = path.join(dir, 'task.json');
        try {
          const stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.size > 1024 * 1024) continue;
          const task = readJsonSafe(file);
          if (!task || typeof task !== 'object' || Array.isArray(task) || isTerminalStatus(task.status)) continue;
          if (task.branch != null && typeof task.branch !== 'string') continue;
          live.push({ ...task, dir, _name: entry.name, _stale: false });
        } catch { /* Incomplete, malformed or moved task. */ }
      }
    }
  } catch { /* No readable task directory. */ }

  let gitDir = null;
  let branch = null;
  let ref = null;
  try {
    // Linked Git worktrees have their own Git directory and HEAD.
    gitDir = runGit(projectRoot, ['rev-parse', '--absolute-git-dir'], 1500).trim();
    try { branch = runGit(projectRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 1500).trim(); }
    catch { /* Detached HEAD must be selected explicitly. */ }
    ref = branch || '@' + runGit(projectRoot, ['rev-parse', '--verify', 'HEAD'], 1500).trim();
  } catch { /* Can still display a legacy task in a non-Git workspace. */ }

  const candidates = live.filter(t => !branch || !t.branch || t.branch === branch);
  const pointer = gitDir && path.join(gitDir, 'ccg-active-task.json');
  const pin = readPin(pointer);
  let task = ref && pin?.ref === ref && candidates.find(t => matchesTaskPin(t, pin));
  let reason = 'selected';
  if (!task) {
    const same = branch ? candidates.filter(t => t.branch === branch) : [];
    if (same.length === 1) { task = same[0]; reason = 'branch'; }
    else if ((!gitDir || branch) && live.length === 1 && !live[0].branch) {
      task = live[0];
      reason = 'legacy';
    } else {
      task = null;
      reason = candidates.length ? 'choose' : 'none';
    }
  }
  return { task, candidates, reason, branch, pointer, ref };
}

function getActiveTask(projectRoot) {
  return taskSelection(projectRoot).task;
}

function pinTask(root, name) {
  const { pointer, ref, candidates } = taskSelection(root);
  if (!pointer || !ref) throw new Error('Select a task from a Git worktree.');
  if (name == null) {
    fs.rmSync(pointer, { force: true });
    return;
  }
  const selected = candidates.find(t => t._name === name);
  if (!selected) throw new Error('No matching active task in this worktree and branch.');
  const temp = pointer + '.' + process.pid;
  const data = JSON.stringify({ ref, name, ...taskIdentity(selected) }) + '\n';
  if (Buffer.byteLength(data) > 16384) throw new Error('Task identity too long.');
  fs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(temp, pointer); } finally { fs.rmSync(temp, { force: true }); }
}

function selectionHint(selection) {
  const label = value => typeof value === 'string'
    ? value.replace(/[\x00-\x1f\x7f-\x9f<>\u2028\u2029]/g, ' ').trim().slice(0, 80) : '';
  const choices = selection.candidates.slice(0, 8).map(t =>
    [label(t._name), label(t.currentPhase), label(t.nextAction)].filter(Boolean).join(' · ')).join(' | ');
  return 'Choose a task with ccg-ros2-workflow task <directory>. Candidates: ' + choices;
}

// Project metadata may veto an action. It is never authority to perform it.
function hardwareDecision(task, command) {
  const deployment = task?.deployment;
  if (!deployment || (!Object.hasOwn(deployment, 'hardwareRequest') && !Object.hasOwn(deployment, 'hardwareAuthorization'))) return null;
  const request = deployment.hardwareRequest;
  const answer = deployment.hardwareAuthorization;
  if (!answer || answer.decision !== 'approved') return 'blocked';
  if (!request || typeof answer.by !== 'string' || !answer.by.trim()) return 'blocked';
  for (const key of ['target', 'action', 'inputRevision', 'commandSha256']) {
    if (typeof request[key] !== 'string' || !request[key].trim() || request[key] !== answer[key]) return 'blocked';
  }
  if (![request.commandSha256, request.inputRevision].every(v => /^[a-f0-9]{64}$/.test(v))) return 'blocked';
  if (typeof answer.expiresAt !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/.test(answer.expiresAt) ||
      !(Date.parse(answer.expiresAt) > Date.now())) return 'blocked';
  if (command != null && require('node:crypto').createHash('sha256').update(command).digest('hex') !== request.commandSha256) return 'blocked';
  return 'confirm-in-host';
}

function readFileSafe(filePath) {
  try { return fs.readFileSync(filePath, 'utf-8'); } catch { return null; }
}

function readJsonSafe(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf-8')); } catch { return null; }
}

function readContextJsonl(taskDir) {
  const jsonlPath = path.join(taskDir, 'context.jsonl');
  if (!fs.existsSync(jsonlPath)) return [];
  try {
    return fs.readFileSync(jsonlPath, 'utf-8')
      .split('\n')
      .filter(line => line.trim())
      .map(line => { try { return JSON.parse(line); } catch { return null; } })
      .filter(entry => entry && entry.file);
  } catch { return []; }
}

// Shared by the static scanner and legacy skill router. Avoid "can" and "launch".
const ros2Domains = [
  ['perception', ['点云', '雷达', '相机', '传感器融合', 'lidar', 'point cloud', 'pcl', 'sensor_msgs', 'laserscan', '/scan']],
  ['navigation', ['路径规划', '导航', 'nav2', 'slam', 'costmap', 'amcl']],
  ['control', ['电机', '轨迹跟踪', 'pid', 'mpc', 'lqr', 'rclcpp', 'ros2_control', 'controller_manager']],
  ['manipulation', ['机械臂', '抓取', '关节轨迹', 'moveit', 'moveit2', 'urdf', 'srdf']],
  ['hardware', ['串口', 'can 总线', 'can总线', 'can bus', 'socketcan', 'can0', 'i2c', 'spi', 'udev', 'serial port']],
  ['upper-app', ['参数配置', '可视化', 'rclpy', 'ros2 launch', 'launch.py', 'rviz', 'rviz2', 'gazebo']],
].map(([domain, keywords]) => ({
  name: 'ros2-' + domain, skill: 'domains/ros2-' + domain + '/SKILL.md', keywords,
  context: domain === 'hardware' ? /\/dev\/tty|\bcan\d+\b/ : undefined,
}));

function matchRoute(route, text) {
  return route.keywords.some(kw => {
    if (!/^[\x00-\x7f]+$/.test(kw)) return text.includes(kw);
    const phrase = kw.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&').replaceAll(' ', '[\\s_-]+');
    return new RegExp('(^|[^a-z0-9])' + phrase + '(e?s)?([^a-z0-9]|$)').test(text);
  }) || Boolean(route.context?.test(text));
}

// Bounded static hints. Never load a launch file, expand XML entities,
// traverse symlinks, execute project scripts or source setup.*.
function inspectWorkspace(projectRoot, { maxDepth = 8, maxEntries = 10000, includeLocations = true } = {}) {
  const root = path.resolve(projectRoot);
  if (!fs.lstatSync(root).isDirectory()) throw new Error('Expected a workspace directory.');
  const skip = new Set(['build', 'install', 'log', 'node_modules', 'dist', '__pycache__', 'vendor']);
  const packages = [];
  const skipped = [];
  let entries = 0;
  let truncated = false;
  let sourceBytes = 4 * 1024 * 1024;
  let manifestBytes = 2 * 1024 * 1024;
  const relative = (dir, file) => path.relative(dir, file).split(path.sep).join('/') || '.';
  const omit = (file, why) => {
    if (skipped.length < 40) skipped.push({ path: relative(root, file), reason: why });
    truncated = true;
  };
  const read = (file, manifest) => {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > Math.min(256 * 1024, manifest ? manifestBytes : sourceBytes)) {
        omit(file, 'size/type limit');
        return '';
      }
      if (manifest) manifestBytes -= stat.size;
      else sourceBytes -= stat.size;
      return fs.readFileSync(file, 'utf8');
    } catch { omit(file, 'unreadable'); return ''; }
  };
  function manifestIn(dir, files) {
    const file = path.join(dir, 'package.xml');
    const xml = read(file, true).replace(/<!--[\s\S]*?-->/g, '');
    const name = xml.match(/<name>\s*([a-zA-Z0-9_][a-zA-Z0-9_-]*)\s*<\/name>/)?.[1];
    if (!name || !/<package(?:\s|>)/.test(xml) || !xml.includes('</package>') || /<!DOCTYPE|<!ENTITY/i.test(xml)) {
      omit(file, 'unrecognized manifest');
      return null;
    }
    const declared = xml.match(/<build_type>\s*([\w-]+)\s*<\/build_type>/)?.[1];
    const dependencies = [...new Set(Array.from(xml.matchAll(/<((?:\w+_)?depend)(?:\s[^<>]*)?>\s*([\w-]+)\s*<\/\1>/g), m => m[2]))].sort();
    if (declared === 'catkin' || dependencies.includes('catkin')) return null;
    const buildType = declared || dependencies.find(d => d === 'ament_cmake' || d === 'ament_python')
      || (files.includes('setup.py') ? 'Python (candidate)' : files.includes('CMakeLists.txt') ? 'CMake (candidate)' : 'unknown');
    return { name, path: relative(root, dir), buildType, dependencies, interfaces: [], consumers: [], locations: [] };
  }
  function visit(dir, depth, owner) {
    if (entries >= maxEntries || depth > maxDepth) { truncated = true; return; }
    if (['COLCON_IGNORE', 'AMENT_IGNORE', 'CATKIN_IGNORE'].some(marker => fs.existsSync(path.join(dir, marker)))) return;
    const files = [];
    const dirs = [];
    let handle;
    try {
      handle = fs.opendirSync(dir);
      for (let entry; (entry = handle.readSync());) {
        if (++entries > maxEntries) { truncated = true; break; }
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        if (entry.isDirectory() && !skip.has(entry.name)) dirs.push(entry.name);
        if (entry.isFile()) files.push(entry.name);
      }
    } catch { omit(dir, 'unreadable'); return; }
    finally { handle?.closeSync(); }
    if (files.includes('package.xml')) {
      owner = manifestIn(dir, files);
      if (owner) packages.push(owner);
    }
    if (owner) for (const name of files.sort()) {
      const full = path.join(dir, name);
      const file = relative(path.join(root, owner.path), full);
      if (/\.(?:msg|srv|action|idl)$/.test(name)) owner.interfaces.push(file);
      if (!includeLocations || !/\.(?:py|cpp|cc|cxx|hpp|h|xml|launch|ya?ml)$/.test(name) || name === 'package.xml') continue;
      const lines = read(full, false).split('\n');
      for (let i = 0; i < lines.length; i++) {
        const hit = lines[i].match(/\b(?:create_(publisher|subscription)|remap(?:ping)?s?)\b/);
        if (!hit) continue;
        if (owner.locations.length >= 80) { omit(full, 'location limit'); break; }
        owner.locations.push({ file, line: i + 1, kind: hit[1] || 'remap' });
      }
    }
    for (const child of dirs.sort()) {
      if (entries >= maxEntries) { truncated = true; break; }
      visit(path.join(dir, child), depth + 1, owner);
    }
  }
  visit(root, 0, null);
  const consumers = new Map();
  const names = new Set();
  for (const pkg of packages) {
    if (names.has(pkg.name)) omit(path.join(root, pkg.path), 'duplicate package name');
    names.add(pkg.name);
    for (const dep of pkg.dependencies) {
      if (!consumers.has(dep)) consumers.set(dep, new Set());
      consumers.get(dep).add(pkg.name);
    }
    pkg.locations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    const hints = [pkg.name, pkg.path, ...pkg.dependencies, ...pkg.interfaces, ...pkg.locations.map(l => l.file)].join(' ').toLowerCase();
    pkg.domains = ros2Domains.filter(route => matchRoute(route, hints)).map(route => route.name);
  }
  for (const pkg of packages) pkg.consumers = [...(consumers.get(pkg.name) || [])].sort();
  return { root, packages, truncated, skipped, unknown: ['ROS environment', 'dynamic plugins / external consumers', 'runtime QoS / remaps', 'live connections'] };
}

function detectTechStack(projectRoot, inventory) {
  const indicators = [
    { file: 'package.json', stack: 'Node.js' },
    { file: 'go.mod', stack: 'Go' },
    { file: 'pyproject.toml', stack: 'Python' },
    { file: 'Cargo.toml', stack: 'Rust' },
    { file: 'pom.xml', stack: 'Java' },
    { file: 'build.gradle', stack: 'Java/Kotlin' },
  ];
  const found = [];
  for (const { file, stack } of indicators) {
    if (fs.existsSync(path.join(projectRoot, file))) found.push(stack);
  }
  if ((inventory || inspectWorkspace(projectRoot, { includeLocations: false })).packages.length) found.push('ROS2');
  return found.length > 0 ? found.join(' + ') : 'Unknown';
}

// Absolute path of `name`, taken only from the absolute entries on PATH.
// The current directory is never consulted: on Windows a bare program name is
// looked up in the cwd first, so a cloned repo shipping its own git.exe would
// run on every SessionStart. Empty/relative PATH entries mean "cwd" on POSIX,
// so they are skipped too. Windows: .exe/.com only (.cmd/.bat need a shell).
function resolveExecutable(name, env) {
  const isWin = process.platform === 'win32';
  const exts = isWin ? ['.exe', '.com'] : [''];
  const dirs = String((env || process.env).PATH || '').split(path.delimiter);
  for (const raw of dirs) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (!isWin) fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch { /* try next */ }
    }
  }
  return null;
}

// Child environment that also tells cmd.exe / Windows not to search the cwd.
function childProcessEnv() {
  return { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' };
}

// Run git without a shell, by absolute path. Throws on a missing git or a
// non-zero exit, as execSync did; callers keep their own error swallowing.
function runGit(cwd, args, timeout) {
  const { execFileSync } = require('child_process');
  const git = resolveExecutable('git');
  if (!git) throw new Error('git not found on PATH');
  const env = childProcessEnv();
  // Hooks can be invoked from a parent repository's Git process.
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|PREFIX)$/i.test(key)) delete env[key];
  }
  return execFileSync(git, args, {
    cwd, env, timeout: timeout || 5000, windowsHide: true, stdio: 'pipe',
  }).toString();
}

function getGitInfo(projectRoot) {
  try {
    const branch = runGit(projectRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    const status = runGit(projectRoot, ['status', '--porcelain']).trim();
    const dirtyCount = status ? status.split('\n').length : 0;
    return { branch, dirtyCount };
  } catch { return { branch: 'unknown', dirtyCount: 0 }; }
}

// outputHook(event, additionalContext)           → inject context into the CALLING session
// outputHook(event, null, { updatedInput, ... })  → rewrite the tool input before it runs
//   `extra` is merged into hookSpecificOutput, so it can carry updatedInput /
//   permissionDecision / permissionDecisionReason. Pass additionalContext = null
//   to omit it. Back-compatible: existing 2-arg calls behave exactly as before.
function outputHook(eventName, additionalContext, extra) {
  const hookSpecificOutput = { hookEventName: eventName };
  if (additionalContext != null && additionalContext !== '') {
    hookSpecificOutput.additionalContext = additionalContext;
  }
  if (extra && typeof extra === 'object') {
    Object.assign(hookSpecificOutput, extra);
  }
  console.log(JSON.stringify({ hookSpecificOutput }));
}

function taskFolder(projectRoot, name) {
  if (!name || /[\\/\0]/.test(name) || ['.', '..', 'archive'].includes(name)) throw new Error('Expected one task directory name.');
  const parent = path.resolve(projectRoot, '.ccg', 'tasks');
  const dir = path.join(parent, name);
  for (const entry of [path.dirname(parent), parent, dir]) {
    if (!fs.lstatSync(entry).isDirectory()) throw new Error('Expected a local task directory.');
  }
  const file = path.join(dir, 'task.json');
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.size > 1024 * 1024) throw new Error('Invalid task metadata file.');
  const task = readJsonSafe(file);
  if (!task || typeof task !== 'object' || Array.isArray(task)) throw new Error('Cannot read task metadata.');
  return { dir, parent, task: { ...task, _name: name } };
}

function archiveTask(taskDir, projectRoot) {
  try {
    const name = path.basename(taskDir);
    const { dir, parent, task } = taskFolder(projectRoot, name);
    if (dir !== path.resolve(taskDir)) return null;
    const now = new Date();
    const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    let archiveDir = parent;
    for (const part of ['archive', month]) {
      archiveDir = path.join(archiveDir, part);
      if (!fs.lstatSync(archiveDir, { throwIfNoEntry: false })) fs.mkdirSync(archiveDir);
      if (!fs.lstatSync(archiveDir).isDirectory()) return null;
    }
    const dest = path.join(archiveDir, name);
    if (fs.lstatSync(dest, { throwIfNoEntry: false })) return null;
    fs.renameSync(dir, dest);
    try {
      const gitDir = runGit(projectRoot, ['rev-parse', '--absolute-git-dir'], 1500).trim();
      const pointer = path.join(gitDir, 'ccg-active-task.json');
      if (matchesTaskPin(task, readPin(pointer))) fs.rmSync(pointer, { force: true });
    } catch { /* Archived tasks are also excluded by all readers. */ }
    return dest;
  } catch { return null; }
}

function autoCommitTask(projectRoot, message, archiveDir) {
  try {
    // Never stage a sibling task or include unrelated staged changes.
    const git = (...args) => runGit(projectRoot, ['--literal-pathspecs', ...args], 30000);
    const paths = [];
    if (archiveDir) {
      const rel = path.relative(projectRoot, archiveDir).split(path.sep).join('/');
      if (!/^\.ccg\/tasks\/archive\/\d{4}-\d\d\/[^/]+$/.test(rel)) return false;
      paths.push(rel);
      const old = '.ccg/tasks/' + path.basename(archiveDir);
      if (git('ls-files', '-z', '--', old)) paths.push(old);
    } else {
      const selected = getActiveTask(projectRoot);
      if (!selected) return false;
      paths.push('.ccg/tasks/' + selected._name);
    }
    git('add', '-A', '--', ...paths);
    if (!git('diff', '--cached', '--name-only', '--', ...paths).trim()) return false;
    git('commit', '--only', '-m', String(message || 'chore: archive ccg task'), '--', ...paths);
    return true;
  } catch { return false; }
}

function archiveCompletedTask(projectRoot, name, commit = false) {
  const { dir, task } = taskFolder(projectRoot, name);
  if (!isTerminalStatus(task.status)) throw new Error('Finish the task before archiving it.');
  const { branch } = taskSelection(projectRoot);
  if (task.branch && task.branch !== branch) throw new Error('Task belongs to a different branch.');
  const dest = archiveTask(dir, projectRoot);
  if (!dest) throw new Error('Cannot move this task. Check the archive directory and existing entries.');
  const committed = commit && autoCommitTask(projectRoot, 'chore: archive ccg task ' + name, dest);
  return { path: dest, committed };
}

function seedContextJsonl(taskDir, projectRoot) {
  const jsonlPath = path.join(taskDir, 'context.jsonl');
  if (fs.existsSync(jsonlPath)) return;
  const specDir = path.join(projectRoot, '.ccg', 'spec');
  const lines = ['{"_example": "Fill with {\\\"file\\\": \\\"path\\\", \\\"reason\\\": \\\"why\\\"}. One entry per line. Seed rows (with _example key) are skipped."}'];
  if (fs.existsSync(specDir)) {
    try {
      const walk = (dir, prefix) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const rel = prefix ? `${prefix}/${e.name}` : e.name;
          if (e.isDirectory()) walk(path.join(dir, e.name), rel);
          else if (e.name.endsWith('.md')) lines.push(JSON.stringify({ file: `.ccg/spec/${rel}`, reason: 'project spec' }));
        }
      };
      walk(specDir, '');
    } catch { /* silent */ }
  }
  try { fs.writeFileSync(jsonlPath, lines.join('\n') + '\n', 'utf-8'); } catch { /* silent */ }
}

function trackTurn(taskDir, phase, nextAction) {
  const turnsPath = path.join(taskDir, '.turns.json');
  let turns = [];
  try { turns = JSON.parse(fs.readFileSync(turnsPath, 'utf-8')); } catch { /* fresh */ }
  turns.push({ phase: phase || '', next: nextAction || '', ts: Date.now() });
  if (turns.length > 10) turns = turns.slice(-10);
  try { fs.writeFileSync(turnsPath, JSON.stringify(turns), 'utf-8'); } catch { /* silent */ }
  return turns;
}

function detectLoop(turns, threshold) {
  threshold = threshold || 3;
  if (turns.length < threshold) return null;
  const recent = turns.slice(-threshold);
  const key = `${recent[0].phase}|${recent[0].next}`;
  const allSame = recent.every(t => `${t.phase}|${t.next}` === key);
  if (!allSame) return null;
  const elapsed = (recent[recent.length - 1].ts - recent[0].ts) / 1000;
  return { phase: recent[0].phase, nextAction: recent[0].next, count: threshold, elapsedSec: Math.round(elapsed) };
}

module.exports = {
  readHookInput,
  findProjectRoot,
  getActiveTask,
  hardwareDecision,
  pinTask,
  taskSelection,
  selectionHint,
  isTerminalStatus,
  readFileSafe,
  readJsonSafe,
  readContextJsonl,
  detectTechStack,
  inspectWorkspace,
  matchRoute,
  ros2Domains,
  getGitInfo,
  resolveExecutable,
  childProcessEnv,
  runGit,
  outputHook,
  archiveTask,
  archiveCompletedTask,
  autoCommitTask,
  seedContextJsonl,
  trackTurn,
  detectLoop
};
