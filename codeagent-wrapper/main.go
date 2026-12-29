package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"reflect"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	version               = "5.17.0-ros2.3"
	defaultWorkdir        = "."
	defaultTimeout        = 7200 // seconds (2 hours)
	defaultCoverageTarget = 90.0
	codexLogLineLimit     = 0 // 0 = unlimited (prevent truncation of long JSON events like agent_message)
	stdinSpecialChars     = "\n\\\"'`$"
	stderrCaptureLimit    = 4 * 1024
	defaultBackendName    = "codex"
	defaultCodexCommand   = "codex"

	// stdout close reasons
	stdoutCloseReasonWait  = "wait-done"
	stdoutCloseReasonDrain = "drain-timeout"
	stdoutCloseReasonCtx   = "context-cancel"
	stdoutDrainTimeout     = 100 * time.Millisecond
)

var useASCIIMode = os.Getenv("CODEAGENT_ASCII_MODE") == "true"

// Lite mode: disable WebServer, reduce logging, faster post-message delay
// Can be enabled via --lite flag or CODEAGENT_LITE_MODE=true environment variable
var liteMode = os.Getenv("CODEAGENT_LITE_MODE") == "true"

// Test hooks for dependency injection
var (
	stdinReader  io.Reader = os.Stdin
	isTerminalFn           = defaultIsTerminal
	codexCommand           = defaultCodexCommand
	cleanupHook  func()
	loggerPtr    atomic.Pointer[Logger]

	buildCodexArgsFn   = buildCodexArgs
	selectBackendFn    = selectBackend
	commandContext     = exec.CommandContext
	jsonMarshal        = json.Marshal
	cleanupLogsFn      = cleanupOldLogs
	signalNotifyFn     = signal.Notify
	signalStopFn       = signal.Stop
	terminateCommandFn = terminateCommand
	defaultBuildArgsFn = buildCodexArgs
	runTaskFn          = runCodexTask
	exitFn             = os.Exit
)

var forceKillDelay atomic.Int32

func init() {
	forceKillDelay.Store(5) // seconds - default value
}

func isWindows() bool {
	return os.Getenv("OS") == "Windows_NT" || len(os.Getenv("WINDIR")) > 0
}

func runStartupCleanup() {
	if cleanupLogsFn == nil {
		return
	}
	defer func() {
		if r := recover(); r != nil {
			logWarn(fmt.Sprintf("cleanupOldLogs panic: %v", r))
		}
	}()
	if _, err := cleanupLogsFn(); err != nil {
		logWarn(fmt.Sprintf("cleanupOldLogs error: %v", err))
	}
}

func runCleanupMode() int {
	if cleanupLogsFn == nil {
		fmt.Fprintln(os.Stderr, "Cleanup failed: log cleanup function not configured")
		return 1
	}

	stats, err := cleanupLogsFn()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Cleanup failed: %v\n", err)
		return 1
	}

	fmt.Println("Cleanup completed")
	fmt.Printf("Files scanned: %d\n", stats.Scanned)
	fmt.Printf("Files deleted: %d\n", stats.Deleted)
	if len(stats.DeletedFiles) > 0 {
		for _, f := range stats.DeletedFiles {
			fmt.Printf("  - %s\n", f)
		}
	}
	fmt.Printf("Files kept: %d\n", stats.Kept)
	if len(stats.KeptFiles) > 0 {
		for _, f := range stats.KeptFiles {
			fmt.Printf("  - %s\n", f)
		}
	}
	if stats.Errors > 0 {
		fmt.Printf("Deletion errors: %d\n", stats.Errors)
	}
	return 0
}

func main() {
	exitCode := run()
	exitFn(exitCode)
}

