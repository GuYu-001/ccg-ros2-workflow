package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// Config holds CLI configuration
type Config struct {
	Access             string
	Mode               string // "new" or "resume"
	Task               string
	SessionID          string
	WorkDir            string
	ExplicitStdin      bool
	Timeout            int
	Backend            string
	SkipPermissions    bool
	MaxParallelWorkers int
	GeminiModel        string       // Gemini model name (empty = use default)
	GrokModel          string       // Grok model name (empty = use default)
	KimiModel          string       // Kimi model alias (empty = use default)
	OpencodeModel      string       // Opencode model as provider/model (empty = use default)
	ModelOpts          ModelOptions // --model / --effort / --review-effort as given
	Model              string       // Resolved model for Backend (empty = CLI default)
	Effort             string       // Resolved, validated reasoning effort for Backend
	Progress           bool         // Emit compact progress lines to stderr
	WithMCP            bool         // Let the sub-agent load Claude's MCP servers (slow; off by default)
}

// ParallelConfig defines the JSON schema for parallel execution
type ParallelConfig struct {
	Tasks         []TaskSpec `json:"tasks"`
	GlobalBackend string     `json:"backend,omitempty"`
}

// TaskSpec describes an individual task entry in the parallel config
type TaskSpec struct {
	MinTests         int      `json:"min_tests,omitempty"`
	VerificationKind string   `json:"verification_kind,omitempty"`
	Role             string   `json:"-"`
	Risk             string   `json:"risk,omitempty"`
	ReviewInputs     []string `json:"review_inputs,omitempty"`
	Resources        []string `json:"resources,omitempty"`
	Worktree         string   `json:"worktree,omitempty"`
	Writes           []string `json:"writes,omitempty"`
	Verification     string   `json:"verification,omitempty"`
	Inputs           []string `json:"inputs,omitempty"`
	RequiresVerified []string `json:"requires_verified,omitempty"`
	After            []string `json:"after,omitempty"`
	Access           string   `json:"access,omitempty"`
	ID               string   `json:"id"`
	Task             string   `json:"task"`
	WorkDir          string   `json:"workdir,omitempty"`
	Dependencies     []string `json:"dependencies,omitempty"`
	SessionID        string   `json:"session_id,omitempty"`
	Backend          string   `json:"backend,omitempty"`
	Progress         bool     `json:"-"`
	Mode             string   `json:"-"`
	UseStdin         bool     `json:"-"`
	GeminiModel      string   `json:"-"`
	GrokModel        string   `json:"-"`
	KimiModel        string   `json:"-"`
	OpencodeModel    string   `json:"-"`
	// Model / Effort: resolved values for this task's backend. In parallel
	// configs they can also come from per-task `model:` / `effort:` lines.
	Model   string          `json:"-"`
	Effort  string          `json:"-"`
	WithMCP bool            `json:"-"`
	Context context.Context `json:"-"`
}

// TaskResult captures the execution outcome of a task
type TaskResult struct {
	FilesScanned   int    `json:"files_scanned,omitempty"`
	Worktree       string `json:"worktree,omitempty"`
	Verification   string `json:"verification,omitempty"`
	InputRevision  string `json:"input_revision,omitempty"`
	EvidenceDigest string `json:"evidence_digest,omitempty"`
	EvidencePath   string `json:"evidence_path,omitempty"`
	TaskID         string `json:"task_id"`
	ExitCode       int    `json:"exit_code"`
	Message        string `json:"message"`
	SessionID      string `json:"session_id"`
	Error          string `json:"error"`
	LogPath        string `json:"log_path"`
	// Structured report fields
	Coverage       string   `json:"coverage,omitempty"`        // extracted coverage percentage (e.g., "92%")
	CoverageNum    float64  `json:"coverage_num,omitempty"`    // numeric coverage for comparison
	CoverageTarget float64  `json:"coverage_target,omitempty"` // target coverage (default 90)
	FilesChanged   []string `json:"files_changed,omitempty"`   // list of changed files
	KeyOutput      string   `json:"key_output,omitempty"`      // brief summary of what was done
	TestsPassed    int      `json:"tests_passed,omitempty"`    // number of tests passed
	TestsFailed    int      `json:"tests_failed,omitempty"`    // number of tests failed
	sharedLog      bool
}

var backendRegistry = map[string]Backend{
	"codex":       CodexBackend{},
	"claude":      ClaudeBackend{},
	"gemini":      GeminiBackend{},
	"antigravity": AntigravityBackend{},
	"agy":         AntigravityBackend{},
	"grok":        GrokBackend{},
	"kimi":        KimiBackend{},
	"opencode":    OpencodeBackend{},
}

