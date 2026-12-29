package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func gitOutput(dir string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	// Do not run project hooks while staging a private working tree.
	cmd := exec.CommandContext(ctx, "git", append([]string{"-c", "core.hooksPath=" + os.DevNull, "-c", "core.fsmonitor=false"}, args...)...)
	cmd.Dir = dir
	for _, v := range os.Environ() {
		key, _, _ := strings.Cut(v, "=")
		switch strings.ToUpper(key) {
		case "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_OPTIONAL_LOCKS", "GIT_TERMINAL_PROMPT":
			continue
		}
		cmd.Env = append(cmd.Env, v)
	}
	cmd.Env = append(cmd.Env, "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0")
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("git %s: %w %s", args[0], err, sanitizeOutput(stderr.String()))
	}
	return string(out), nil
}

func pathKey(p string) string {
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		return strings.ToLower(p)
	}
	return p
}
func covers(scope, name string) bool {
	scope, name = pathKey(scope), pathKey(name)
	return scope == name || strings.HasPrefix(name, scope+"/")
}
func overlaps(a, b []string) bool {
	for _, x := range a {
		for _, y := range b {
			if covers(x, y) || covers(y, x) {
				return true
			}
		}
	}
	return false
}

// Direct or transitive ordering means that the successor needs to see the
// predecessor's changes. Forking a fresh checkout would lose those edits.
func precedes(tasks map[string]TaskSpec, before, after string) bool {
	seen := map[string]bool{}
	queue := []string{after}
	for len(queue) > 0 {
		id := queue[0]
		queue = queue[1:]
		if seen[id] {
			continue
		}
		seen[id] = true
		for _, dep := range tasks[id].Dependencies {
			if dep == before {
				return true
			}
			queue = append(queue, dep)
		}
	}
	return false
}

func prepareWorktrees(tasks []TaskSpec) error {
	graph := map[string]TaskSpec{}
	for _, t := range tasks {
		graph[t.ID] = t
	}
	roots := map[string][]int{}
	isolate := map[int]bool{}
	reports := map[string]bool{}
	for i := range tasks {
		task := &tasks[i]
		if task.Worktree != "" && task.Worktree != "auto" && task.Worktree != "isolated" && task.Worktree != "shared" {
			return fmt.Errorf("task %s: invalid worktree mode", task.ID)
		}
		if len(task.Writes) == 0 && task.Worktree != "" {
			return fmt.Errorf("task %s: worktree requires writes", task.ID)
		}
		if len(task.Writes) == 0 && task.Verification == "" {
			continue
		}
		abs, err := filepath.Abs(task.WorkDir)
		if err != nil {
			return err
		}
		root, err := filepath.EvalSymlinks(abs)
		if err != nil {
			return err
		}
		task.WorkDir = root
		if task.Verification != "" {
			file, err := localFile(root, task.Verification)
			if err != nil {
				return err
			}
			if reports[pathKey(file)] {
				return fmt.Errorf("duplicate verification path %q", file)
			}
			reports[pathKey(file)] = true
		}
		if len(task.Writes) == 0 {
			continue
		}
		if task.Access == "read-only" || task.Access == "plan" || task.Mode == "resume" {
			return fmt.Errorf("task %s: scoped writes require a new writable session", task.ID)
		}
		if task.Backend == "codex" && task.Access == "host" {
			if task.WithMCP {
				return fmt.Errorf("task %s: scoped Codex writes cannot enable MCP", task.ID)
			}
			task.Access = "workspace-write"
		}
		for j, p := range task.Writes {
			p = strings.TrimSuffix(p, "/")
			if _, err := localFile(root, p); err != nil {
				return err
			}
			task.Writes[j] = p
		}
		prefix, err := gitOutput(root, "rev-parse", "--show-prefix")
		if err != nil {
			return err
		}
		if strings.TrimSpace(prefix) != "" {
			return fmt.Errorf("task %s: scoped writes require the repository root as workdir", task.ID)
		}
		roots[pathKey(root)] = append(roots[pathKey(root)], i)
		isolate[i] = task.Worktree == "isolated"
	}

	// Compare every pair before creating any worktree. Reusing a modified
	// checkout as the basis of an isolated attempt would silently lose inputs.
	for _, ids := range roots {
		for n, i := range ids {
			for _, j := range ids[n+1:] {
				a, b := tasks[i], tasks[j]
				if !overlaps(a.Writes, b.Writes) || precedes(graph, a.ID, b.ID) || precedes(graph, b.ID, a.ID) {
					continue
				}
				if a.Worktree == "shared" && b.Worktree == "shared" {
					return fmt.Errorf("overlapping writes for %s and %s; choose one writer or isolated worktrees", a.ID, b.ID)
				}
				isolate[i] = a.Worktree != "shared"
				isolate[j] = b.Worktree != "shared"
			}
		}
	}
	for i, t := range tasks {
		if !isolate[i] {
			continue
		}
		for _, other := range tasks {
			if other.ID == t.ID {
				continue
			}
			if precedes(graph, t.ID, other.ID) || len(other.Writes) > 0 && precedes(graph, other.ID, t.ID) {
				return fmt.Errorf("task %s: isolated changes cannot flow between tasks automatically; finish this attempt, integrate explicitly and retest", t.ID)
			}
		}
		status, err := gitOutput(t.WorkDir, "status", "--porcelain", "--untracked-files=normal")
		if err != nil {
			return err
		}
		if status != "" {
			return fmt.Errorf("task %s: isolation needs a clean base; preserve uncommitted files first", t.ID)
		}
	}
	for i := range tasks {
		t := &tasks[i]
		if !isolate[i] {
			if len(t.Writes) > 0 {
				t.Resources = append(t.Resources, "worktree:"+pathKey(t.WorkDir))
			}
			continue
		}
		// Keep deliverables beside the checkout rather than in a disposable
		// system temporary directory. Never copy untracked environment files.
		dir, err := os.MkdirTemp(filepath.Dir(t.WorkDir), ".ccg-worktree-*")
		if err != nil {
			return err
		}
		if _, err = gitOutput(t.WorkDir, "worktree", "add", "--quiet", "--detach", dir, "HEAD"); err != nil {
			_ = os.Remove(dir) // Only if empty.
			return fmt.Errorf("cannot isolate task %s at %s: %w", t.ID, dir, err)
		}
		t.WorkDir = dir
		t.Worktree = "isolated"
		fmt.Fprintf(os.Stderr, "Task %s: retained worktree %s\n", t.ID, dir)
	}
	return nil
}

