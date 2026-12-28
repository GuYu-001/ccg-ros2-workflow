package main

import (
	"os"
	"testing"
	"time"
)

// Windows reads creation times from GetProcessTimes, without /proc.
func runProcessCheckCoverage(t *testing.T) {
	if !isProcessRunning(os.Getpid()) {
		t.Fatal("current process is missing")
	}
	if start := getProcessStartTime(os.Getpid()); start.IsZero() || start.After(time.Now()) {
		t.Fatalf("unexpected process creation time: %v", start)
	}
	for _, pid := range []int{-1, 0} {
		if isProcessRunning(pid) || !getProcessStartTime(pid).IsZero() {
			t.Fatalf("invalid pid %d was accepted", pid)
		}
	}
}