func selectBackend(name string) (Backend, error) {
	key := strings.ToLower(strings.TrimSpace(name))
	if key == "" {
		key = defaultBackendName
	}
	if backend, ok := backendRegistry[key]; ok {
		return backend, nil
	}
	return nil, fmt.Errorf("unsupported backend %q", name)
}

func envFlagEnabled(key string) bool {
	val, ok := os.LookupEnv(key)
	if !ok {
		return false
	}
	val = strings.TrimSpace(strings.ToLower(val))
	switch val {
	case "", "0", "false", "no", "off":
		return false
	default:
		return true
	}
}

func parseBoolFlag(val string, defaultValue bool) bool {
	val = strings.TrimSpace(strings.ToLower(val))
	switch val {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return defaultValue
	}
}

func parseParallelConfig(data []byte) (*ParallelConfig, error) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return nil, fmt.Errorf("parallel config is empty")
	}

	tasks := strings.Split(string(trimmed), "---TASK---")
	var cfg ParallelConfig
	seen := make(map[string]struct{})

	taskIndex := 0
	for _, taskBlock := range tasks {
		taskBlock = strings.TrimSpace(taskBlock)
		if taskBlock == "" {
			continue
		}
		taskIndex++

		parts := strings.SplitN(taskBlock, "---CONTENT---", 2)
		if len(parts) != 2 {
			return nil, fmt.Errorf("task block #%d missing ---CONTENT--- separator", taskIndex)
		}

		meta := strings.TrimSpace(parts[0])
		content := strings.TrimSpace(parts[1])

		task := TaskSpec{WorkDir: defaultWorkdir}
		fields := map[string]bool{}
		for _, line := range strings.Split(meta, "\n") {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			kv := strings.SplitN(line, ":", 2)
			if len(kv) != 2 {
				return nil, fmt.Errorf("task #%d: invalid metadata line", taskIndex)
			}
			key := strings.TrimSpace(kv[0])
			value := strings.TrimSpace(kv[1])

			if fields[key] || value == "" && key != "dependencies" {
				return nil, fmt.Errorf("task #%d: duplicate or empty %q", taskIndex, key)
			}
			fields[key] = true
			switch key {
			case "risk":
				if value != "low" && value != "medium" && value != "high" {
					return nil, fmt.Errorf("invalid risk level")
				}
				task.Risk = value
			case "worktree":
				task.Worktree = value
			case "min_tests":
				n, err := strconv.Atoi(value)
				if err != nil || n < 1 || n > 100000000 {
					return nil, fmt.Errorf("invalid min_tests")
				}
				task.MinTests = n
			case "verification_kind":
				if value != "quality" && value != "tests" {
					return nil, fmt.Errorf("unknown verification_kind")
				}
				task.VerificationKind = value
			case "verification":
				task.Verification = value
			case "access":
				task.Access = value
			case "id":
				task.ID = value
			case "workdir":
				task.WorkDir = value
			case "session_id":
				task.SessionID = value
				task.Mode = "resume"
			case "backend":
				task.Backend = value
			case "model":
				task.Model = value
			case "effort":
				task.Effort = value
			case "dependencies", "requires_verified", "after", "inputs", "writes", "resources", "review_inputs":
				if value == "" {
					continue
				}
				items := strings.Split(value, ",")
				for i, v := range items {
					items[i] = strings.TrimSpace(v)
					if items[i] == "" {
						return nil, fmt.Errorf("task #%d: empty %s value", taskIndex, key)
					}
				}
				switch key {
				case "dependencies":
					task.Dependencies = items
				case "requires_verified":
					task.RequiresVerified = items
				case "after":
					task.After = items
				case "resources":
					task.Resources = items
				case "writes":
					task.Writes = items
				case "review_inputs":
					task.ReviewInputs = items
				case "inputs":
					task.Inputs = items
				}
			default:
				return nil, fmt.Errorf("task #%d: unsupported field %q", taskIndex, key)
			}
		}
		task.Role = roleName(content)
		if len(task.ReviewInputs) > 0 {
			if task.Role != "reviewer" || len(task.Writes) > 0 || task.Verification != "" {
				return nil, fmt.Errorf("review_inputs requires a non-writing reviewer role")
			}
			for _, name := range task.ReviewInputs {
				if err := checkRelative(name); err != nil {
					return nil, err
				}
			}
		}
		if (task.Verification != "") != (len(task.Inputs) > 0) {
			return nil, fmt.Errorf("task %s: verification and inputs must be specified together", task.ID)
		}
		if task.Verification == "" && (task.MinTests > 0 || task.VerificationKind != "") {
			return nil, fmt.Errorf("verification source is required")
		}
		if task.VerificationKind == "quality" && (task.MinTests > 0 || filepath.Ext(task.Verification) != ".json") {
			return nil, fmt.Errorf("quality requires JSON without min_tests")
		}
		if task.Verification != "" {
			ext := filepath.Ext(task.Verification)
			if checkRelative(task.Verification) != nil || ext != ".json" && ext != ".xml" {
				return nil, fmt.Errorf("task %s: verification must be a relative JSON or JUnit XML file", task.ID)
			}
			for _, name := range task.Inputs {
				if checkRelative(name) != nil || strings.EqualFold(name, task.Verification) {
					return nil, fmt.Errorf("task %s: invalid input %q", task.ID, name)
				}
			}
		}
		for _, name := range task.RequiresVerified {
			if !slices.Contains(task.Dependencies, name) {
				task.Dependencies = append(task.Dependencies, name)
			}
		}
		for _, name := range task.After {
			if slices.Contains(task.Dependencies, name) {
				return nil, fmt.Errorf("task %s: conflicting dependency on %q", task.ID, name)
			}
			task.Dependencies = append(task.Dependencies, name)
		}

		if task.Mode == "" {
			task.Mode = "new"
		}

		if task.ID == "" {
			return nil, fmt.Errorf("task block #%d missing id field", taskIndex)
		}
		if content == "" {
			return nil, fmt.Errorf("task block #%d (%q) missing content", taskIndex, task.ID)
		}
		if task.Mode == "resume" && strings.TrimSpace(task.SessionID) == "" {
			return nil, fmt.Errorf("task block #%d (%q) has empty session_id", taskIndex, task.ID)
		}
		if _, exists := seen[task.ID]; exists {
			return nil, fmt.Errorf("task block #%d has duplicate id: %s", taskIndex, task.ID)
		}

		task.Task = content
		cfg.Tasks = append(cfg.Tasks, task)
		seen[task.ID] = struct{}{}
	}

	if len(cfg.Tasks) == 0 {
		return nil, fmt.Errorf("no tasks found")
	}

	return &cfg, nil
}

