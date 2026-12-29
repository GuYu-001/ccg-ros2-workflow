package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func runBatchFixture(t *testing.T, plan string, worker func(TaskSpec, int) TaskResult, flags ...string) (int, string) {
	t.Helper()
	args, lite := os.Args, liteMode
	defer func() { resetTestHooks(); os.Args = args; liteMode = lite }()
	os.Args = append([]string{"codeagent-wrapper", "--lite", "--parallel"}, flags...)
	stdinReader = strings.NewReader(plan)
	cleanupLogsFn = func() (CleanupStats, error) { return CleanupStats{}, nil }
	runCodexTaskFn = worker
	var code int
	body := captureStdout(t, func() { code = run() })
	return code, body
}

func putFixture(t *testing.T, file, data string) {
	t.Helper()
	if err := os.WriteFile(file, []byte(data), 0600); err != nil {
		t.Error(err)
	}
}

func TestVerifiedDependencies(t *testing.T) {
	for _, tc := range []struct {
		title, report, want string
		pass                bool
	}{
		{"current", `{"status":"passed","passed":14,"failed":0}`, "passed", true},
		{"negative", `{"status":"failed","passed":12,"failed":2}`, "failed", false},
		{"conflicting", `{"status":"passed","passed":12,"failed":2}`, "failed", false},
		{"zero", `{"status":"passed","passed":0,"failed":0}`, "empty", false},
		{"skip", `{"status":"skipped","passed":12,"failed":0}`, "skipped", false},
		{"dependencies", `{"status":"blocked"}`, "blocked", false},
		{"missing", "", "missing", false},
		{"invalid", `{"status":"passed","passed":1}`, "invalid", false},
		{"stale", `{"status":"passed","passed":1,"failed":0}`, "stale", false},
		{"changed", `{"status":"passed","passed":1,"failed":0}`, "stale", false},
		{"xml", `<testsuite tests="1"><testcase name="id"/></testsuite>`, "passed", true},
		{"xml-failure", `<testsuites><testsuite tests="1"><testcase><failure/></testcase></testsuite></testsuites>`, "failed", false},
		{"xml-skip", `<testsuite tests="1"><testcase><skipped/></testcase></testsuite>`, "skipped", false},
		{"xml-status", `<testsuite><testcase status="FAILED"/></testsuite>`, "failed", false},
		{"xml-result", `<testsuite><testcase status="run" result="skipped"/></testsuite>`, "skipped", false},
		{"xml-google", `<testsuites tests="1"><testsuite><testcase status="run" result="completed"/></testsuite></testsuites>`, "passed", true},
		{"xml-duplicate", `<testsuite tests="0" tests="1"><testcase/></testsuite>`, "invalid", false},
		{"xml-incomplete", `<testsuite><testcase status="pending"/></testsuite>`, "invalid", false},
		{"xml-extra", `<testsuite><system-out><testsuite><testcase/></testsuite></system-out></testsuite>`, "invalid", false},
		{"xml-suite-status", `<testsuite status="failed"><testcase/></testsuite>`, "failed", false},
		{"other-counter", `{"status":"passed","passed":3,"failed":0,"failures":1}`, "invalid", false},
		{"case-alias", `{"status":"passed","passed":3,"FAILED":0}`, "invalid", false},
		{"xml-mismatch", `<testsuite tests="2"><testcase/></testsuite>`, "invalid", false},
	} {
		t.Run(tc.title, func(t *testing.T) {
			dir := t.TempDir()
			input := filepath.Join(dir, "params.yaml")
			putFixture(t, input, "robot: a")
			ext := "json"
			if strings.HasPrefix(tc.title, "xml") {
				ext = "xml"
			}
			report := filepath.Join(dir, "checks."+ext)
			if tc.title == "stale" {
				putFixture(t, report, tc.report)
			}
			plan := fmt.Sprintf(`---TASK---
id: check
workdir: %s
verification: checks.%s
inputs: params.yaml
---CONTENT---
verify
---TASK---
id: integrate
requires_verified: check
---CONTENT---
perform integration
---TASK---
id: diagnose
after: check
---CONTENT---
diagnose`, dir, ext)
			var mu sync.Mutex
			called := map[string]int{}
			code, out := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
				mu.Lock()
				defer mu.Unlock()
				called[task.ID]++
				if task.ID == "check" {
					if tc.title != "stale" && tc.report != "" {
						putFixture(t, report, tc.report)
					}
					if tc.title == "changed" {
						putFixture(t, input, "robot: b")
					}
				} else if called["check"] == 0 {
					t.Errorf("%s ran before check", task.ID)
				}
				return TaskResult{TaskID: task.ID, Message: "all OK"}
			})
			if tc.title == "stale" {
				if code == 0 || len(called) > 0 || !strings.Contains(out, "stale") {
					t.Fatalf("expected pre-existing report rejection: %v %s", called, out)
				}
				return
			}
			if (code == 0) != tc.pass || (called["integrate"] != 0) != tc.pass || called["diagnose"] != 1 || !strings.Contains(out, "Verification: "+tc.want) {
				t.Fatalf("code %d, launched %v, output %s", code, called, out)
			}
		})
	}
}

