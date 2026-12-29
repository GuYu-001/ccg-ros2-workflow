#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const {
  parseCliArgs, buildReport, hasFatal, resolveExecutable, childProcessEnv,
} = require(path.join(__dirname, '..', '..', 'lib', 'shared.js'));

// 质量规则配置
const MAX_LINE_LENGTH = 120;
const MAX_FUNCTION_LENGTH = 50;
const MAX_FILE_LENGTH = 500;
const MAX_COMPLEXITY = 10;
const MAX_PARAMETERS = 5;
const MIN_FUNCTION_NAME_LENGTH = 2;

const EXCLUDE_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', 'dist', 'build', '.tox']);
const CODE_EXTENSIONS = new Set(['.py', '.js', '.ts', '.go', '.java', '.rs', '.c', '.cpp', '.h', '.hpp', '.cc', '.cxx', '.ps1', '.psm1', '.psd1', '.cmd', '.bat']);

const PS_EXTENSIONS = new Set(['.ps1', '.psm1', '.psd1']);
const BATCH_EXTENSIONS = new Set(['.cmd', '.bat']);
// One PowerShell process handles every .ps1 in the scan; past this it is
// killed and the heuristic below takes over.
const POWERSHELL_TIMEOUT_MS = 60000;

const COMMENT_PREFIXES = {
  '.js': '//', '.ts': '//', '.go': '//', '.java': '//',
  '.c': '//', '.cpp': '//', '.rs': '//',
  '.ps1': '#', '.psm1': '#', '.psd1': '#',
};

// --- Analysis ---

// Windows: the inbox Windows PowerShell by absolute path. Elsewhere, or if it
// is missing: pwsh from an absolute PATH entry. Never a bare name — on Windows
// that is looked up in the cwd first, i.e. inside the project being scanned.
function findPowerShell() {
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot || process.env.windir;
    if (root) {
      const inbox = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      if (fs.existsSync(inbox)) return inbox;
    }
  }
  return resolveExecutable('pwsh');
}

function parsePowerShellOutput(stdout, files) {
  const byIndex = new Map();
  const done = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^(\d+) (?:C (\d+)|OK)$/.exec(line.trim());
    if (!match) continue;
    const index = Number(match[1]);
    if (match[2] === undefined) { done.add(index); continue; }
    if (!byIndex.has(index)) byIndex.set(index, new Set());
    byIndex.get(index).add(Number(match[2]));
  }
  const result = new Map();
  for (const index of done) {
    if (files[index]) result.set(files[index], byIndex.get(index) || new Set());
  }
  return result;
}