func parseArgs() (*Config, error) {
	args := os.Args[1:]
	if len(args) == 0 {
		return nil, fmt.Errorf("task required")
	}

	// Read environment variables (lowest precedence)
	geminiModel := strings.TrimSpace(os.Getenv("GEMINI_MODEL"))
	grokModel := strings.TrimSpace(os.Getenv("GROK_MODEL"))
	kimiModel := strings.TrimSpace(os.Getenv("KIMI_MODEL"))
	opencodeModel := strings.TrimSpace(os.Getenv("OPENCODE_MODEL"))
	withMCP := envFlagEnabled("CODEAGENT_WITH_MCP")

	backendName := defaultBackendName
	skipPermissions := envFlagEnabled("CODEAGENT_SKIP_PERMISSIONS")
	progress := false
	access := ""
	var modelOpts ModelOptions
	filtered := make([]string, 0, len(args))
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if kind, value, next, ok, err := matchModelFlag(args, i); ok {
			if err != nil {
				return nil, err
			}
			if err := modelOpts.Set(kind, value); err != nil {
				return nil, err
			}
			i = next
			continue
		}
		switch {
		case arg == "--access", strings.HasPrefix(arg, "--access="):
			if access != "" {
				return nil, fmt.Errorf("duplicate --access")
			}
			if arg == "--access" {
				i++
				if i >= len(args) {
					return nil, fmt.Errorf("missing --access value")
				}
				access = args[i]
			} else {
				access = strings.TrimPrefix(arg, "--access=")
			}
			if access == "" {
				return nil, fmt.Errorf("missing --access value")
			}
			continue
		case arg == "--lite", arg == "-L":
			liteMode = true
			continue
		case arg == "--backend":
			if i+1 >= len(args) {
				return nil, fmt.Errorf("--backend flag requires a value")
			}
			backendName = args[i+1]
			i++
			continue
		case strings.HasPrefix(arg, "--backend="):
			value := strings.TrimPrefix(arg, "--backend=")
			if value == "" {
				return nil, fmt.Errorf("--backend flag requires a value")
			}
			backendName = value
			continue
		case arg == "--gemini-model":
			if i+1 >= len(args) {
				return nil, fmt.Errorf("--gemini-model flag requires a non-empty model name")
			}
			value := strings.TrimSpace(args[i+1])
			if value == "" {
				return nil, fmt.Errorf("--gemini-model flag requires a non-empty model name")
			}
			geminiModel = value
			i++
			continue
		case strings.HasPrefix(arg, "--gemini-model="):
			value := strings.TrimSpace(strings.TrimPrefix(arg, "--gemini-model="))
			if value == "" {
				return nil, fmt.Errorf("--gemini-model flag requires a non-empty model name")
			}
			geminiModel = value
			continue
		case arg == "--grok-model":
			if i+1 >= len(args) {
				return nil, fmt.Errorf("--grok-model flag requires a non-empty model name")
			}
			value := strings.TrimSpace(args[i+1])
			if value == "" {
				return nil, fmt.Errorf("--grok-model flag requires a non-empty model name")
			}
			grokModel = value
			i++
			continue
		case arg == "--kimi-model":
			if i+1 >= len(args) {
				return nil, fmt.Errorf("--kimi-model flag requires a non-empty model name")
			}
			value := strings.TrimSpace(args[i+1])
			if value == "" {
				return nil, fmt.Errorf("--kimi-model flag requires a non-empty model name")
			}
			kimiModel = value
			i++
			continue
		case strings.HasPrefix(arg, "--kimi-model="):
			value := strings.TrimSpace(strings.TrimPrefix(arg, "--kimi-model="))
			if value == "" {
				return nil, fmt.Errorf("--kimi-model flag requires a non-empty model name")
			}
			kimiModel = value
			continue
		case arg == "--opencode-model":
			if i+1 >= len(args) {
				return nil, fmt.Errorf("--opencode-model flag requires a non-empty model name")
			}
			value := strings.TrimSpace(args[i+1])
			if value == "" {
				return nil, fmt.Errorf("--opencode-model flag requires a non-empty model name")
			}
			opencodeModel = value
			i++
			continue
		case strings.HasPrefix(arg, "--opencode-model="):
			value := strings.TrimSpace(strings.TrimPrefix(arg, "--opencode-model="))
			if value == "" {
				return nil, fmt.Errorf("--opencode-model flag requires a non-empty model name")
			}
			opencodeModel = value
			continue
		case arg == "--with-mcp":
			withMCP = true
			continue
		case strings.HasPrefix(arg, "--grok-model="):
			value := strings.TrimSpace(strings.TrimPrefix(arg, "--grok-model="))
			if value == "" {
				return nil, fmt.Errorf("--grok-model flag requires a non-empty model name")
			}
			grokModel = value
			continue
		case arg == "--skip-permissions", arg == "--dangerously-skip-permissions":
			skipPermissions = true
			continue
		case arg == "--progress":
			progress = true
			continue
		case strings.HasPrefix(arg, "--skip-permissions="):
			skipPermissions = parseBoolFlag(strings.TrimPrefix(arg, "--skip-permissions="), skipPermissions)
			continue
		case strings.HasPrefix(arg, "--dangerously-skip-permissions="):
			skipPermissions = parseBoolFlag(strings.TrimPrefix(arg, "--dangerously-skip-permissions="), skipPermissions)
			continue
		}
		filtered = append(filtered, arg)
	}

	if len(filtered) == 0 {
		return nil, fmt.Errorf("task required")
	}
	args = filtered

	cfg := &Config{WorkDir: defaultWorkdir, Backend: backendName, SkipPermissions: skipPermissions, GeminiModel: geminiModel, GrokModel: grokModel, KimiModel: kimiModel, OpencodeModel: opencodeModel, ModelOpts: modelOpts, Progress: progress, WithMCP: withMCP}
	cfg.MaxParallelWorkers = resolveMaxParallelWorkers()

	if args[0] == "resume" {
		if len(args) < 3 {
			return nil, fmt.Errorf("resume mode requires: resume <session_id> <task>")
		}
		cfg.Mode = "resume"
		cfg.SessionID = strings.TrimSpace(args[1])
		if cfg.SessionID == "" {
			return nil, fmt.Errorf("resume mode requires non-empty session_id")
		}
		cfg.Task = args[2]
		cfg.ExplicitStdin = (args[2] == "-")
		if len(args) > 3 {
			cfg.WorkDir = args[3]
		}
	} else {
		cfg.Mode = "new"
		cfg.Task = args[0]
		cfg.ExplicitStdin = (args[0] == "-")
		if len(args) > 1 {
			cfg.WorkDir = args[1]
		}
	}

	resolved, err := resolveAccess(cfg.Backend, access, isReadRole(cfg.Task), withMCP)
	if err != nil {
		return nil, err
	}
	cfg.Access = resolved
	return cfg, nil
}

const maxParallelWorkersLimit = 100

func resolveMaxParallelWorkers() int {
	raw := strings.TrimSpace(os.Getenv("CODEAGENT_MAX_PARALLEL_WORKERS"))
	if raw == "" {
		return 0
	}

	value, err := strconv.Atoi(raw)
	if err != nil || value < 0 {
		logWarn(fmt.Sprintf("Invalid CODEAGENT_MAX_PARALLEL_WORKERS=%q, falling back to unlimited", raw))
		return 0
	}

	if value > maxParallelWorkersLimit {
		logWarn(fmt.Sprintf("CODEAGENT_MAX_PARALLEL_WORKERS=%d exceeds limit, capping at %d", value, maxParallelWorkersLimit))
		return maxParallelWorkersLimit
	}

	return value
}