// Snapshot changed paths outside the declared scope, including untracked
// files. Do not reset or clean a user's existing edits after a failure.
func scopeSnapshot(t TaskSpec) (map[string]string, error) {
	// Porcelain v2 includes the index object IDs and file modes. Comparing
	// XY alone misses a staged edit when the path was already dirty.
	state := make(map[string]string)
	raw, err := gitOutput(t.WorkDir, "status", "--porcelain=v2", "--branch", "--no-renames", "--untracked-files=all", "-z")
	if err != nil {
		return nil, err
	}
paths:
	for _, line := range strings.Split(raw, "\x00") {
		if line == "" {
			continue
		}
		var columns int
		switch line[0] {
		case '#':
			// Use a key that cannot collide with a real filename.
			if strings.HasPrefix(line, "# branch.oid ") {
				state["\x00HEAD (commit)"] = line
			} else if strings.HasPrefix(line, "# branch.head ") {
				state["\x00HEAD (branch)"] = line
			}
			continue
		case '1':
			columns = 9
		case 'u':
			columns = 11
		case '?':
			columns = 2
		default:
			return nil, fmt.Errorf("unexpected Git status entry")
		}
		fields := strings.SplitN(line, " ", columns)
		if len(fields) != columns || fields[columns-1] == "" {
			return nil, fmt.Errorf("malformed Git status entry")
		}
		name := fields[columns-1]
		metadata := line[:len(line)-len(name)]
		if name == t.Verification {
			continue
		}
		for _, scope := range t.Writes {
			if covers(scope, name) {
				continue paths
			}
		}
		f, err := openRegular(t.WorkDir, name)
		if os.IsNotExist(err) {
			state[name] = metadata
			continue
		}
		if err != nil {
			return nil, err
		}
		h := sha256.New()
		_, err = io.Copy(h, f)
		f.Close()
		if err != nil {
			return nil, err
		}
		state[name] = fmt.Sprintf("%s:%x", metadata, h.Sum(nil))
	}
	return state, nil
}

func runScopedTask(t TaskSpec, timeout int) TaskResult {
	if len(t.Writes) == 0 {
		return runCheckedTask(t, timeout)
	}
	result := TaskResult{TaskID: t.ID, ExitCode: 1, Worktree: t.WorkDir}
	before, err := scopeSnapshot(t)
	if err != nil {
		result.Error = err.Error()
		return result
	}
	result = runCheckedTask(t, timeout)
	result.Worktree = t.WorkDir
	after, err := scopeSnapshot(t)
	if err == nil {
		for k, v := range before {
			if after[k] != v {
				err = fmt.Errorf("changed outside writes: %s", strings.TrimPrefix(k, "\x00"))
				break
			}
		}
		for k, v := range after {
			if before[k] != v {
				err = fmt.Errorf("changed outside writes: %s", strings.TrimPrefix(k, "\x00"))
				break
			}
		}
	}
	if err != nil {
		result.ExitCode = 1
		result.Error = err.Error()
		if result.Verification != "" {
			result.Verification = "blocked"
		}
	}
	return result
}