// run is the main logic, returns exit code for testability
func run() (exitCode int) {
	name := currentWrapperName()
	// Handle --version and --help first (no logger needed)
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "--access-policy":
			if err := json.NewEncoder(os.Stdout).Encode(accessPolicy()); err != nil {
				return 1
			}
			return 0
		case "--version", "-v":
			fmt.Printf("%s version %s\n", name, version)
			return 0
		case "--help", "-h":
			printHelp()
			return 0
		case "--cleanup":
			return runCleanupMode()
		}
	}

	// Initialize logger for all other commands
	logger, err := NewLogger()
	if err != nil {
		fmt.Fprintf(os.Stderr, "ERROR: failed to initialize logger: %v\n", err)
		return 1
	}
	setLogger(logger)

	defer func() {
		logger := activeLogger()
		if logger != nil {
			logger.Flush()
		}
		stopWebServer()
		if err := closeLogger(); err != nil {
			fmt.Fprintf(os.Stderr, "ERROR: failed to close logger: %v\n", err)
		}
		// On failure, extract and display recent errors before removing log
		if logger != nil {
			if exitCode != 0 {
				if errors := logger.ExtractRecentErrors(10); len(errors) > 0 {
					fmt.Fprintln(os.Stderr, "\n=== Recent Errors ===")
					for _, entry := range errors {
						fmt.Fprintln(os.Stderr, entry)
					}
					fmt.Fprintf(os.Stderr, "Log file: %s (deleted)\n", logger.Path())
				}
			}
			if err := logger.RemoveLogFile(); err != nil && !os.IsNotExist(err) {
				// Silently ignore removal errors
			}
		}
	}()
	defer runCleanupHook()
	defer cleanupFastHome()

	// Clean up stale logs from previous runs.
	runStartupCleanup()

	// Handle remaining commands
	if len(os.Args) > 1 {
		args := os.Args[1:]
		parallelIndex := -1
		for i, arg := range args {
			if arg == "--parallel" {
				parallelIndex = i
				break
			}
		}

		if parallelIndex != -1 {
			backendName := defaultBackendName
			fullOutput := false
			progressFlag := false
			var extras []string

			withMCPInParallel := false
			// Model flags apply to every task: --model/--effort/--review-effort
			// (optionally backend-scoped) and the legacy --<backend>-model flags.
			var parallelModelOpts ModelOptions
			legacyModels := legacyModelsFromEnv()
			parallelWorkDir := ""
			schedule := "layered"
			runID, attempt := "", 1
			hasAttempt := false
			guardWrites := false
			sawStdinMarker := false

			for i := 0; i < len(args); i++ {
				arg := args[i]
				if kind, value, next, ok, err := matchModelFlag(args, i); ok {
					if err == nil {
						err = parallelModelOpts.Set(kind, value)
					}
					if err != nil {
						fmt.Fprintf(os.Stderr, "ERROR: %v\n", err)
						return 1
					}
					i = next
					continue
				}
				if backendKey, value, next, ok := matchLegacyModelFlag(args, i); ok {
					if value != "" {
						legacyModels[backendKey] = value
					}
					i = next
					continue
				}
				switch {
				case arg == "--parallel":
					continue
				case arg == "-" && !sawStdinMarker:
					// Templates write `--parallel ... - "$WORKDIR"`; the task
					// config is read from stdin regardless.
					sawStdinMarker = true
					continue
				case sawStdinMarker && parallelWorkDir == "" && !strings.HasPrefix(arg, "-"):
					// The positional after "-" is the default workdir for tasks
					// without a `workdir:` line.
					parallelWorkDir = arg
				case arg == "--guard-writes":
					guardWrites = true
				case strings.HasPrefix(arg, "--run-id="):
					if runID != "" || arg == "--run-id=" {
						fmt.Fprintln(os.Stderr, "ERROR: missing or duplicate --run-id")
						return 1
					}
					runID = strings.TrimPrefix(arg, "--run-id=")
				case strings.HasPrefix(arg, "--attempt="):
					n, err := strconv.Atoi(strings.TrimPrefix(arg, "--attempt="))
					if hasAttempt || err != nil || n < 1 || n > 999999 {
						fmt.Fprintln(os.Stderr, "ERROR: invalid or duplicate --attempt")
						return 1
					}
					attempt, hasAttempt = n, true
				case strings.HasPrefix(arg, "--schedule="):
					schedule = strings.TrimPrefix(arg, "--schedule=")
					if schedule != "ready" && schedule != "layered" {
						fmt.Fprintln(os.Stderr, "ERROR: --schedule accepts ready or layered")
						return 1
					}
				case arg == "--full-output":
					fullOutput = true
				case arg == "--lite", arg == "-L":
					// Templates emit {{LITE_MODE_FLAG}}--progress on parallel calls
					// too — accept them instead of hard-failing the run.
					liteMode = true
				case arg == "--progress":
					progressFlag = true
				case arg == "--backend":
					if i+1 >= len(args) {
						fmt.Fprintln(os.Stderr, "ERROR: --backend flag requires a value")
						return 1
					}
					backendName = args[i+1]
					i++
				case strings.HasPrefix(arg, "--backend="):
					value := strings.TrimPrefix(arg, "--backend=")
					if value == "" {
						fmt.Fprintln(os.Stderr, "ERROR: --backend flag requires a value")
						return 1
					}
					backendName = value
				case arg == "--with-mcp":
					withMCPInParallel = true
					continue
				default:
					extras = append(extras, arg)
				}
			}

			if len(extras) > 0 {
				fmt.Fprintln(os.Stderr, "ERROR: --parallel reads its task configuration from stdin; unsupported arguments (see --help).")
				fmt.Fprintln(os.Stderr, "Usage examples:")
				fmt.Fprintf(os.Stderr, "  %s --parallel < tasks.txt\n", name)
				fmt.Fprintf(os.Stderr, "  echo '...' | %s --parallel\n", name)
				fmt.Fprintf(os.Stderr, "  %s --parallel <<'EOF'\n", name)
				fmt.Fprintf(os.Stderr, "  %s --parallel --full-output <<'EOF'  # include full task output\n", name)
				return 1
			}

			backend, err := selectBackendFn(backendName)
			if err != nil {
				fmt.Fprintf(os.Stderr, "ERROR: %v\n", err)
				return 1
			}
			backendName = backend.Name()

			data, err := io.ReadAll(stdinReader)
			if err != nil {
				fmt.Fprintf(os.Stderr, "ERROR: failed to read stdin: %v\n", err)
				return 1
			}

			cfg, err := parseParallelConfig(data)
			if err != nil {
				fmt.Fprintf(os.Stderr, "ERROR: %v\n", err)
				return 1
			}

			cfg.GlobalBackend = backendName
			for i := range cfg.Tasks {
				if strings.TrimSpace(cfg.Tasks[i].Backend) == "" {
					cfg.Tasks[i].Backend = backendName
				}
				selected, err := selectBackendFn(cfg.Tasks[i].Backend)
				if err != nil {
					fmt.Fprintf(os.Stderr, "ERROR: task %s: %v\n", cfg.Tasks[i].ID, err)
					return 1
				}
				cfg.Tasks[i].Backend = selected.Name()
				cfg.Tasks[i].Progress = progressFlag
				cfg.Tasks[i].WithMCP = withMCPInParallel
				if parallelWorkDir != "" && cfg.Tasks[i].WorkDir == defaultWorkdir {
					cfg.Tasks[i].WorkDir = parallelWorkDir
				}
				applyLegacyModels(&cfg.Tasks[i], legacyModels)
				// Review detection reads ROLE_FILE, so it runs before injection.
				access, err := resolveAccess(cfg.Tasks[i].Backend, cfg.Tasks[i].Access, isReadRole(cfg.Tasks[i].Task), cfg.Tasks[i].WithMCP)
				if err != nil {
					fmt.Fprintf(os.Stderr, "ERROR: task %s: %v\n", cfg.Tasks[i].ID, err)
					return 1
				}
				cfg.Tasks[i].Access = access
				applyTaskModelSelection(&cfg.Tasks[i], parallelModelOpts, isReviewTask(cfg.Tasks[i].Task))
				// Inject ROLE_FILE content if present
				injectedTask, err := injectRoleFile(cfg.Tasks[i].Task)
				if err != nil {
					if guardWrites || len(cfg.Tasks[i].ReviewInputs) > 0 {
						fmt.Fprintf(os.Stderr, "ERROR: task %s: %v\n", cfg.Tasks[i].ID, err)
						return 1
					}
					logWarn(fmt.Sprintf("Failed to inject ROLE_FILE for task %s: %v", cfg.Tasks[i].ID, err))
				}
				cfg.Tasks[i].Task = injectedTask
			}

			timeoutSec := resolveTimeout()
			layers, err := topologicalSort(cfg.Tasks)
			if err != nil {
				fmt.Fprintf(os.Stderr, "ERROR: %v\n", err)
				return 1
			}

			if err := validateBatchAccess(cfg.Tasks, guardWrites); err != nil {
				fmt.Fprintln(os.Stderr, "ERROR:", err)
				return 1
			}
			var journal *runJournal
			if runID != "" || hasAttempt {
				journal, err = openRun(parallelWorkDir, runID, attempt, cfg.Tasks)
				if err != nil {
					fmt.Fprintln(os.Stderr, "ERROR:", err)
					return 1
				}
				fmt.Fprintf(os.Stderr, "Run %s, attempt %d: %s\n", runID, attempt, journal.file.Name())
				// An interrupted coordinator must leave an unfinished journal.
				defer func() {
					if journal.file != nil {
						_ = journal.file.Close()
					}
				}()
			}
			if err := prepareWorktrees(cfg.Tasks); err != nil {
				if closeErr := journal.setupFailed(cfg.Tasks); closeErr != nil {
					fmt.Fprintln(os.Stderr, "ERROR: incomplete run journal:", closeErr)
				}
				fmt.Fprintln(os.Stderr, "ERROR:", err)
				return 1
			}
			// The graph was checked before worktree creation. Use the resolved
			// task directories and resource claims without rebuilding it.
			byID := make(map[string]TaskSpec, len(cfg.Tasks))
			for _, t := range cfg.Tasks {
				byID[t.ID] = t
				journal.plan(t)
			}
			for _, layer := range layers {
				for i, t := range layer {
					layer[i] = byID[t.ID]
				}
			}
			ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
			defer stop()
			results := scheduleTasks(ctx, layers, timeoutSec, resolveMaxParallelWorkers(), schedule == "ready", journal)
			if journal != nil {
				err := journal.close()
				if err != nil {
					fmt.Fprintln(os.Stderr, "ERROR: incomplete run journal:", err)
					return 1
				}
			}

			// Extract structured report fields from each result
			for i := range results {
				results[i].CoverageTarget = defaultCoverageTarget
				if results[i].Message == "" {
					continue
				}

				lines := strings.Split(results[i].Message, "\n")

				// Coverage extraction
				results[i].Coverage = extractCoverageFromLines(lines)
				results[i].CoverageNum = extractCoverageNum(results[i].Coverage)

				// Files changed
				results[i].FilesChanged = extractFilesChangedFromLines(lines)

				// Key output summary
				results[i].KeyOutput = extractKeyOutputFromLines(lines, 150)
			}

			// Default: summary mode (context-efficient)
			// --full-output: legacy full output mode
			fmt.Println(generateFinalOutputWithMode(results, !fullOutput))

			exitCode = 0
			for _, res := range results {
				if res.ExitCode != 0 {
					exitCode = res.ExitCode
				} else if res.blocked() && exitCode == 0 {
					exitCode = 1
				}
			}

			return exitCode
		}
	}

	logInfo("Script started")

	cfg, err := parseArgs()
	if err != nil {
		logError(err.Error())
		return 1
	}
	logInfo(fmt.Sprintf("Parsed args: mode=%s, task_len=%d, backend=%s", cfg.Mode, len(cfg.Task), cfg.Backend))

	// Log environment variable usage
	if cfg.GeminiModel != "" {
		envModel := strings.TrimSpace(os.Getenv("GEMINI_MODEL"))
		if envModel != "" && envModel == cfg.GeminiModel {
			logInfo(fmt.Sprintf("Gemini model from env: %s", cfg.GeminiModel))
		}
	}

	backend, err := selectBackendFn(cfg.Backend)
	if err != nil {
		logError(err.Error())
		return 1
	}
	cfg.Backend = backend.Name()

	cmdInjected := codexCommand != defaultCodexCommand
	argsInjected := buildCodexArgsFn != nil && reflect.ValueOf(buildCodexArgsFn).Pointer() != reflect.ValueOf(defaultBuildArgsFn).Pointer()

	// Wire selected backend into runtime hooks for the rest of the execution,
	// but preserve any injected test hooks for the default backend.
	if backend.Name() != defaultBackendName || !cmdInjected {
		codexCommand = backend.Command()
	}
	if backend.Name() != defaultBackendName || !argsInjected {
		buildCodexArgsFn = backend.BuildArgs
	}
	logInfo(fmt.Sprintf("Selected backend: %s", backend.Name()))

	// Log model parameter usage
	if cfg.GeminiModel != "" && cfg.Backend == "gemini" {
		logInfo(fmt.Sprintf("Using Gemini model: %s", cfg.GeminiModel))
	}

	// Warn if model parameter used with non-gemini backend
	if cfg.GeminiModel != "" && cfg.Backend != "gemini" {
		logWarn("--gemini-model parameter is only effective with --backend gemini")
	}

	if cfg.GrokModel != "" && cfg.Backend == "grok" {
		logInfo(fmt.Sprintf("Using Grok model: %s", cfg.GrokModel))
	}
	if cfg.GrokModel != "" && cfg.Backend != "grok" {
		logWarn("--grok-model parameter is only effective with --backend grok")
	}

	timeoutSec := resolveTimeout()
	logInfo(fmt.Sprintf("Timeout: %ds", timeoutSec))
	cfg.Timeout = timeoutSec

	var taskText string
	var piped bool
	reviewTask := isReviewTask(cfg.Task)
	readRole := isReadRole(cfg.Task)

	if cfg.ExplicitStdin {
		logInfo("Explicit stdin mode: reading task from stdin")
		data, err := io.ReadAll(stdinReader)
		if err != nil {
			logError("Failed to read stdin: " + err.Error())
			return 1
		}
		taskText = string(data)
		if taskText == "" {
			logError("Explicit stdin mode requires task input from stdin")
			return 1
		}
		reviewTask = isReviewTask(taskText)
		readRole = isReadRole(taskText)
		// Inject ROLE_FILE content if present
		taskText, err = injectRoleFile(taskText)
		if err != nil {
			logWarn(fmt.Sprintf("Failed to inject ROLE_FILE: %v", err))
		}
		piped = !isTerminal()
	} else {
		pipedTask, err := readPipedTask()
		if err != nil {
			logError("Failed to read piped stdin: " + err.Error())
			return 1
		}
		piped = pipedTask != ""
		if piped {
			reviewTask = isReviewTask(pipedTask)
			readRole = isReadRole(pipedTask)
			// Inject ROLE_FILE content if present
			taskText, err = injectRoleFile(pipedTask)
			if err != nil {
				logWarn(fmt.Sprintf("Failed to inject ROLE_FILE: %v", err))
			}
		} else {
			taskText = cfg.Task
		}
	}

	useStdin := cfg.ExplicitStdin || shouldUseStdin(taskText, piped)

	targetArg := taskText
	// Gemini/Antigravity/Grok CLI doesn't support "-" as stdin marker — pass text directly via -p.
	// Keep in sync with runCodexTaskWithContext (executor.go): only gemini uses
	// the Windows stdin pipe; antigravity (#146) and grok take -p everywhere.
	promptDirect := useStdin && ((cfg.Backend == "gemini" && !isWindows()) || cfg.Backend == "antigravity" || cfg.Backend == "grok" || cfg.Backend == "kimi" || cfg.Backend == "opencode")
	promptStdinPipe := useStdin && cfg.Backend == "gemini" && isWindows()
	if useStdin && !promptDirect && !promptStdinPipe {
		targetArg = "-"
	}
	if promptStdinPipe {
		targetArg = ""
	}
	cfg.Access, err = resolveAccess(cfg.Backend, cfg.Access, readRole, cfg.WithMCP)
	if err != nil {
		fmt.Fprintln(os.Stderr, "ERROR:", err)
		return 1
	}
	if cfg.SkipPermissions {
		fmt.Fprintln(os.Stderr, "WARNING: legacy skip-permissions setting ignored; the wrapper preserves backend approval checks")
	}
	applyModelSelection(cfg, reviewTask)
	codexArgs := buildCodexArgsFn(cfg, targetArg)

	// Print startup information to stderr
	fmt.Fprintf(os.Stderr, "[%s]\n", name)
	fmt.Fprintf(os.Stderr, "  Backend: %s\n", cfg.Backend)
	fmt.Fprintf(os.Stderr, "  Command: %s %s\n", codexCommand, strings.Join(codexArgs, " "))
	fmt.Fprintf(os.Stderr, "  PID: %d\n", os.Getpid())
	fmt.Fprintf(os.Stderr, "  Log: %s\n", logger.Path())

	if useStdin {
		var reasons []string
		if piped {
			reasons = append(reasons, "piped input")
		}
		if cfg.ExplicitStdin {
			reasons = append(reasons, "explicit \"-\"")
		}
		if strings.Contains(taskText, "\n") {
			reasons = append(reasons, "newline")
		}
		if strings.Contains(taskText, "\\") {
			reasons = append(reasons, "backslash")
		}
		if strings.Contains(taskText, "\"") {
			reasons = append(reasons, "double-quote")
		}
		if strings.Contains(taskText, "'") {
			reasons = append(reasons, "single-quote")
		}
		if strings.Contains(taskText, "`") {
			reasons = append(reasons, "backtick")
		}
		if strings.Contains(taskText, "$") {
			reasons = append(reasons, "dollar")
		}
		if len(taskText) > 800 {
			reasons = append(reasons, "length>800")
		}
		if len(reasons) > 0 {
			logWarn(fmt.Sprintf("Using stdin mode for task due to: %s", strings.Join(reasons, ", ")))
		}
	}

	logInfo(fmt.Sprintf("%s running...", cfg.Backend))

	taskSpec := TaskSpec{
		Task:          taskText,
		Access:        cfg.Access,
		WorkDir:       cfg.WorkDir,
		Mode:          cfg.Mode,
		SessionID:     cfg.SessionID,
		UseStdin:      useStdin,
		Progress:      cfg.Progress,
		Backend:       cfg.Backend,
		GeminiModel:   cfg.GeminiModel,
		GrokModel:     cfg.GrokModel,
		KimiModel:     cfg.KimiModel,
		OpencodeModel: cfg.OpencodeModel,
		Model:         cfg.Model,
		Effort:        cfg.Effort,
		WithMCP:       cfg.WithMCP,
	}

	result := runTaskFn(taskSpec, false, cfg.Timeout)

	if result.ExitCode != 0 {
		return result.ExitCode
	}

	fmt.Println(result.Message)
	if result.SessionID != "" {
		fmt.Printf("\n---\nSESSION_ID: %s\n", result.SessionID)
	}

	// CRITICAL: Windows-specific fix for Git Bash background process output capture
	// Git Bash may buffer stdout when running in background mode, causing incomplete output
	if isWindows() {
		_ = os.Stdout.Sync()
	}

	return 0
}

