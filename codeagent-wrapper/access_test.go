package main

import (
	"context"
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"
)

func TestDefaultAccessAllBackends(t *testing.T) {
	t.Setenv("CODEX_REQUIRE_APPROVAL", "false")
	t.Setenv("CODEAGENT_SKIP_PERMISSIONS", "true")
	for name, backend := range backendRegistry {
		for _, mode := range []string{"new", "resume"} {
			cfg := &Config{Backend: name, Mode: mode, SessionID: "s", WorkDir: ".", SkipPermissions: true}
			args := backend.BuildArgs(cfg, "inspect")
			for _, unsafe := range []string{"--dangerously-bypass-approvals-and-sandbox", "--dangerously-skip-permissions", "--always-approve", "-y", "--yolo", "--setting-sources"} {
				if slices.Contains(args, unsafe) {
					t.Errorf("%s %s forwarded %s", name, mode, unsafe)
				}
			}
		}
	}
}

func TestExplicitAccessPolicy(t *testing.T) {
	saved := os.Args
	defer func() { os.Args = saved }()
	for _, tc := range []struct{ backend, profile, want string }{
		{"codex", "read-only", "--sandbox read-only"},
		{"claude", "read-only", "--tools Read,Glob,Grep"},
		{"codex", "workspace-write", "--sandbox workspace-write"},
		{"antigravity", "read-only", ""},
		{"claude", "workspace-write", ""},
		{"codex", "unrestricted", ""},
	} {
		os.Args = []string{"wrapper", "--access=" + tc.profile, "--backend", tc.backend, "check"}
		cfg, err := parseArgs()
		if tc.want == "" {
			if err == nil {
				t.Errorf("%s accepted unsupported %s", tc.backend, tc.profile)
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		backend, _ := selectBackend(tc.backend)
		args := strings.Join(backend.BuildArgs(cfg, cfg.Task), " ")
		if cfg.Task != "check" || !strings.Contains(args, tc.want) {
			t.Errorf("wrong task or permissions: %s", args)
		}
	}
}

func TestParallelAccessBeforeDispatch(t *testing.T) {
	defer resetTestHooks()
	prev := os.Args
	defer func() { os.Args = prev }()
	os.Args = []string{"wrapper", "--parallel", "--lite"}
	t.Setenv("CODEAGENT_MAX_PARALLEL_WORKERS", "1")
	cleanupLogsFn = func() (CleanupStats, error) { return CleanupStats{}, nil }
	called := 0
	runCodexTaskFn = func(ts TaskSpec, _ int) TaskResult {
		called++
		return TaskResult{TaskID: ts.ID, Message: "done"}
	}
	for _, meta := range []string{"access: arbitrary", "access: read-only\nbackend: kimi", "access: read-only\naccess: host"} {
		stdinReader = strings.NewReader("---TASK---\nid: valid\n---CONTENT---\nx\n---TASK---\nid: invalid\n" + meta + "\n---CONTENT---\ny")
		if run() == 0 || called != 0 {
			t.Fatalf("invalid policy %q started tasks", meta)
		}
	}
}

func TestRoleAccessDoesNotFallBackToHost(t *testing.T) {
	for _, name := range []string{"gemini", "kimi", "grok", "opencode", "agy"} {
		for _, access := range []string{"", "host", "read-only"} {
			if value, err := resolveAccess(name, access, true, false); err == nil {
				t.Errorf("implicit review downgrade %s -> %s", name, value)
			}
		}
	}
	if value, err := resolveAccess("agy", "plan", true, false); err != nil || value != "plan" {
		t.Error("explicit advisory plan should be available")
	}
	for _, name := range []string{"codex", "claude"} {
		if value, err := resolveAccess(name, "host", true, false); err != nil || value != "read-only" {
			t.Errorf("review must be read-only on %s", name)
		}
	}
}

func TestPolicyProbeUsesPermissionResolverWithoutLaunchingWorkers(t *testing.T) {
	old := os.Args
	newCommandRunner = func(context.Context, string, ...string) commandRunner {
		t.Fatal("policy probe started a CLI")
		return nil
	}
	defer func() { os.Args = old; resetTestHooks() }()
	runCodexTaskFn = func(tk TaskSpec, _ int) TaskResult { t.Error("probe launched a worker"); return TaskResult{} }
	os.Args = []string{"codeagent-wrapper", "--access-policy"}
	var result struct {
		Version  string              `json:"version"`
		Default  string              `json:"default"`
		Backends map[string][]string `json:"backends"`
	}
	var code int
	data := captureStdout(t, func() { code = run() })
	if code != 0 || json.Unmarshal([]byte(data), &result) != nil || result.Version != version || result.Default != "host" {
		t.Fatalf("bad policy report: %d %s", code, data)
	}
	for name := range backendRegistry {
		if name == "agy" {
			continue
		}
		for _, policy := range []string{"host", "read-only", "workspace-write", "plan"} {
			_, err := resolveAccess(name, policy, false, false)
			if slices.Contains(result.Backends[name], policy) != (err == nil) {
				t.Errorf("incorrect %s %s", name, policy)
			}
		}
	}
}

func TestGuardedBatchNeedsReadableRoles(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"missing", "empty", "directory"} {
		path := dir + "/" + name + "/reviewer.md"
		if err := os.MkdirAll(dir+"/"+name, 0700); err != nil {
			t.Fatal(err)
		}
		if name == "empty" {
			putFixture(t, path, " \n")
		}
		if name == "directory" {
			if err := os.Mkdir(path, 0700); err != nil {
				t.Fatal(err)
			}
		}
		code, _ := runBatchFixture(t, "id: R\n---CONTENT---\nROLE_FILE: "+path+"\ncheck", func(ts TaskSpec, _ int) TaskResult {
			t.Error("started a worker without its requested role: " + name)
			return TaskResult{TaskID: ts.ID}
		}, "--guard-writes")
		if code == 0 {
			t.Error("missing role accepted: " + name)
		}
	}
}
