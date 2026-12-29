package main

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestReadyQueueReleasesDirectSuccessors(t *testing.T) {
	t.Setenv("CODEAGENT_MAX_PARALLEL_WORKERS", "2")
	for _, tc := range []struct {
		mode, deps string
		waitForB   bool
	}{{"ready", "A", false}, {"ready", "A,B", true}, {"layered", "A", true}} {
		t.Run(tc.mode+tc.deps, func(t *testing.T) {
			bRunning, cStarted := make(chan struct{}), make(chan struct{})
			var bDone atomic.Bool
			plan := "---TASK---\nid: A\n---CONTENT---\na\n---TASK---\nid: B\n---CONTENT---\nb\n---TASK---\nid: C\ndependencies: " + tc.deps + "\n---CONTENT---\nc\n---TASK---\nid: E\ndependencies: B,C\n---CONTENT---\ne"
			code, _ := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
				switch task.ID {
				case "A":
					select {
					case <-bRunning:
					case <-time.After(3 * time.Second):
						t.Error("no B")
					}
				case "B":
					close(bRunning)
					if !tc.waitForB {
						select {
						case <-cStarted:
						case <-time.After(3 * time.Second):
							t.Error("C still waited for B")
						}
					}
					bDone.Store(true)
				case "C":
					if bDone.Load() != tc.waitForB {
						t.Error("C started on wrong side of B")
					}
					close(cStarted)
				case "E":
					if !bDone.Load() {
						t.Error("E skipped dependency")
					}
				}
				return TaskResult{TaskID: task.ID}
			}, "--schedule="+tc.mode)
			if code != 0 || !bDone.Load() {
				t.Error("schedule did not complete")
			}
		})
	}
}

func TestReadyQueueHonorsExclusiveResources(t *testing.T) {
	t.Setenv("CODEAGENT_MAX_PARALLEL_WORKERS", "2")
	plan := "---TASK---\nid: x\nresources: sim\n---CONTENT---\nx\n---TASK---\nid: y\nresources: sim\n---CONTENT---\ny\n---TASK---\nid: z\n---CONTENT---\nz"
	starts := make(chan struct{})
	var active, called atomic.Int32
	code, _ := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
		called.Add(1)
		if task.ID == "z" {
			close(starts)
		} else {
			if active.Add(1) != 1 {
				t.Error("shared simulator used simultaneously")
			}
			select {
			case <-starts:
			case <-time.After(3 * time.Second):
				t.Error("resource wait consumed a worker slot")
			}
			active.Add(-1)
		}
		return TaskResult{TaskID: task.ID}
	}, "--schedule=ready")
	if code != 0 || called.Load() != 3 {
		t.Error("lost tasks")
	}
}

func TestDependencyRechecksEvidenceAtDispatch(t *testing.T) {
	for _, name := range []string{"config.yaml", "result.json"} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			putFixture(t, filepath.Join(dir, "config.yaml"), "old")
			plan := "---TASK---\nid: D\nworkdir: " + dir + "\ninputs: config.yaml\nverification: result.json\n---CONTENT---\ncheck\n---TASK---\nid: change\ndependencies: D\n---CONTENT---\nedit\n---TASK---\nid: E\nrequires_verified: D\ndependencies: change\n---CONTENT---\nintegrate"
			code, out := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
				switch task.ID {
				case "D":
					putFixture(t, filepath.Join(dir, "result.json"), `{"passed":1,"failed":0,"status":"passed"}`)
				case "change":
					putFixture(t, filepath.Join(dir, name), "new")
				case "E":
					t.Error("stale report released E")
				}
				return TaskResult{TaskID: task.ID}
			}, "--schedule=ready")
			if code == 0 || !strings.Contains(out, "stale") {
				t.Fatalf("no stale report: %q", out)
			}
		})
	}
}

func TestParallelSingleWorker(t *testing.T) {
	t.Setenv("CODEAGENT_MAX_PARALLEL_WORKERS", "1")
	var calls atomic.Int32
	old := runCodexTaskFn
	defer func() { runCodexTaskFn = old }()
	runCodexTaskFn = func(task TaskSpec, _ int) TaskResult {
		if calls.Add(1) != 1 {
			t.Error("serial cap ignored")
		}
		calls.Add(-1)
		return TaskResult{TaskID: task.ID}
	}
	results := executeConcurrent([][]TaskSpec{{{ID: "one"}, {ID: "two"}}}, 10)
	for _, r := range results {
		_ = os.Remove(r.LogPath)
	}
	if len(results) != 2 {
		t.Fatalf("lost tasks %v", results)
	}
}

func TestTaskFailureDoesNotStopIndependentWork(t *testing.T) {
	plan := "---TASK---\nid: A\n---CONTENT---\na\n---TASK---\nid: B\n---CONTENT---\nb\n---TASK---\nid: C\ndependencies: A\n---CONTENT---\nc\n---TASK---\nid: E\ndependencies: B,C\n---CONTENT---\ne"
	var mu sync.Mutex
	started := make(map[string]int)
	code, _ := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
		mu.Lock()
		defer mu.Unlock()
		started[task.ID]++
		if task.ID == "B" {
			return TaskResult{TaskID: task.ID, ExitCode: 2}
		}
		return TaskResult{TaskID: task.ID}
	}, "--schedule=ready")
	if code == 0 || len(started) != 3 || started["C"] != 1 || started["E"] > 0 {
		t.Fatalf("wrong failure propagation: %v", started)
	}
}
