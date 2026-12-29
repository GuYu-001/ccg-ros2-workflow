package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// Paths in a plan are literal, relative to the worker's root. Neither a
// symlink nor a parent-directory component may select evidence outside it.
func checkRelative(name string) error {
	if name == "." || !filepath.IsLocal(name) || filepath.ToSlash(filepath.Clean(name)) != name || strings.ContainsAny(name, "\\:\x00*?[]") || strings.EqualFold(strings.Split(name, "/")[0], ".git") {
		return fmt.Errorf("expected a relative file path, got %q", name)
	}
	return nil
}

func localFile(dir, name string) (string, error) {
	if err := checkRelative(name); err != nil {
		return "", err
	}
	current := dir
	for _, part := range strings.Split(name, "/") {
		current = filepath.Join(current, part)
		st, err := os.Lstat(current)
		if err != nil && !os.IsNotExist(err) {
			return "", err
		}
		if err == nil && st.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("symlink in path %q", name)
		}
	}
	return current, nil
}

func openRegular(dir, name string) (*os.File, error) {
	full, err := localFile(dir, name)
	if err != nil {
		return nil, err
	}
	st, err := os.Lstat(full)
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", name)
	}
	f, err := os.Open(full)
	if err != nil {
		return nil, err
	}
	after, err := f.Stat()
	if err != nil || !os.SameFile(st, after) {
		f.Close()
		return nil, fmt.Errorf("file changed while opening %s", name)
	}
	return f, nil
}