func TestNoTextOnlyApproval(t *testing.T) {
	for _, summary := range []string{"12 passed, 2 failed", "14 passed", "no output"} {
		plan := "---TASK---\nid: A\n---CONTENT---\ncheck\n---TASK---\nid: E\nrequires_verified: A\n---CONTENT---\nintegrate"
		code, out := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
			if task.ID == "E" {
				t.Error("text-only result released E")
			}
			return TaskResult{TaskID: task.ID, Message: summary}
		})
		if code == 0 || !strings.Contains(out, "unverified") {
			t.Errorf("missing verification was accepted: %s", out)
		}
	}
}

func TestEvidencePathsAndTypedEdges(t *testing.T) {
	for _, bad := range []string{"requires_verified: missing", "after: A", "verification: old.json", "verification: ../bad.json\ninputs: x", "verification: file.xml\ninputs: ../x", "verification: x.json\ninputs: x.json", "requires_verifed: B", "inputs: foo"} {
		plan := "---TASK---\nid: A\n" + bad + "\n---CONTENT---\ncheck"
		code, _ := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
			t.Errorf("invalid plan launched: %q", bad)
			return TaskResult{TaskID: task.ID}
		})
		if code == 0 {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestVerificationTypesAndTestMinimum(t *testing.T) {
	for _, tc := range []struct {
		label, meta, report string
		pass                bool
	}{
		{"enough", "min_tests: 2", `{"status":"passed","passed":2,"failed":0}`, true},
		{"short", "min_tests: 2", `{"status":"passed","passed":1,"failed":0}`, false},
		{"ambiguous", "", `{"status":"failed","status":"passed","passed":12,"failed":0}`, false},
		{"conflicting", "", `{"status":"passed","passed":12,"failed":1,"Failed":0}`, false},
		{"null", "", `{"status":"passed","passed":1,"failed":0,"skipped":null}`, false},
		{"quality", "verification_kind: quality", "quality", true},
		{"unchecked input", "verification_kind: quality", "other", false},
		{"not a test", "", "quality", false},
		{"not a scan", "verification_kind: quality", `{"status":"passed","passed":1,"failed":0}`, false},
		{"partial", "verification_kind: quality", "partial", false},
	} {
		t.Run(tc.label, func(t *testing.T) {
			dir := t.TempDir()
			file := filepath.Join(dir, "status.hpp")
			putFixture(t, file, "#pragma once")
			if tc.report == "other" {
				file = filepath.Join(dir, "other.hpp")
			}
			if tc.report == "quality" || tc.report == "other" || tc.report == "partial" {
				total := 1
				if tc.report == "partial" {
					total++
				}
				tc.report = fmt.Sprintf(`{"report_version":2,"status":"passed","passed":true,"files_considered":%d,"files_scanned":1,"checked_files":[%q],"skipped_symlinks":0,"read_errors":0,"error_count":0,"skipped_by_extension":{}}`, total, file)
			}
			plan := "id: check\nverification: checks.json\ninputs: status.hpp\n" + tc.meta + "\n---CONTENT---\nverify\n---TASK---\nid: E\nrequires_verified: check\n---CONTENT---\nintegrate"
			started := false
			code, out := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
				if task.ID == "check" {
					putFixture(t, filepath.Join(dir, "checks.json"), tc.report)
				} else {
					started = true
				}
				return TaskResult{TaskID: task.ID}
			}, "-", dir)
			if (code == 0) != tc.pass || started != tc.pass {
				t.Fatalf("wrong release decision, started=%v, %s", started, out)
			}
		})
	}
}

func TestLegacyNarrativeIsNotATestFailure(t *testing.T) {
	for _, text := range []string{"Fixed 2 failures in a previous run", "12 passed, 0 failed", "The old test had 3 failed assertions.", "Tests: 2 failed, 12 passed", "12 passed, 2 failed"} {
		fail := strings.HasPrefix(text, "Tests:") || text == "12 passed, 2 failed"
		plan := "id: A\n---CONTENT---\ninspect\n---TASK---\nid: B\ndependencies: A\n---CONTENT---\ncontinue"
		code, _ := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult { return TaskResult{TaskID: task.ID, Message: text} })
		if (code != 0) != fail {
			t.Errorf("wrong legacy decision %s", text)
		}
	}
}

func TestExistingEvidenceNeverOverwritten(t *testing.T) {
	dir := t.TempDir()
	putFixture(t, filepath.Join(dir, "config.yaml"), "original")
	report := filepath.Join(dir, "report.json")
	putFixture(t, report, "old")
	plan := "id: D\ninputs: config.yaml\nverification: report.json\n---CONTENT---\nverify"
	code, _ := runBatchFixture(t, plan, func(task TaskSpec, _ int) TaskResult {
		t.Error("stale path should be rejected before launch")
		putFixture(t, report, "new")
		return TaskResult{TaskID: task.ID}
	}, "-", dir)
	buf, _ := os.ReadFile(report)
	if code == 0 || string(buf) != "old" {
		t.Error("previous attempt evidence not protected")
	}
}