func setLogger(l *Logger) {
	loggerPtr.Store(l)
}

func closeLogger() error {
	logger := loggerPtr.Swap(nil)
	if logger == nil {
		return nil
	}
	return logger.Close()
}

func activeLogger() *Logger {
	return loggerPtr.Load()
}

func logInfo(msg string) {
	if logger := activeLogger(); logger != nil {
		logger.Info(msg)
	}
}

func logWarn(msg string) {
	if logger := activeLogger(); logger != nil {
		logger.Warn(msg)
	}
}

func logError(msg string) {
	if logger := activeLogger(); logger != nil {
		logger.Error(msg)
	}
}

func runCleanupHook() {
	if logger := activeLogger(); logger != nil {
		logger.Flush()
	}
	if cleanupHook != nil {
		cleanupHook()
	}
}

func printHelp() {
	name := currentWrapperName()
	help := fmt.Sprintf(`%[1]s - Go wrapper for AI CLI backends

Usage:
    %[1]s "task" [workdir]
    %[1]s --backend claude "task" [workdir]
    %[1]s --lite "task" [workdir]     Lite mode (faster, no Web UI)
    %[1]s - [workdir]              Read task from stdin
    %[1]s resume <session_id> "task" [workdir]
    %[1]s resume <session_id> - [workdir]
    %[1]s --parallel               Run tasks in parallel (config from stdin)
    %[1]s --parallel --full-output Run tasks in parallel with full output (legacy)
    %[1]s --version
    %[1]s --help

Parallel mode examples:
    %[1]s --parallel < tasks.txt
    echo '...' | %[1]s --parallel
    %[1]s --parallel --full-output < tasks.txt
    %[1]s --parallel <<'EOF'

Options:
    --lite, -L            Lite mode: disable Web UI, faster response
    --backend <name>      Select backend (codex, claude, antigravity, gemini, grok, kimi, opencode)
    --model [<backend>=]<id>
                          Model for the backend (codex -m, claude --model, agy --model,
                          grok -m, gemini -m, kimi -m, opencode -m). With a <backend>=
                          prefix it applies only when that backend runs; repeatable.
                          Examples: codex=gpt-6.2-sol, antigravity=gemini-4-carbon-high
    --effort [<backend>=]<level>
                          Reasoning effort (codex -c model_reasoning_effort, claude/agy
                          --effort, grok --reasoning-effort, opencode --variant).
                          gemini and kimi have no effort flag: ignored. Unknown levels
                          are logged and dropped, never fatal.
    --review-effort [<backend>=]<level>
                          Effort used instead of --effort when the task loads a
                          reviewer role (ROLE_FILE: .../reviewer.md)
    --gemini-model <name> Gemini model (legacy; same as --model gemini=<name>)
                          Can also be set via GEMINI_MODEL environment variable
                          Examples: gemini-3.1-pro-preview, gemini-3.8-flash
    --grok-model / --kimi-model / --opencode-model <name>
                          Legacy per-backend model flags (GROK_MODEL / KIMI_MODEL /
                          OPENCODE_MODEL env)
    --access-policy       Print supported policies as JSON without running a backend.
    --access <policy>     host (default), read-only (Codex/Claude),
                          workspace-write (Codex), plan (agy, advisory).
                          In parallel mode set access: in each task block.
    --progress            Emit compact progress lines to stderr during execution

    --guard-writes        Require read-only workers or scoped Codex writers.
    --run-id=<id>         Track a batch in this Git worktree. Use letters,
                          digits, _ or -. Select the root via - <workdir>.
    --attempt=<n>         Explicit next attempt after a closed run (default 1).
    --schedule=ready      Start tasks once their direct prerequisites and
                          exclusive resources are available (default: layered).
    Parallel metadata: dependencies, requires_verified, after, verification,
        inputs, writes, worktree (auto/shared/isolated), resources, access,
        verification_kind (tests/quality), min_tests, review_inputs (reviewer
        only), risk (low/medium/high).
    Parallel mode honours the same model flags; a task block may also set
    "model:" and "effort:" lines, which win over the flags.

Environment Variables:
    CODEX_TIMEOUT              1-10000 seconds (default: 7200 seconds).
                              Values above 10000 are legacy milliseconds,
                              rounded down to whole seconds.
    CODEX_REQUIRE_APPROVAL     Legacy setting; no automatic approval bypass is added.
    CODEX_DISABLE_SKIP_GIT_CHECK  Disable skip-git-repo-check flag (default: false)
    CODEAGENT_ASCII_MODE       Use ASCII symbols instead of Unicode (PASS/WARN/FAIL)
    CODEAGENT_LITE_MODE        Enable lite mode (true/false)
    CODEAGENT_BROWSER          Web UI browser: default opens the system browser, builtin opens none
    CODEAGENT_AGY_SETTINGS     Session settings file passed to agy as --settings (needs an agy that has it)
                                ROS2 never forwards generic skip-permission flags to agy.
    CODEAGENT_MODEL            Fallback model when no --model / legacy model flag is given
    CODEAGENT_EFFORT           Fallback reasoning effort when no --effort is given

Exit Codes:
    0    Success
    1    General error (missing args, no output)
    124  Timeout
    127  backend command not found
    130  Interrupted (Ctrl+C)
    *    Passthrough from backend process`, name)
	fmt.Println(help)
}