// Hash the actual bytes, including untracked configuration. A Git commit
// alone is insufficient in a dirty tree.
func inputRevision(task TaskSpec) (string, error) {
	h := sha256.New()
	if _, err := os.Lstat(filepath.Join(task.WorkDir, ".git")); err == nil {
		base, err := gitOutput(task.WorkDir, "rev-parse", "--verify", "HEAD")
		if err != nil {
			return "", err
		}
		fmt.Fprintf(h, "HEAD:%s\n", strings.TrimSpace(base))
	}
	names := slices.Clone(task.Inputs)
	slices.Sort(names)
	for _, name := range names {
		f, err := openRegular(task.WorkDir, name)
		if err != nil {
			return "", err
		}
		item := sha256.New()
		_, err = io.Copy(item, f)
		f.Close()
		if err != nil {
			return "", err
		}
		fmt.Fprintf(h, "%d:%s:%x\n", len(name), name, item.Sum(nil))
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

type checkCounts struct {
	passed, failed, scanned int
	status                  string
}

// encoding/json by itself permits duplicate names, case aliases and null
// for counters. Reject ambiguous top-level fields before decoding.
func unambiguousReport(data []byte, allowed ...string) bool {
	d := json.NewDecoder(bytes.NewReader(data))
	if first, err := d.Token(); err != nil || first != json.Delim('{') {
		return false
	}
	seen := map[string]bool{}
	for d.More() {
		key, err := d.Token()
		name, ok := key.(string)
		if err != nil || !ok || seen[strings.ToLower(name)] || (len(allowed) > 0 && !slices.Contains(allowed, name)) {
			return false
		}
		seen[strings.ToLower(name)] = true
		var value json.RawMessage
		if d.Decode(&value) != nil {
			return false
		}
		switch strings.ToLower(name) {
		case "status", "total", "errors", "failed", "skipped", "files_scanned", "files_considered", "error_count", "read_errors", "skipped_symlinks":
			if bytes.Equal(value, []byte("null")) {
				return false
			}
		}
	}
	// The full struct unmarshal below validates the closing brace and EOF.
	return true
}

func readQualityCounts(t TaskSpec, data []byte) checkCounts {
	var q struct {
		Version    int            `json:"report_version"`
		Status     string         `json:"status"`
		Passed     *bool          `json:"passed"`
		Considered int            `json:"files_considered"`
		Scanned    int            `json:"files_scanned"`
		Files      []string       `json:"checked_files"`
		Skipped    map[string]int `json:"skipped_by_extension"`
		Symlinks   *int           `json:"skipped_symlinks"`
		ReadErrors *int           `json:"read_errors"`
		Errors     *int           `json:"error_count"`
	}
	invalid := checkCounts{status: "invalid"}
	if !unambiguousReport(data) || json.Unmarshal(data, &q) != nil || q.Version != 2 {
		return invalid
	}
	switch q.Status {
	case "not_applicable", "partial", "failed", "error":
		return checkCounts{status: q.Status}
	case "passed":
	default:
		return invalid
	}
	if q.Passed == nil || !*q.Passed || q.ReadErrors == nil || *q.ReadErrors != 0 || q.Errors == nil || *q.Errors != 0 ||
		q.Symlinks == nil || *q.Symlinks != 0 || q.Skipped == nil || len(q.Skipped) != 0 ||
		q.Scanned < 1 || q.Scanned != q.Considered || len(q.Files) != q.Scanned {
		return invalid
	}
	files := map[string]bool{}
	for _, file := range q.Files {
		if !filepath.IsAbs(file) {
			return invalid
		}
		name, err := filepath.EvalSymlinks(file)
		if err != nil || files[pathKey(name)] {
			return invalid
		}
		files[pathKey(name)] = true
	}
	for _, input := range t.Inputs {
		if !files[pathKey(filepath.Join(t.WorkDir, input))] {
			return checkCounts{status: "partial"}
		}
	}
	return checkCounts{status: "passed", scanned: q.Scanned}
}

func readJSONCounts(data []byte) checkCounts {
	var r struct {
		Status  string `json:"status"`
		Passed  *int   `json:"passed"`
		Failed  *int   `json:"failed"`
		Errors  int    `json:"errors"`
		Skipped int    `json:"skipped"`
		Total   *int   `json:"total"`
	}
	invalid := checkCounts{status: "invalid"}
	// This is a small normalized test summary. A second tool's counters
	// (e.g. "failures" beside "failed") must not disappear during decoding.
	if !unambiguousReport(data, "status", "passed", "failed", "errors", "skipped", "total") || json.Unmarshal(data, &r) != nil {
		return invalid
	}
	switch r.Status {
	case "blocked", "skipped", "not_applicable", "stale", "error":
		return checkCounts{status: r.Status}
	case "passed", "failed":
	default:
		return invalid
	}
	if r.Passed == nil || r.Failed == nil {
		return invalid
	}
	for _, n := range []int{*r.Passed, *r.Failed, r.Errors, r.Skipped} {
		if n < 0 || n > 100000000 {
			return invalid
		}
	}
	count := checkCounts{passed: *r.Passed, failed: *r.Failed + r.Errors, status: r.Status}
	switch {
	case count.failed > 0:
		count.status = "failed"
	case r.Total != nil && *r.Total != count.passed+count.failed+r.Skipped:
		return invalid
	case r.Skipped > 0:
		count.status = "skipped"
	case count.passed == 0:
		count.status = "empty"
	}
	return count
}

// Some JUnit producers encode outcomes in status/result attributes
// instead of a child element. Unknown or incomplete outcomes fail closed.
func junitOutcome(attrs []xml.Attr) (failed, skipped, valid bool) {
	seen := map[string]bool{}
	for _, a := range attrs {
		key := strings.ToLower(a.Name.Local)
		switch key {
		case "tests", "failures", "errors", "skipped", "disabled", "status", "result":
			if seen[key] {
				return false, false, false
			}
			seen[key] = true
		}
		if key != "status" && key != "result" {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(a.Value)) {
		case "run", "completed", "passed", "pass", "success", "successful", "ok":
		case "failed", "fail", "failure", "error", "errored", "timeout", "aborted", "crashed":
			failed = true
		case "skipped", "skip", "notrun", "not-run", "disabled", "suppressed", "ignored":
			skipped = true
		default:
			return false, false, false
		}
	}
	return failed, skipped, true
}

// Count actual cases rather than trusting an aggregate "tests" attribute.
// Do not add nested suite totals twice. A truncated/non-JUnit file fails closed.
func readJUnitCounts(data []byte) checkCounts {
	invalid := checkCounts{status: "invalid"}
	dec := xml.NewDecoder(bytes.NewReader(data))
	type suite struct{ depth, start, expected int }
	var suites []suite
	depth, caseDepth, cases := 0, 0, 0
	seen, failed, skipped, declaredFailure, declaredSkip := false, false, false, false, false
	r := checkCounts{status: "passed"}
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return invalid
		}
		switch v := tok.(type) {
		case xml.StartElement:
			depth++
			if depth == 1 {
				if seen || (v.Name.Local != "testsuite" && v.Name.Local != "testsuites") {
					return invalid
				}
				seen = true
			}
			switch v.Name.Local {
			case "testsuite", "testsuites":
				if caseDepth != 0 || depth != len(suites)+1 {
					return invalid
				}
				bad, skip, valid := junitOutcome(v.Attr)
				if !valid {
					return invalid
				}
				declaredFailure, declaredSkip = declaredFailure || bad, declaredSkip || skip
				s := suite{depth, cases, -1}
				for _, a := range v.Attr {
					key := strings.ToLower(a.Name.Local)
					switch key {
					case "tests", "failures", "errors", "skipped", "disabled":
						n, err := strconv.Atoi(a.Value)
						if err != nil || n < 0 {
							return invalid
						}
						switch key {
						case "tests":
							s.expected = n
						case "skipped", "disabled":
							declaredSkip = declaredSkip || n > 0
						default:
							declaredFailure = declaredFailure || n > 0
						}
					}
				}
				suites = append(suites, s)
			case "testcase":
				if caseDepth != 0 || len(suites) == 0 || depth != suites[len(suites)-1].depth+1 {
					return invalid
				}
				caseDepth = depth
				var valid bool
				failed, skipped, valid = junitOutcome(v.Attr)
				if !valid {
					return invalid
				}
				declaredFailure, declaredSkip = declaredFailure || failed, declaredSkip || skipped
			case "error", "failure":
				declaredFailure = true
				failed = true
			case "skipped":
				declaredSkip = true
				skipped = true
			}
		case xml.EndElement:
			if depth == caseDepth {
				cases++
				if failed {
					r.failed++
				} else if !skipped {
					r.passed++
				}
				caseDepth = 0
			}
			if len(suites) > 0 && suites[len(suites)-1].depth == depth {
				s := suites[len(suites)-1]
				if s.expected >= 0 && s.expected != cases-s.start {
					return invalid
				}
				suites = suites[:len(suites)-1]
			}
			depth--
		case xml.CharData:
			if depth == 0 && len(bytes.TrimSpace(v)) > 0 {
				return invalid
			}
		}
	}
	if !seen || depth != 0 {
		return invalid
	}
	switch {
	case declaredFailure:
		r.status = "failed"
	case declaredSkip || cases > r.passed:
		r.status = "skipped"
	case cases == 0:
		r.status = "empty"
	}
	return r
}

