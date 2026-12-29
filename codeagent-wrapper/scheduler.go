package main

import (
	"context"
	"fmt"
	"os"
	"sync"
)

// The coordinator is the only writer of readiness, resource and completion
// state. A blocked item never occupies a worker slot.
type taskScheduler struct {
	ctx            context.Context
	journal        *runJournal
	cancel         context.CancelFunc
	tasks          map[string]TaskSpec
	done           map[string]TaskResult
	held           map[string]bool
	timeout, limit int
	printMu        sync.Mutex
	banner         bool
}

func scheduleTasks(ctx context.Context, layers [][]TaskSpec, timeout, limit int, ready bool, journal *runJournal) []TaskResult {
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	if limit < 0 {
		limit = 0
	}
	s := taskScheduler{ctx: ctx, cancel: cancel, journal: journal, tasks: map[string]TaskSpec{}, done: map[string]TaskResult{}, held: map[string]bool{}, timeout: timeout, limit: limit}
	var all []TaskSpec
	for _, layer := range layers {
		for _, task := range layer {
			s.tasks[task.ID] = task
			all = append(all, task)
		}
	}
	logConcurrencyPlanning(limit, len(all))
	if ready {
		s.run(all)
	} else {
		for _, layer := range layers {
			s.run(layer)
		}
	}
	results := make([]TaskResult, 0, len(all))
	for _, t := range all {
		results = append(results, recheckResult(t, s.done[t.ID], journal))
	}
	return results
}

func (s *taskScheduler) run(group []TaskSpec) {
	incoming := make(map[string]int, len(group))
	next := map[string][]string{}
	var queue []string
	for _, task := range group {
		for _, id := range task.Dependencies {
			if _, ok := s.done[id]; !ok {
				incoming[task.ID]++
				next[id] = append(next[id], task.ID)
			}
		}
		if incoming[task.ID] == 0 {
			queue = append(queue, task.ID)
		}
	}
	finish := func(r TaskResult) {
		s.journal.result(s.tasks[r.TaskID], r)
		if s.journal != nil && s.journal.err != nil {
			s.cancel()
		}
		s.done[r.TaskID] = r
		for _, child := range next[r.TaskID] {
			incoming[child]--
			if incoming[child] == 0 {
				queue = append(queue, child)
			}
		}
	}
	completed := make(chan TaskResult, len(group))
	active := 0
	for len(queue) > 0 || active > 0 {
		// Walk past busy resources so unrelated ready tasks can run.
		for i := 0; i < len(queue) && (s.limit == 0 || active < s.limit); {
			task := s.tasks[queue[i]]
			if s.ctx.Err() == nil && s.busy(task) {
				i++
				continue
			}
			if i == 0 {
				queue = queue[1:]
			} else {
				queue = append(queue[:i], queue[i+1:]...)
			}
			if s.ctx.Err() != nil {
				finish(cancelledTaskResult(task.ID, s.ctx))
				continue
			}
			if reason := checkPrerequisites(task, s.tasks, s.done, s.journal); reason != "" {
				finish(TaskResult{TaskID: task.ID, ExitCode: 1, Error: reason})
				continue
			}
			if !s.journal.start(task) {
				s.cancel()
				finish(cancelledTaskResult(task.ID, s.ctx))
				continue
			}
			for _, key := range task.Resources {
				s.held[key] = true
			}
			active++
			logConcurrencyState("start", task.ID, active, s.limit)
			go func(ts TaskSpec) { completed <- s.execute(ts) }(task)
		}
		if active > 0 {
			r := <-completed
			active--
			logConcurrencyState("done", r.TaskID, active, s.limit)
			for _, key := range s.tasks[r.TaskID].Resources {
				delete(s.held, key)
			}
			finish(r)
		}
	}
}

func (s *taskScheduler) busy(t TaskSpec) bool {
	for _, resource := range t.Resources {
		if s.held[resource] {
			return true
		}
	}
	return false
}

func (s *taskScheduler) execute(task TaskSpec) (res TaskResult) {
	var handle taskLoggerHandle
	defer func() {
		if v := recover(); v != nil {
			res = TaskResult{ExitCode: 1, Error: fmt.Sprintf("panic: %v", v)}
		}
		res.TaskID = task.ID
		if res.LogPath == "" {
			res.LogPath = handle.path
		}
		res.sharedLog = handle.shared && res.LogPath == handle.path
	}()
	if s.ctx.Err() != nil {
		return cancelledTaskResult(task.ID, s.ctx)
	}
	handle = newTaskLoggerHandle(task.ID)
	if handle.closeFn != nil {
		defer handle.closeFn()
	}
	task.Context = s.ctx
	if handle.logger != nil {
		task.Context = withTaskLogger(s.ctx, handle.logger)
	}
	if handle.path != "" {
		s.printMu.Lock()
		if !s.banner {
			fmt.Fprintln(os.Stderr, "=== Starting Parallel Execution ===")
			s.banner = true
		}
		label := "Log"
		if handle.shared {
			label = "Log (shared)"
		}
		fmt.Fprintf(os.Stderr, "Task %s: %s: %s\n", task.ID, label, handle.path)
		s.printMu.Unlock()
	}
	return runScopedTask(task, s.timeout)
}
