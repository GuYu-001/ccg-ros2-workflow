package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func sampleRepo(t *testing.T) string {
	t.Helper()
	top := t.TempDir()
	dir := filepath.Join(top, "repo")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TMPDIR", top)
	t.Setenv("TMP", top)
	t.Setenv("TEMP", top)
	putFixture(t, filepath.Join(dir, "config.yaml"), "base")
	putFixture(t, filepath.Join(dir, ".gitignore"), ".env\n")
	putFixture(t, filepath.Join(dir, ".env"), "ignore-me")
	for _, args := range [][]string{{"init", "-q"}, {"add", "."}, {"-c", "user.email=test@example.invalid", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false", "commit", "-qm", "initial"}} {
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("fixture: %v %s", err, out)
		}
	}
	return dir
}

func TestOverlappingWritesAutoIsolate(t *testing.T) {
	dir := sampleRepo(t)
	block := "---TASK---\nid: %s\nworkdir: %s\nwrites: config.yaml\n---CONTENT---\nedit\n"
	plan := fmt.Sprintf(block, "P", dir) + fmt.Sprintf(block, "Q", dir)
	dirs := map[string]string{}
	var mu sync.Mutex
	code, out := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
		mu.Lock()
		defer mu.Unlock()
		dirs[task.ID] = task.WorkDir
		if _, err := os.Stat(filepath.Join(task.WorkDir, ".env")); !os.IsNotExist(err) {
			t.Error("untracked env got copied")
		}
		putFixture(t, filepath.Join(task.WorkDir, "config.yaml"), task.ID)
		return TaskResult{TaskID: task.ID}
	})
	if code != 0 || len(dirs) != 2 || dirs["P"] == dirs["Q"] {
		t.Fatalf("no independent worktrees: %v, %s", dirs, out)
	}
	for name, d := range dirs {
		data, err := os.ReadFile(filepath.Join(d, "config.yaml"))
		if err != nil || string(data) != name || !strings.Contains(out, d) {
			t.Fatalf("missing retained %s: %v %q, %s", d, err, data, out)
		}
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "config.yaml")); string(b) != "base" {
		t.Fatalf("overwrote base: %s", b)
	}
}

func TestWriteOutsideScopeBlocksIntegration(t *testing.T) {
	dir := sampleRepo(t)
	plan := "---TASK---\nid: A\nworkdir: " + dir + "\nwrites: config.yaml\n---CONTENT---\nedit\n---TASK---\nid: E\ndependencies: A\n---CONTENT---\nverify"
	calls := 0
	code, out := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
		calls++
		putFixture(t, filepath.Join(task.WorkDir, "unexpected.cc"), "user work")
		return TaskResult{TaskID: task.ID}
	})
	if code == 0 || calls != 1 || !strings.Contains(out, "outside") || !strings.Contains(out, "unexpected.cc") {
		t.Fatalf("scope not checked: %s", out)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "unexpected.cc")); string(b) != "user work" {
		t.Error("must not discard files after a scope violation")
	}
}

func TestInvalidWorktreeDoesNotSilentlyShare(t *testing.T) {
	dir := sampleRepo(t)
	putFixture(t, filepath.Join(dir, "config.yaml"), "unsaved")
	for _, meta := range []string{"writes: ../config.yaml", "writes: .git/config", "writes: config.yaml\naccess: read-only", "writes: config.yaml\nworktree: isolated", "worktree: mystery", "worktree: isolated\nsession_id: abc\nwrites: config.yaml"} {
		code, _ := runBatchFixture(t, "---TASK---\nid: A\nworkdir: "+dir+"\n"+meta+"\n---CONTENT---\nedit", func(task TaskSpec, _ int) TaskResult {
			t.Errorf("unexpected launch %s", meta)
			return TaskResult{TaskID: task.ID}
		})
		if code == 0 {
			t.Errorf("accepted %q", meta)
		}
	}
}

func TestSharedOverlapRejectedBeforeLaunch(t *testing.T) {
	dir := sampleRepo(t)
	block := "---TASK---\nid: %s\nworkdir: %s\nwrites: %s\nworktree: shared\n---CONTENT---\nedit\n"
	plan := fmt.Sprintf(block, "A", dir, "src") + fmt.Sprintf(block, "B", dir, "src/view.cc")
	code, _ := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
		t.Error("overlapping shared plan launched")
		return TaskResult{TaskID: task.ID}
	})
	if code == 0 {
		t.Error("accepted overlapping shared paths")
	}
}

