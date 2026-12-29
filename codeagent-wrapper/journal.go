package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// The scheduler owns the file. Workers never receive a callback which can
// change another task's state. A retry gets a fresh file, even after failure.
var runName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
var loggedModel = regexp.MustCompile(`^[a-zA-Z0-9_./:+-]{1,128}$`)

type runEvent struct {
	FilesScanned     int       `json:"filesScanned,omitempty"`
	Kind             string    `json:"kind,omitempty"`
	Schema           int       `json:"schema"`
	RunID            string    `json:"runId"`
	Attempt          int       `json:"attempt"`
	MessageID        string    `json:"messageId"`
	Event            string    `json:"event"`
	At               time.Time `json:"at"`
	TaskID           string    `json:"taskId,omitempty"`
	AttemptID        string    `json:"attemptId,omitempty"`
	WorkerID         string    `json:"workerId,omitempty"`
	Backend          string    `json:"backend,omitempty"`
	Model            string    `json:"model,omitempty"`
	Role             string    `json:"role,omitempty"`
	Access           string    `json:"access,omitempty"`
	Risk             string    `json:"risk,omitempty"`
	ScopeDigest      string    `json:"scopeDigest,omitempty"`
	Worktree         string    `json:"worktree,omitempty"`
	Dependencies     []string  `json:"dependencies,omitempty"`
	RequiresVerified []string  `json:"requiresVerified,omitempty"`
	After            []string  `json:"after,omitempty"`
	Reason           string    `json:"reason,omitempty"`
	ExitCode         *int      `json:"exitCode,omitempty"`
	DurationMS       *int64    `json:"durationMs,omitempty"`
	Verification     string    `json:"verification,omitempty"`
	InputRevision    string    `json:"inputRevision,omitempty"`
	EvidenceDigest   string    `json:"evidenceDigest,omitempty"`
	Evidence         string    `json:"evidence,omitempty"`
	Passed           int       `json:"passed,omitempty"`
	Failed           int       `json:"failed,omitempty"`
}

type runJournal struct {
	file         *os.File
	id           string
	attempt, seq int
	starts       map[string]time.Time
	err          error
}

func journalFile(dir string, n int) string {
	return filepath.Join(dir, fmt.Sprintf("%06d.jsonl", n))
}

func previousClosed(dir, id string, attempt int) bool {
	f, err := openRegular(dir, filepath.Base(journalFile(dir, attempt)))
	if err != nil {
		return false
	}
	defer f.Close()
	// A killed writer can leave a valid JSON object without its terminating
	// newline. Treat it as partial, just as the read-only CLI does.
	st, err := f.Stat()
	var end [1]byte
	if err != nil || st.Size() == 0 {
		return false
	}
	if _, err := f.ReadAt(end[:], st.Size()-1); err != nil || end[0] != '\n' {
		return false
	}
	scan := bufio.NewScanner(f)
	scan.Buffer(nil, 1024*1024)
	states, owners := map[string]string{}, map[string]string{}
	closed := false
	seq := 0
	for scan.Scan() {
		var e runEvent
		seq++
		if closed || json.Unmarshal(scan.Bytes(), &e) != nil || e.Schema != 1 || e.RunID != id || e.Attempt != attempt ||
			e.MessageID != fmt.Sprintf("%d:%d", attempt, seq) {
			return false
		}
		if seq == 1 {
			if e.Event != "opened" {
				return false
			}
			continue
		}
		if e.Event == "closed" {
			closed = true
			continue
		}
		if !runName.MatchString(e.TaskID) || !runName.MatchString(e.Backend) ||
			e.AttemptID != fmt.Sprintf("%s-%02d", e.TaskID, attempt) || e.WorkerID != e.Backend+":"+e.AttemptID {
			return false
		}
		state := states[e.TaskID]
		if state != "" && owners[e.TaskID] != e.WorkerID {
			return false
		}
		switch {
		case state == "" && e.Event == "planned":
			owners[e.TaskID] = e.WorkerID
		case state == "planned" && (e.Event == "started" || e.Event == "blocked"):
		case state == "started" && (e.Event == "completed" || e.Event == "failed"):
		case state == "completed" && e.Event == "invalidated":
		default:
			return false
		}
		states[e.TaskID] = e.Event
	}
	for _, state := range states {
		if state == "planned" || state == "started" {
			return false
		}
	}
	return scan.Err() == nil && closed && len(states) > 0
}

func openRun(dir, id string, attempt int, tasks []TaskSpec) (*runJournal, error) {
	if !runName.MatchString(id) || !filepath.IsLocal(id) || attempt < 1 || attempt > 999999 {
		return nil, fmt.Errorf("invalid run id or attempt")
	}
	for _, t := range tasks {
		if !runName.MatchString(t.ID) {
			return nil, fmt.Errorf("tracked task ids must use 1–64 letters, digits, _ or - and start with a letter or digit")
		}
	}
	if dir == "" {
		dir = "."
	}
	raw, err := gitOutput(dir, "rev-parse", "--absolute-git-dir")
	if err != nil {
		return nil, fmt.Errorf("tracked runs require a Git worktree: %w", err)
	}
	root := strings.TrimRight(raw, "\r\n")
	if !filepath.IsAbs(root) {
		return nil, fmt.Errorf("unknown worktree directory")
	}
	for _, part := range []string{"ccg", "runs", id} {
		root = filepath.Join(root, part)
		if err := os.Mkdir(root, 0700); err != nil && !os.IsExist(err) {
			return nil, err
		}
		info, err := os.Lstat(root)
		if err != nil || !info.IsDir() {
			return nil, fmt.Errorf("invalid journal directory")
		}
	}
	if attempt > 1 && !previousClosed(root, id, attempt-1) {
		return nil, fmt.Errorf("previous attempt missing or unfinished; check the worker and worktree before any new dispatch")
	}
	file, err := os.OpenFile(journalFile(root, attempt), os.O_CREATE|os.O_EXCL|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		return nil, fmt.Errorf("cannot claim run %s attempt %d (check status --tasks): %w", id, attempt, err)
	}
	j := &runJournal{file: file, id: id, attempt: attempt, starts: map[string]time.Time{}}
	j.record(runEvent{Event: "opened"})
	if j.err != nil {
		file.Close()
		return nil, j.err
	}
	return j, nil
}