// Classifies every PowerShell file of the scan in ONE PowerShell process.
// Returns Map<file, Set<1-based comment-only line>>; a file missing from the
// map (no PowerShell, timeout, unreadable file) uses the heuristic instead.
function classifyPowerShellFiles(files) {
  if (!files.length) return new Map();
  const exe = findPowerShell();
  if (!exe) return new Map();
  let tmpDir;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccg-quality-'));
    const listFile = path.join(tmpDir, 'files.txt');
    fs.writeFileSync(listFile, files.join('\n'), 'utf-8');
    const script = path.join(__dirname, 'ps_comment_lines.ps1');
    const result = spawnSync(exe, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', script, '-ListFile', listFile,
    ], {
      cwd: __dirname, env: childProcessEnv(), encoding: 'utf-8', windowsHide: true,
      timeout: POWERSHELL_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) return new Map();
    return parsePowerShellOutput(result.stdout || '', files);
  } catch {
    return new Map();
  } finally {
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

// Scans one PowerShell line outside a here-string. `state.inBlock` carries an
// open `<# ... #>` across lines. Quoted strings on the line are skipped so a
// `#` or `<#` inside them is not taken for a comment.
function scanPowerShellLine(line, state) {
  let hasCode = false;
  let hasComment = false;
  let pos = 0;
  while (pos < line.length) {
    if (state.inBlock) {
      hasComment = true;
      const end = line.indexOf('#>', pos);
      if (end === -1) break;
      state.inBlock = false;
      pos = end + 2;
      continue;
    }
    const ch = line[pos];
    if (/\s/.test(ch)) { pos++; continue; }
    if (line.startsWith('<#', pos)) { state.inBlock = true; pos += 2; continue; }
    if (ch === '#') { hasComment = true; break; }
    hasCode = true;
    if (/^@["']\s*$/.test(line.slice(pos))) { state.hereString = line[pos + 1]; break; }
    if (ch === '"' || ch === "'") {
      const close = line.indexOf(ch, pos + 1);
      pos = close === -1 ? line.length : close + 1;
      continue;
    }
    pos++;
  }
  return { hasCode, hasComment };
}

// Heuristic used when PowerShell is unavailable. A line is comment-only when
// everything on it is `#...` or inside `<# ... #>` (which may open or close
// mid-line and span lines). Here-string bodies count as code.
// Returns Set<1-based comment-only line>.
function classifyPowerShellHeuristic(content) {
  const comments = new Set();
  const state = { inBlock: false, hereString: null };
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (state.hereString) {
      if (line.trimStart().startsWith(state.hereString + '@')) state.hereString = null;
      continue;
    }
    const { hasCode, hasComment } = scanPowerShellLine(line, state);
    if (hasComment && !hasCode) comments.add(i + 1);
  }
  return comments;
}

// cmd/bat comments: `::`, and REM in any case, optionally `@`-prefixed.
function isBatchComment(stripped) {
  return stripped.startsWith('::') || /^@?rem(\s|\.|$)/i.test(stripped);
}

// psResult: Set<1-based comment-only line> from classifyPowerShellFiles for
// this file, or undefined to use the heuristic.
function analyzeGenericFile(filePath, psResult) {
  const metrics = {
    path: filePath, lines: 0, code_lines: 0, comment_lines: 0,
    blank_lines: 0, functions: 0, classes: 0,
    max_complexity: 0, avg_function_length: 0,
  };
  const issues = [];
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch (error) { return { metrics, issues: [readError(filePath, error)] }; }

  const lines = content.split('\n');
  metrics.lines = lines.length;
  const ext = path.extname(filePath).toLowerCase();
  const prefix = COMMENT_PREFIXES[ext] || '//';
  const isBatch = BATCH_EXTENSIONS.has(ext);
  const psComments = PS_EXTENSIONS.has(ext)
    ? (psResult || classifyPowerShellHeuristic(content))
    : null;

  for (let i = 0; i < lines.length; i++) {
    const stripped = lines[i].trim();
    if (!stripped) metrics.blank_lines++;
    else if (psComments) {
      if (psComments.has(i + 1)) metrics.comment_lines++;
      else metrics.code_lines++;
    }
    else if (isBatch && isBatchComment(stripped)) metrics.comment_lines++;
    else if (
      stripped.startsWith(prefix) ||
      stripped.startsWith('/*') ||
      stripped.startsWith('*')
    ) metrics.comment_lines++;
    else metrics.code_lines++;

    if (lines[i].length > MAX_LINE_LENGTH) {
      issues.push({
        severity: 'info', category: '格式',
        message: `行过长 (${lines[i].length} > ${MAX_LINE_LENGTH})`,
        file_path: filePath, line_number: i + 1,
        suggestion: null,
      });
    }
  }

  if (metrics.code_lines > MAX_FILE_LENGTH) {
    issues.push({
      severity: 'warning', category: '复杂度',
      message: `文件过长 (${metrics.code_lines} 行代码 > ${MAX_FILE_LENGTH})`,
      file_path: filePath, suggestion: '考虑拆分为多个模块',
      line_number: null,
    });
  }

  return { metrics, issues };
}

function analyzePythonFile(filePath) {
  const metrics = {
    path: filePath, lines: 0, code_lines: 0, comment_lines: 0,
    blank_lines: 0, functions: 0, classes: 0,
    max_complexity: 0, avg_function_length: 0,
  };
  const issues = [];
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch (error) { return { metrics, issues: [readError(filePath, error)] }; }

  const lines = content.split('\n');
  metrics.lines = lines.length;
  let inMultiline = false;

  for (let i = 0; i < lines.length; i++) {
    const stripped = lines[i].trim();
    if (!stripped) { metrics.blank_lines++; }
    else if (stripped.startsWith('#')) { metrics.comment_lines++; }
    else if (stripped.includes('"""') || stripped.includes("'''")) {
      const dq = (stripped.match(/"""/g) || []).length;
      const sq = (stripped.match(/'''/g) || []).length;
      if (dq === 2 || sq === 2) { metrics.comment_lines++; }
      else { inMultiline = !inMultiline; metrics.comment_lines++; }
    } else if (inMultiline) { metrics.comment_lines++; }
    else { metrics.code_lines++; }

    if (lines[i].length > MAX_LINE_LENGTH) {
      issues.push({
        severity: 'info', category: '格式',
        message: `行过长 (${lines[i].length} > ${MAX_LINE_LENGTH})`,
        file_path: filePath, line_number: i + 1,
        suggestion: null,
      });
    }
  }

  if (metrics.code_lines > MAX_FILE_LENGTH) {
    issues.push({
      severity: 'warning', category: '复杂度',
      message: `文件过长 (${metrics.code_lines} 行代码 > ${MAX_FILE_LENGTH})`,
      file_path: filePath, suggestion: '考虑拆分为多个模块',
      line_number: null,
    });
  }

  // Regex-based Python analysis (no AST available in Node)
  const funcRegex = /^( *)(?:async\s+)?def\s+(\w+)\s*\(([^)]*)\)/gm;
  const classRegex = /^( *)class\s+(\w+)/gm;
  const functions = [];
  let match;

  while ((match = funcRegex.exec(content)) !== null) {
    const lineNum = content.substring(0, match.index).split('\n').length;
    const name = match[2];
    const indent = match[1].length;
    const params = match[3].trim()
      ? match[3].split(',').map(p => p.trim())
        .filter(p => p && p !== 'self' && p !== 'cls')
      : [];

    // Calculate function length by finding next line at same or lesser indent
    const funcLines = lines.slice(lineNum); // lines after def
    let length = 1;
    for (let j = 1; j < funcLines.length; j++) {
      const l = funcLines[j];
      if (l.trim() === '') { length++; continue; }
      const curIndent = l.match(/^(\s*)/)[1].length;
      if (curIndent <= indent && l.trim() !== '') break;
      length++;
    }

    // Estimate complexity from function body
    const bodyLines = lines.slice(lineNum, lineNum + length - 1);
    let complexity = 1;
    for (const bl of bodyLines) {
      const s = bl.trim();
      if (/^(if|elif|while|for)\s/.test(s) || /^(if|elif|while|for)\(/.test(s)) complexity++;
      if (/^except(\s|:)/.test(s)) complexity++;
      if (/\s(and|or)\s/.test(s)) complexity++;
      if (/\sfor\s/.test(s) && /\sin\s/.test(s) && (s.includes('[') || s.includes('('))) complexity++;
    }

    functions.push({ name, line: lineNum, length, complexity, parameters: params.length });
    metrics.max_complexity = Math.max(metrics.max_complexity, complexity);

    // Check function length
    if (length > MAX_FUNCTION_LENGTH) {
      issues.push({
        severity: 'warning', category: '复杂度',
        message: `函数 '${name}' 过长 (${length} 行 > ${MAX_FUNCTION_LENGTH})`,
        file_path: filePath, line_number: lineNum,
        suggestion: '考虑拆分为多个小函数',
      });
    }
    // Check complexity
    if (complexity > MAX_COMPLEXITY) {
      issues.push({
        severity: 'warning', category: '复杂度',
        message: `函数 '${name}' 圈复杂度过高 (${complexity} > ${MAX_COMPLEXITY})`,
        file_path: filePath, line_number: lineNum,
        suggestion: '减少嵌套层级，提取子函数',
      });
    }
    // Check parameter count
    if (params.length > MAX_PARAMETERS) {
      issues.push({
        severity: 'warning', category: '设计',
        message: `函数 '${name}' 参数过多 (${params.length} > ${MAX_PARAMETERS})`,
        file_path: filePath, line_number: lineNum,
        suggestion: '考虑使用配置对象或数据类封装参数',
      });
    }
    // Check naming
    const SPECIAL = new Set([
      'setUp', 'tearDown', 'setUpClass',
      'tearDownClass', 'setUpModule', 'tearDownModule',
    ]);
    if (!name.startsWith('_') && !SPECIAL.has(name) && !name.startsWith('visit_')) {
      if (!/^[a-z][a-z0-9_]*$/.test(name)) {
        issues.push({
          severity: 'info', category: '命名',
          message: `函数名 '${name}' 不符合 snake_case 规范`,
          file_path: filePath, line_number: lineNum,
          suggestion: '函数名应使用 snake_case',
        });
      }
    }
    if (name.length < MIN_FUNCTION_NAME_LENGTH) {
      issues.push({
        severity: 'warning', category: '命名',
        message: `函数名 '${name}' 过短`,
        file_path: filePath, line_number: lineNum,
        suggestion: '使用更具描述性的函数名',
      });
    }
  }

  while ((match = classRegex.exec(content)) !== null) {
    const lineNum = content.substring(0, match.index).split('\n').length;
    const name = match[2];
    metrics.classes++;
    if (!/^[A-Z][a-zA-Z0-9]*$/.test(name)) {
      issues.push({
        severity: 'warning', category: '命名',
        message: `类名 '${name}' 不符合 PascalCase 规范`,
        file_path: filePath, line_number: lineNum,
        suggestion: '类名应使用 PascalCase，如 MyClassName',
      });
    }
  }

  metrics.functions = functions.length;
  if (functions.length > 0) {
    metrics.avg_function_length = functions.reduce((s, f) => s + f.length, 0) / functions.length;
  }

  return { metrics, issues };
}

// --- Directory scan ---

function readError(file, error) {
  return {
    severity: 'error', category: '文件', message: '无法读取: ' + error.message,
    file_path: file, line_number: null, suggestion: null,
  };
}

function scanDirectory(scanPath, excludeDirs) {
  const resolved = path.resolve(scanPath);
  const exclude = excludeDirs || EXCLUDE_DIRS;
  const result = {
    scan_path: resolved, files_scanned: 0, files_considered: 0,
    skipped_by_extension: Object.create(null), skipped_symlinks: 0, read_errors: 0,
    total_lines: 0, total_code_lines: 0,
    issues: [], file_metrics: [],
  };

  const files = [];
  function walk(full, entry) {
    if (entry.isSymbolicLink()) { result.skipped_symlinks++; return; }
    if (entry.isDirectory()) {
      let entries;
      try { entries = fs.readdirSync(full, { withFileTypes: true }); }
      catch (error) {
        result.read_errors++;
        result.issues.push(readError(full, error));
        return;
      }
      for (const child of entries) {
        if (!exclude.has(child.name)) walk(path.join(full, child.name), child);
      }
    } else if (entry.isFile()) {
      result.files_considered++;
      const ext = path.extname(full).toLowerCase() || '(none)';
      if (CODE_EXTENSIONS.has(ext)) files.push(full);
      else result.skipped_by_extension[ext] = (result.skipped_by_extension[ext] || 0) + 1;
    }
  }

  try { walk(resolved, fs.lstatSync(resolved)); }
  catch (error) {
    result.read_errors++;
    result.issues.push(readError(resolved, error));
  }
  const psFiles = files.filter(f => PS_EXTENSIONS.has(path.extname(f).toLowerCase()));
  const psResults = classifyPowerShellFiles(psFiles);

  for (const full of files) {
    const ext = path.extname(full).toLowerCase();
    const { metrics, issues } = ext === '.py'
      ? analyzePythonFile(full)
      : analyzeGenericFile(full, psResults.get(full));
    result.issues.push(...issues);
    if (issues.some(issue => issue.category === '文件' && issue.severity === 'error')) {
      result.read_errors++;
      continue;
    }
    result.files_scanned++;
    result.file_metrics.push(metrics);
    result.total_lines += metrics.lines;
    result.total_code_lines += metrics.code_lines;
  }
  return result;
}

// --- Reporting ---

function scanStatus(result) {
  if (result.read_errors) return 'error';
  if (hasFatal(result.issues)) return 'failed';
  if (!result.files_scanned) return 'not_applicable';
  if (result.skipped_symlinks || result.files_scanned < result.files_considered) return 'partial';
  return 'passed';
}

function formatReport(result, verbose) {
  const errs = result.issues.filter(i => i.severity === 'error').length;
  const warns = result.issues.filter(i => i.severity === 'warning').length;
  const fields = {
    '扫描路径': result.scan_path,
    '候选文件': result.files_considered,
    '扫描文件': result.files_scanned,
    '跳过扩展名': JSON.stringify(result.skipped_by_extension),
    '跳过符号链接': result.skipped_symlinks,
    '总行数': result.total_lines,
    '代码行数': result.total_code_lines,
    '检查结果': { passed: '✓ 通过', failed: '✗ 检查失败', error: '读取失败', not_applicable: '未检查（无适用文件）', partial: '部分覆盖' }[scanStatus(result)],
    '统计': `错误: ${errs} | 警告: ${warns}`,
  };
  let report = buildReport(
    '代码质量检查报告', fields, result.issues, verbose, 'category'
  );

  if (verbose && result.file_metrics.length) {
    const complex = result.file_metrics
      .filter(m => m.max_complexity > 0)
      .sort((a, b) => b.max_complexity - a.max_complexity)
      .slice(0, 5);
    if (complex.length) {
      const lines = ['\n' + '-'.repeat(40), '复杂度最高的文件:', '-'.repeat(40)];
      for (const m of complex) lines.push(`  ${m.path}: 复杂度 ${m.max_complexity}, ${m.functions} 个函数`);
      report += '\n' + lines.join('\n');
    }
  }
  return report;
}

// --- CLI ---

function main() {
  const opts = parseCliArgs(process.argv);

  const result = scanDirectory(opts.target);

  const status = scanStatus(result);
  const incomplete = status === 'not_applicable' || status === 'partial';
  const legacy = process.argv.includes('--report-version=1');
  if (opts.json) {
    const output = {
      scan_path: result.scan_path,
      report_version: legacy ? 1 : 2,
      status,
      files_considered: result.files_considered,
      skipped_by_extension: result.skipped_by_extension,
      skipped_symlinks: result.skipped_symlinks,
      read_errors: result.read_errors,
      files_scanned: result.files_scanned,
      checked_files: legacy ? undefined : result.file_metrics.map(file => file.path).sort(),
      total_lines: result.total_lines,
      total_code_lines: result.total_code_lines,
      passed: incomplete && !legacy ? null : status === 'passed',
      error_count: result.issues.filter(i => i.severity === 'error').length,
      warning_count: result.issues.filter(i => i.severity === 'warning').length,
      issues: result.issues
    };
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(formatReport(result, opts.verbose));
  }

  if (status === 'error') process.exitCode = 2;
  else if (status === 'failed') process.exitCode = 1;
  else if (incomplete && process.argv.includes('--require-coverage')) process.exitCode = 3;
}

if (require.main === module) {
  main();
}

module.exports = {
  scanDirectory, analyzeGenericFile, classifyPowerShellFiles,
  classifyPowerShellHeuristic, isBatchComment, findPowerShell,
};
