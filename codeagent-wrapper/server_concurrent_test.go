package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestMain(m *testing.M) {
	// Executor tests start real local servers. Never launch a desktop browser.
	_ = os.Setenv("CODEAGENT_BROWSER", browserModeBuiltin)
	result := m.Run()
	stopWebServer()
	os.Exit(result)
}

func TestSessionListDuringStreaming(t *testing.T) {
	ws := NewWebServer("codex")
	ws.StartSession("live", "codex", "task")
	var writers sync.WaitGroup
	writers.Add(1)
	go func() {
		defer writers.Done()
		for i := 0; i < 256; i++ {
			ws.SendContent("live", "codex", "字")
		}
		ws.EndSession("live", "codex")
	}()
	defer writers.Wait()
	complete := strings.Repeat("字", 256)
	for i := 0; i <= 32; i++ {
		if i == 32 {
			writers.Wait()
		}
		rec := httptest.NewRecorder()
		ws.handleSessions(rec, httptest.NewRequest(http.MethodGet, "/api/sessions", nil))
		var sessions []SessionState
		if err := json.Unmarshal(rec.Body.Bytes(), &sessions); err != nil || len(sessions) != 1 {
			t.Fatalf("invalid session list: %s (%v)", rec.Body, err)
		}
		s := sessions[0]
		if !strings.HasPrefix(complete, s.Content) || (s.Done && s.Content != complete) || (i == 32 && !s.Done) {
			t.Fatalf("inconsistent session: %+v", s)
		}
	}
}

func TestWebSessionEndsWhenBackendFailsToStart(t *testing.T) {
	stopWebServer()
	defer stopWebServer()
	oldLite, oldRunner := liteMode, newCommandRunner
	defer func() { liteMode, newCommandRunner = oldLite, oldRunner }()
	liteMode = false
	newCommandRunner = func(context.Context, string, ...string) commandRunner {
		return &execFakeRunner{startErr: errors.New("failed to start")}
	}
	result := runCodexTask(TaskSpec{Task: "failed start"}, false, 1)
	if result.ExitCode == 0 {
		t.Fatal("start failure reported as success")
	}
	ws := sharedWebServer("codex")
	ws.mu.RLock()
	defer ws.mu.RUnlock()
	if len(ws.sessions) != 1 {
		t.Fatalf("got %d sessions, want 1", len(ws.sessions))
	}
	for _, session := range ws.sessions {
		if !session.Done {
			t.Fatal("failed backend left the web session active")
		}
	}
}

type shutdownOnFlush struct {
	*httptest.ResponseRecorder
	server *WebServer
}

func (w *shutdownOnFlush) Flush() {
	w.ResponseRecorder.Flush()
	_ = w.server.Stop()
}

func TestStopDuringLastStreamEvent(t *testing.T) {
	ws := NewWebServer("codex")
	ws.server = &http.Server{}
	ws.StartSession("task", "codex", "test")
	ws.EndSession("task", "codex")
	w := &shutdownOnFlush{httptest.NewRecorder(), ws}
	ws.handleStream(w, httptest.NewRequest(http.MethodGet, "/api/stream/task", nil))
	if strings.Count(w.Body.String(), "data: ") != 1 {
		t.Fatalf("unexpected stream: %s", w.Body)
	}
}

func TestSharedWebServerShutdown(t *testing.T) {
	stopWebServer()
	defer stopWebServer()
	const workers = 12
	servers := make(chan *WebServer, workers)
	for i := 0; i < workers; i++ {
		go func() { servers <- sharedWebServer("codex") }()
	}
	ws := <-servers
	if ws == nil {
		t.Fatal("no web server")
	}
	for i := 1; i < workers; i++ {
		if got := <-servers; got != ws {
			t.Fatal("parallel tasks opened separate listeners")
		}
	}

	ws.StartSession("live", "codex", "test")
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req := httptest.NewRequest(http.MethodGet, "/api/stream/live", nil).WithContext(ctx)
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		ws.handleStream(rec, req)
	}()
	for {
		ws.mu.RLock()
		active := len(ws.clients["live"])
		ws.mu.RUnlock()
		if active > 0 {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("stream never registered")
		}
		time.Sleep(time.Millisecond)
	}
	stopWebServer()
	select {
	case <-done:
		if rec.Body.Len() != 0 {
			t.Fatal("shutdown emitted an empty event")
		}
	case <-ctx.Done():
		t.Fatal("stream did not return at shutdown")
	}
	late := httptest.NewRecorder()
	ws.handleStream(late, req)
	if late.Code != http.StatusServiceUnavailable {
		t.Fatalf("late request after shutdown returned %d", late.Code)
	}
}
