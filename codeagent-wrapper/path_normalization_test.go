package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNormalizeWindowsPath(t *testing.T) {
	tests := []struct {
		name     string
		input    string
		expected string
	}{
		{
			name:     "Git Bash style path with lowercase drive",
			input:    "/c/Users/TJY5/.claude/prompts/codex/reviewer.md",
			expected: "C:/Users/TJY5/.claude/prompts/codex/reviewer.md",
		},
		{
			name:     "Git Bash style path with uppercase drive",
			input:    "/D/Projects/code",
			expected: "D:/Projects/code",
		},
		{
			name:     "Windows native path with forward slashes (unchanged)",
			input:    "C:/Users/foo/bar.txt",
			expected: "C:/Users/foo/bar.txt",
		},
		{
			name:     "Windows native path with backslashes",
			input:    "C:\\Users\\foo\\bar.txt",
			expected: "C:/Users/foo/bar.txt",
		},
		{
			name:     "Relative path (unchanged)",
			input:    "relative/path/to/file.txt",
			expected: "relative/path/to/file.txt",
		},
		{
			name:     "Unix absolute path (unchanged)",
			input:    "/usr/local/bin",
			expected: "/usr/local/bin",
		},
		{
			name:     "Mixed separators",
			input:    "/c/Users\\foo/bar.txt",
			expected: "C:/Users/foo/bar.txt",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			result := normalizeWindowsPath(tt.input)
			if result != tt.expected {
				t.Errorf("normalizeWindowsPath(%q) = %q, want %q", tt.input, result, tt.expected)
			}
		})
	}
}

func TestInjectRoleFile_WindowsPathHandling(t *testing.T) {
	// Exercise the Windows normalization branch on Unix too. On a Windows
	// runner the Git Bash drive form additionally resolves to the same file.
	t.Setenv("OS", "Windows_NT")
	dir := filepath.Join(t.TempDir(), "role prompts")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	role := filepath.Join(dir, "reviewer.md")
	const content = "Review $1 literally."
	if err := os.WriteFile(role, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	forward := filepath.ToSlash(role)
	paths := []string{forward, strings.ReplaceAll(forward, "/", `\`)}
	if len(forward) > 2 && forward[1] == ':' {
		paths = append(paths, "/"+strings.ToLower(forward[:1])+forward[2:])
	}
	for _, name := range paths {
		text := "ROLE_FILE: " + name + "\r\ncheck"
		if !isReadRole(text) || !isReviewTask(text) {
			t.Errorf("lost the read-only reviewer for %q", name)
		}
		got, err := injectRoleFile(text)
		if err != nil || got != content+"\ncheck" {
			t.Errorf("role injection for %q = %q, %v", name, got, err)
		}
	}
}
