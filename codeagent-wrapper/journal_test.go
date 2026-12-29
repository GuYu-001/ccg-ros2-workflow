package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRunRecordsCurrentAttemptAndRefusesDuplicates(t *testing.T) {
	dir := sampleRepo(t)
	flags := []string{"--schedule=ready", "--run-id=dual-scan", "-", dir}
	plan := `---TASK---
id: D
inputs: config.yaml
verification: report-%d.json
---CONTENT---
prompt-secret
---TASK---
id: E
requires_verified: D
---CONTENT---
integrate`
	count := 0
	worker := func(task TaskSpec, _ int) TaskResult {
		count++
		if task.ID == "D" {
			report := `{"status":"failed","passed":12,"failed":2}`
			if task.Verification == "report-2.json" {
				report = `{"status":"passed","passed":14,"failed":0}`
			}
			putFixture(t, filepath.Join(task.WorkDir, task.Verification), report)
		}
		return TaskResult{TaskID: task.ID, Message: "response-secret", SessionID: "session-secret"}
	}
	first, _ := runBatchFixture(t, fmt.Sprintf(plan, 1), worker, flags...)
	if first == 0 || count != 1 {
		t.Fatalf("verification did not block, starts %d", count)
	}
	duplicate, _ := runBatchFixture(t, fmt.Sprintf(plan, 1), worker, flags...)
	if duplicate == 0 || count != 1 {
		t.Fatal("duplicate run started")
	}
	skip, _ := runBatchFixture(t, fmt.Sprintf(plan, 2), worker, append(flags, "--attempt=3")...)
	if skip == 0 || count != 1 {
		t.Fatal("skipped unconfirmed attempt")
	}
	second, _ := runBatchFixture(t, fmt.Sprintf(plan, 2), worker, append(flags, "--attempt=2")...)
	if second != 0 || count != 3 {
		t.Fatalf("retry did not run both tasks, starts %d", count)
	}
	for attempt := 1; attempt <= 2; attempt++ {
		file := filepath.Join(dir, ".git", "ccg", "runs", "dual-scan", fmt.Sprintf("%06d.jsonl", attempt))
		buf, err := os.ReadFile(file)
		if err != nil || bytes.Contains(buf, []byte("secret")) {
			t.Fatalf("missing or unredacted log: %v", err)
		}
		seen := map[string]bool{}
		var last string
		for _, line := range bytes.Split(bytes.TrimSpace(buf), []byte("\n")) {
			var event map[string]any
			if err := json.Unmarshal(line, &event); err != nil {
				t.Fatal(err)
			}
			messageID, _ := event["messageId"].(string)
			last, _ = event["event"].(string)
			if messageID == "" || seen[messageID] || event["runId"] != "dual-scan" || event["attempt"] != float64(attempt) {
				t.Fatalf("bad event %s", line)
			}
			seen[messageID] = true
			if task, ok := event["taskId"].(string); ok {
				if event["attemptId"] != fmt.Sprintf("%s-%02d", task, attempt) || event["workerId"] == nil {
					t.Fatalf("unbound task %s", line)
				}
				seen[task+":"+last] = true
			}
		}
		if last != "closed" || !seen["D:completed"] || !seen["E:blocked"] && attempt == 1 || !seen["E:completed"] && attempt == 2 {
			t.Fatalf("bad lifecycle %s", buf)
		}
		if !bytes.Contains(buf, []byte("inputRevision")) || !bytes.Contains(buf, []byte("evidenceDigest")) {
			t.Fatal("missing evidence metadata")
		}
		if attempt == 1 && !bytes.Contains(buf, []byte("waiting for verification: D (failed)")) {
			t.Fatal("missing dependency reason")
		}
	}
}

func TestRunRefusesUnsafeResumeAndUnknownOwner(t *testing.T) {
	dir := sampleRepo(t)
	path := filepath.Join(dir, ".git", "ccg", "runs", "missing")
	if err := os.MkdirAll(path, 0700); err != nil {
		t.Fatal(err)
	}
	putFixture(t, filepath.Join(path, "000001.jsonl"), "{\"event\":\"started\"}\n")
	for _, arg := range []string{"--run-id=../else", "--run-id=", "--run-id=missing --attempt=2", "--run-id=demo --attempt=0", "--attempt=2", "--run-id=abc --run-id=def"} {
		flags := append(strings.Fields(arg), "-", dir)
		code, _ := runBatchFixture(t, "id: X\n---CONTENT---\ncheck", func(task TaskSpec, _ int) TaskResult {
			t.Errorf("unsafe dispatch: %s", arg)
			return TaskResult{TaskID: task.ID}
		}, flags...)
		if code == 0 {
			t.Errorf("accepted %s", arg)
		}
	}
}