func readEvidence(t TaskSpec) (checkCounts, string) {
	f, err := openRegular(t.WorkDir, t.Verification)
	if err != nil {
		if os.IsNotExist(err) {
			return checkCounts{status: "missing"}, ""
		}
		return checkCounts{status: "invalid"}, ""
	}
	defer f.Close()
	const maxReport = 16 << 20
	data, err := io.ReadAll(io.LimitReader(f, maxReport+1))
	if err != nil || len(data) > maxReport {
		return checkCounts{status: "invalid"}, ""
	}
	digest := fmt.Sprintf("%x", sha256.Sum256(data))
	if t.VerificationKind == "quality" {
		return readQualityCounts(t, data), digest
	}
	var count checkCounts
	if filepath.Ext(t.Verification) == ".xml" {
		count = readJUnitCounts(data)
	} else {
		count = readJSONCounts(data)
	}
	if count.status == "passed" && count.passed < t.MinTests {
		count.status = "insufficient"
	}
	return count, digest
}

// Only a standalone test summary may flag an old unstructured result.
// Narrative text, positive or negative, can never satisfy a verified edge.
var testSummaryLine = regexp.MustCompile(`(?i)^\s*(?:tests?:\s*)?\d+\s+(?:passed|failed)(?:\s*,\s*\d+\s+(?:passed|failed|skipped|total))*(?:\s+in\s+[\d.]+s)?\s*$`)