func TestOrderedEditsUsePredecessorWorktree(t *testing.T) {
	dir := sampleRepo(t)
	plan := "id: A\nwrites: config.yaml\n---CONTENT---\nedit\n---TASK---\nid: B\ndependencies: A\naccess: read-only\n---CONTENT---\nread\n---TASK---\nid: C\ndependencies: B\nwrites: config.yaml\n---CONTENT---\nedit"
	calls := 0
	worker := func(task TaskSpec, _ int) TaskResult {
		calls++
		name := filepath.Join(task.WorkDir, "config.yaml")
		if task.ID == "A" {
			putFixture(t, name, "from A")
		} else if data, err := os.ReadFile(name); err != nil || string(data) != "from A" {
			t.Errorf("%s did not see A's edit", task.ID)
		}
		return TaskResult{TaskID: task.ID}
	}
	for _, mode := range []string{"layered", "ready"} {
		calls = 0
		putFixture(t, filepath.Join(dir, "config.yaml"), "base")
		code, _ := runBatchFixture(t, plan, worker, "--schedule="+mode, "-", dir)
		if code != 0 || calls != 3 {
			t.Fatalf("ordered tasks lost: %d", calls)
		}
	}
}

func TestIsolationDoesNotImplicitlyHandOffUncommittedChanges(t *testing.T) {
	dir := sampleRepo(t)
	plan := "id: A\nwrites: config.yaml\nworktree: isolated\n---CONTENT---\nedit\n---TASK---\nid: E\ndependencies: A\n---CONTENT---\nintegrate"
	code, _ := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
		t.Error("attempted integration from a different worktree")
		return TaskResult{TaskID: task.ID}
	}, "-", dir)
	if code == 0 {
		t.Error("accepted implicit cross-worktree handoff")
	}
}

func TestGuardedSessionsRequireKnownScopes(t *testing.T) {
	dir := sampleRepo(t)
	for _, tc := range []struct {
		meta string
		ok   bool
	}{
		{"access: read-only", true}, {"writes: config.yaml", true}, {"backend: claude\naccess: read-only", true},
		{"access: host", false}, {"backend: agy\naccess: plan", false}, {"backend: kimi\nwrites: config.yaml", false},
		{"backend: unknown\nwrites: x", false}, {"inputs: config.yaml\nverification: report.json\naccess: read-only", false},
	} {
		starts := 0
		code, _ := runBatchFixture(t, "id: task\n"+tc.meta+"\n---CONTENT---\nexecute", func(task TaskSpec, _ int) TaskResult {
			starts++
			if len(task.Writes) > 0 && task.Access != "workspace-write" {
				t.Error("writer must use workspace policy")
			}
			return TaskResult{TaskID: task.ID}
		}, "--guard-writes", "-", dir)
		if (code == 0) != tc.ok || (starts > 0) != tc.ok {
			t.Errorf("%q: code %d calls %d", tc.meta, code, starts)
		}
	}
}

func TestScopeDetectsChangedIndexEvenWithSameWorktree(t *testing.T) {
	dir := sampleRepo(t)
	file := filepath.Join(dir, "config.yaml")
	replaceStage := func(content string) {
		putFixture(t, file, content)
		if _, err := gitOutput(dir, "add", "--", "config.yaml"); err != nil {
			t.Error(err)
		}
		putFixture(t, file, "unchanged in working tree")
	}
	replaceStage("user staged")
	plan := "id: A\nwrites: view.cc\n---CONTENT---\nedit"
	code, out := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
		replaceStage("worker staged")
		return TaskResult{TaskID: task.ID}
	}, "--guard-writes", "-", dir)
	if code == 0 || !strings.Contains(out, "changed outside writes: config.yaml") {
		t.Errorf("missed staged edit with unchanged Git status: %s", out)
	}
}

func TestScopeDetectsSwitchedBranchAtSameRevision(t *testing.T) {
	dir := sampleRepo(t)
	plan := "id: A\nwrites: view.cc\n---CONTENT---\nedit"
	code, out := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
		if _, err := gitOutput(dir, "checkout", "-qb", "other"); err != nil {
			t.Error(err)
		}
		return TaskResult{TaskID: task.ID}
	}, "--guard-writes", "-", dir)
	if code == 0 || !strings.Contains(out, "changed outside writes: HEAD") {
		t.Errorf("missed branch change: %s", out)
	}
}
