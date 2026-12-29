package main

import (
	"fmt"
	"os"
	"path"
	"strings"
)

// Access is a constraint, never a request to skip the host's permission checks.
// Validate before launching *any* worker, including when resuming a session.
func resolveAccess(backend, requested string, readRole, withMCP bool) (string, error) {
	name := strings.ToLower(strings.TrimSpace(backend))
	if name == "" {
		name = defaultBackendName
	}
	if name == "agy" {
		name = "antigravity"
	}
	if readRole {
		if requested == "workspace-write" {
			return "", fmt.Errorf("review and analysis roles cannot request workspace-write")
		}
		if requested == "" || requested == "host" {
			// Unsupported backends must not silently inherit write tools.
			requested = "read-only"
		}
	}
	switch requested {
	case "", "host":
		return "host", nil
	case "read-only":
		if withMCP {
			return "", fmt.Errorf("read-only cannot be combined with MCP tools")
		}
		if name == "codex" || name == "claude" {
			return requested, nil
		}
	case "workspace-write":
		if name == "codex" && !withMCP {
			return requested, nil
		}
	case "plan":
		if name == "antigravity" && !withMCP {
			return requested, nil
		}
	}
	return "", fmt.Errorf("backend %q cannot enforce access %q with these options; choose a supported backend or an isolated environment", name, requested)
}

func isReadRole(text string) bool {
	if isReviewTask(text) {
		return true
	}
	for _, m := range roleFileLineRe.FindAllStringSubmatch(text, -1) {
		role := strings.ToLower(path.Base(strings.ReplaceAll(strings.TrimSpace(m[1]), "\\", "/")))
		if role == "analyzer.md" || role == "architect.md" {
			return true
		}
	}
	return false
}

// In a guarded batch, every task must be either explicitly constrained to
// reading or a workspace writer with declared paths. Plan mode is advisory.
func validateBatchAccess(tasks []TaskSpec, guarded bool) error {
	unknown := false
	for _, t := range tasks {
		if t.Access == "read-only" || t.Access == "plan" {
			if len(t.Writes) != 0 || t.Verification != "" {
				return fmt.Errorf("task %s: a read or plan role cannot create files or evidence", t.ID)
			}
			if t.Access == "read-only" {
				continue
			}
		}
		if len(t.Writes) == 0 || !strings.EqualFold(t.Backend, "codex") || t.WithMCP || t.Mode == "resume" {
			if guarded {
				return fmt.Errorf("task %s: --guard-writes requires read-only access or a new Codex session with writes and MCP disabled", t.ID)
			}
			unknown = true
		}
	}
	if unknown && len(tasks) > 1 {
		fmt.Fprintln(os.Stderr, "WARNING: batch includes tasks without enforced workspace limits; use --guard-writes for a checked plan")
	}
	return nil
}

// Doctor probes only this wrapper. It cannot determine policy overrides
// applied by individual hosts, installed clients or operating systems.
func accessPolicy() map[string]any {
	backends := make(map[string][]string)
	for name := range backendRegistry {
		if name == "agy" {
			continue
		}
		for _, request := range []string{"host", "read-only", "workspace-write", "plan"} {
			if policy, err := resolveAccess(name, request, false, false); err == nil {
				backends[name] = append(backends[name], policy)
			}
		}
	}
	standard, _ := resolveAccess("", "", false, false)
	return map[string]any{"version": version, "default": standard, "backends": backends}
}