func runCheckedTask(t TaskSpec, timeout int) TaskResult {
	if len(t.ReviewInputs) > 0 {
		t.Inputs, t.ReviewInputs = t.ReviewInputs, nil
		before, err := inputRevision(t)
		if err != nil {
			return TaskResult{TaskID: t.ID, ExitCode: 1, Error: err.Error(), Verification: "blocked"}
		}
		r := runCheckedTask(t, timeout)
		r.InputRevision = before
		if after, err := inputRevision(t); err != nil || before != after {
			r.Verification = "stale"
		}
		return r
	}
	if t.Verification == "" {
		r := runCodexTaskFn(t, timeout)
		for _, line := range strings.Split(r.Message, "\n") {
			if !testSummaryLine.MatchString(line) {
				continue
			}
			r.TestsPassed, r.TestsFailed = extractTestResultsFromLines([]string{line})
			if r.TestsFailed > 0 {
				r.Verification = "unverified"
				break
			}
		}
		return r
	}
	input, err := inputRevision(t)
	if err != nil {
		return TaskResult{TaskID: t.ID, ExitCode: 1, Error: err.Error(), Verification: "blocked"}
	}
	path, err := localFile(t.WorkDir, t.Verification)
	if err != nil {
		return TaskResult{TaskID: t.ID, ExitCode: 1, Error: err.Error(), Verification: "invalid"}
	}
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		return TaskResult{TaskID: t.ID, ExitCode: 1, Error: "verification path is stale or inaccessible; select a new report name", Verification: "stale", InputRevision: input, EvidencePath: path}
	}
	r := runCodexTaskFn(t, timeout)
	r.InputRevision, r.EvidencePath = input, path
	report, digest := readEvidence(t)
	r.Verification, r.EvidenceDigest = report.status, digest
	r.TestsPassed, r.TestsFailed, r.FilesScanned = report.passed, report.failed, report.scanned
	if rev, err := inputRevision(t); err != nil || rev != input {
		r.Verification = "stale"
	}
	if r.ExitCode != 0 || r.Error != "" {
		r.Verification = "blocked"
	}
	return r
}

func (r TaskResult) blocked() bool {
	return r.ExitCode != 0 || r.Error != "" || r.Verification != "" && r.Verification != "passed"
}

// A later worker can change already verified inputs or the report itself.
// Recheck before consuming the result and once more when returning the batch.
func recheckResult(t TaskSpec, r TaskResult, journal *runJournal) TaskResult {
	if r.blocked() {
		return r
	}
	if len(t.ReviewInputs) > 0 {
		t.Inputs = t.ReviewInputs
	} else if r.Verification != "passed" {
		return r
	}
	rev, err := inputRevision(t)
	current := err == nil && rev == r.InputRevision
	if current && t.Verification != "" {
		report, digest := readEvidence(t)
		current = report.status == "passed" && digest != "" && digest == r.EvidenceDigest
	}
	if !current {
		r.Verification = "stale"
		journal.record(runEvent{Event: "invalidated", TaskID: t.ID, Backend: t.Backend, Verification: "stale", Reason: "input or evidence changed"})
	}
	return r
}

// An after: edge permits diagnostics once the worker has returned. A
// requires_verified: edge never accepts prose, a missing report or stale bytes.
func checkPrerequisites(task TaskSpec, tasks map[string]TaskSpec, done map[string]TaskResult, journal *runJournal) string {
	for _, dep := range task.Dependencies {
		prev := done[dep]
		if prev.ExitCode != 0 || prev.Error != "" {
			return "skipped due to failed dependencies: " + dep
		}
		if slices.Contains(task.After, dep) {
			continue
		}
		prev = recheckResult(tasks[dep], prev, journal)
		done[dep] = prev
		if prev.blocked() || slices.Contains(task.RequiresVerified, dep) && prev.Verification != "passed" {
			status := prev.Verification
			if status == "" {
				status = "unverified"
			}
			return fmt.Sprintf("waiting for verification: %s (%s)", dep, status)
		}
	}
	return ""
}

func appendEvidence(out *strings.Builder, r TaskResult) {
	if r.Worktree != "" {
		fmt.Fprintf(out, "Worktree: %s\n", sanitizeOutput(r.Worktree))
	}
	if r.Verification == "" {
		return
	}
	if r.FilesScanned > 0 {
		fmt.Fprintf(out, "Verification: %s (%d files checked)\n", r.Verification, r.FilesScanned)
	} else {
		fmt.Fprintf(out, "Verification: %s (%d passed, %d failed)\n", r.Verification, r.TestsPassed, r.TestsFailed)
	}
	if r.EvidencePath != "" {
		fmt.Fprintf(out, "Evidence: %s\nInput revision: %s\n", sanitizeOutput(r.EvidencePath), r.InputRevision)
	}
}