func (j *runJournal) record(e runEvent) {
	if j == nil || j.err != nil {
		return
	}
	j.seq++
	e.Schema, e.RunID, e.Attempt, e.At = 1, j.id, j.attempt, time.Now().UTC()
	e.MessageID = fmt.Sprintf("%d:%d", j.attempt, j.seq)
	if e.TaskID != "" {
		e.AttemptID = fmt.Sprintf("%s-%02d", e.TaskID, j.attempt)
		e.WorkerID = e.Backend + ":" + e.AttemptID
	}
	if err := json.NewEncoder(j.file).Encode(e); err != nil {
		j.err = err
		return
	}
	// Make dispatch claims durable before starting their processes.
	if e.Event != "planned" {
		j.err = j.file.Sync()
	}
}

// A known preflight failure has no running workers. Close it with
// explicit blocked receipts so a corrected attempt can be requested.
// Unexpected termination still leaves an unfinished journal.
func (j *runJournal) setupFailed(tasks []TaskSpec) error {
	if j == nil {
		return nil
	}
	for _, t := range tasks {
		j.plan(t)
		j.record(runEvent{Event: "blocked", TaskID: t.ID, Backend: t.Backend, Reason: "worktree preparation failed"})
	}
	return j.close()
}

func (j *runJournal) close() error {
	if j == nil {
		return nil
	}
	j.record(runEvent{Event: "closed"})
	err := j.file.Close()
	j.file = nil
	if j.err != nil {
		return j.err
	}
	return err
}

func roleName(text string) string {
	if isReviewTask(text) {
		return "reviewer"
	}
	for _, m := range roleFileLineRe.FindAllStringSubmatch(text, -1) {
		raw := strings.ToLower(path.Base(strings.ReplaceAll(strings.TrimSpace(m[1]), "\\", "/")))
		switch raw {
		case "architect.md", "analyzer.md", "builder.md", "debugger.md", "tester.md", "optimizer.md", "frontend.md":
			return strings.TrimSuffix(raw, ".md")
		}
	}
	return "worker"
}

func (j *runJournal) plan(t TaskSpec) {
	if j == nil {
		return
	}
	dir, err := filepath.Abs(t.WorkDir)
	if err != nil {
		j.err = err
		return
	}
	model := t.Model
	if !loggedModel.MatchString(model) {
		model = "backend-default"
	}
	j.record(runEvent{Event: "planned", TaskID: t.ID, Backend: t.Backend, Model: model, Role: t.Role,
		Access: t.Access, Risk: t.Risk, ScopeDigest: fmt.Sprintf("%x", sha256.Sum256([]byte(t.Task))),
		Worktree: dir, Dependencies: t.Dependencies, RequiresVerified: t.RequiresVerified, After: t.After})
}

func (j *runJournal) start(t TaskSpec) bool {
	if j == nil {
		return true
	}
	j.record(runEvent{Event: "started", TaskID: t.ID, Backend: t.Backend})
	if j.err != nil {
		return false
	}
	j.starts[t.ID] = time.Now()
	return true
}

func (j *runJournal) result(t TaskSpec, r TaskResult) {
	if j == nil {
		return
	}
	e := runEvent{TaskID: t.ID, Backend: t.Backend, Verification: r.Verification, InputRevision: r.InputRevision,
		EvidenceDigest: r.EvidenceDigest, FilesScanned: r.FilesScanned, Kind: t.VerificationKind, Passed: r.TestsPassed, Failed: r.TestsFailed}
	if r.EvidencePath != "" {
		e.Evidence = t.Verification
	}
	if at, ok := j.starts[t.ID]; ok {
		ms := time.Since(at).Milliseconds()
		e.DurationMS, e.ExitCode = &ms, &r.ExitCode
		e.Event = "completed"
		if r.ExitCode != 0 || r.Error != "" {
			e.Event, e.Reason = "failed", "worker or scope check failed"
			if strings.HasPrefix(r.Error, "changed outside writes:") {
				e.Reason = "changed outside writes"
			}
		}
	} else {
		e.Event, e.Reason = "blocked", "dispatch cancelled"
		// Only scheduler-generated reasons may be persisted, never stderr,
		// session tokens, model output, prompts or command-line arguments.
		if strings.HasPrefix(r.Error, "waiting for verification: ") || strings.HasPrefix(r.Error, "skipped due to failed dependencies: ") {
			e.Reason = r.Error
		}
	}
	j.record(e)
}