func TestReviewRecordsRetainSeparateAttemptsAndInput(t *testing.T) {
	dir := sampleRepo(t)
	role := filepath.Join(dir, "reviewer.md")
	putFixture(t, role, "Review carefully")
	plan := "id: R\nreview_inputs: config.yaml\nrisk: high\n---CONTENT---\nROLE_FILE: " + role + "\ninspect"
	for n := 1; n <= 2; n++ {
		code, _ := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
			return TaskResult{TaskID: task.ID}
		}, "--run-id=inspect", fmt.Sprintf("--attempt=%d", n), "-", dir)
		if code != 0 {
			t.Fatalf("could not record review %d", n)
		}
		data, err := os.ReadFile(filepath.Join(dir, ".git", "ccg", "runs", "inspect", fmt.Sprintf("%06d.jsonl", n)))
		if err != nil || !bytes.Contains(data, []byte(`"role":"reviewer"`)) || !bytes.Contains(data, []byte("inputRevision")) || !bytes.Contains(data, []byte(`"risk":"high"`)) {
			t.Fatalf("missing review metadata: %s %v", data, err)
		}
	}
}

func TestPreparationFailureClosesWithoutDispatch(t *testing.T) {
	dir := sampleRepo(t)
	putFixture(t, filepath.Join(dir, "dirty"), "keep")
	plan := "id: A\nwrites: config.yaml\nworktree: isolated\n---CONTENT---\nconfidential"
	flags := []string{"--guard-writes", "--run-id=setup", "-", dir}
	starts := 0
	worker := func(task TaskSpec, _ int) TaskResult {
		starts++
		return TaskResult{TaskID: task.ID}
	}
	code, _ := runBatchFixture(t, plan, worker, flags...)
	if starts != 0 || code == 0 {
		t.Fatal("dirty checkout should fail before dispatch")
	}
	path := filepath.Join(dir, ".git", "ccg", "runs", "setup")
	data, err := os.ReadFile(journalFile(path, 1))
	if err != nil || !previousClosed(path, "setup", 1) || !bytes.Contains(data, []byte(`"event":"blocked"`)) ||
		!bytes.Contains(data, []byte("worktree preparation failed")) || bytes.Contains(data, []byte("confidential")) {
		t.Fatalf("missing or unsafe setup failure: %v %s", err, data)
	}
	code, _ = runBatchFixture(t, strings.Replace(plan, "isolated", "shared", 1), worker, append(flags, "--attempt=2")...)
	if code != 0 || starts != 1 {
		t.Fatalf("corrected plan could not run: %d, starts %d", code, starts)
	}
}

func TestPreviousClosedRequiresReceiptAndFullLine(t *testing.T) {
	dir := sampleRepo(t)
	j, err := openRun(dir, "incomplete", 1, nil)
	if err != nil {
		t.Fatal(err)
	}
	worker := TaskSpec{ID: "R", WorkDir: dir, Backend: "codex"}
	path := filepath.Dir(j.file.Name())
	j.plan(worker)
	j.start(worker)
	if err := j.close(); err != nil {
		t.Fatal(err)
	}
	if previousClosed(path, j.id, 1) {
		t.Error("accepted a closure without a worker receipt")
	}
	file := journalFile(path, 1)
	original, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	data := bytes.Replace(original, []byte(`"event":"started"`), []byte(`"event":"blocked"`), 1)
	putFixture(t, file, string(data))
	if !previousClosed(path, j.id, 1) {
		t.Fatal("proper blocked receipt did not close run")
	}
	putFixture(t, file, strings.TrimSuffix(string(data), "\n"))
	if previousClosed(path, j.id, 1) {
		t.Error("accepted an unterminated journal")
	}
}

func TestBatchFinalCheckInvalidatesEarlierEvidence(t *testing.T) {
	for _, change := range []string{"config.yaml", "report.json", "review"} {
		t.Run(change, func(t *testing.T) {
			dir := sampleRepo(t)
			meta := "inputs: config.yaml\nverification: report.json\n---CONTENT---\nverify"
			if change == "review" {
				role := filepath.Join(dir, "reviewer.md")
				putFixture(t, role, "Review carefully")
				meta = "review_inputs: config.yaml\n---CONTENT---\nROLE_FILE: " + role + "\nreview"
			}
			plan := "---TASK---\nid: D\n" + meta + "\n---TASK---\nid: E\ndependencies: D\n---CONTENT---\nmodify"
			code, output := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
				if task.ID == "D" && change != "review" {
					putFixture(t, filepath.Join(dir, task.Verification), `{"status":"passed","passed":1,"failed":0}`)
				} else if task.ID == "E" {
					target := change
					if change == "review" {
						target = "config.yaml"
					}
					putFixture(t, filepath.Join(dir, target), "changed")
				}
				return TaskResult{TaskID: task.ID}
			}, "--run-id=late", "-", dir)
			b, err := os.ReadFile(filepath.Join(dir, ".git", "ccg", "runs", "late", "000001.jsonl"))
			if code == 0 || err != nil || !strings.Contains(output, "stale") || bytes.Count(b, []byte(`"event":"invalidated"`)) != 1 {
				t.Errorf("missed a late change to %s: code %d, %v %s", change, code, err, output)
			}
		})
	}
}
