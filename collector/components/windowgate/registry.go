package windowgate // import "github.com/microsoft/copilot-insights/collector/components/windowgate"

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"sync"
	"time"
)

// Unspecified is the reserved project value for a window that opts in without a specific project.
const Unspecified = "unspecified"

// identifier is the companion's project and window ID pattern.
var identifier = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)

var (
	errFull     = errors.New("too many registered windows or sessions")
	errConflict = errors.New("another window already claimed this session")
)

type window struct {
	// project is empty for a window that unregistered; its records are dropped until the entry expires.
	project string
	start   time.Time
	expires time.Time
}

// session is a Copilot session (the Agent Host's gen_ai.conversation.id). Its project is fixed when it is first
// registered; windowID is the window that claimed it, if any.
type session struct {
	project  string
	windowID string
	start    time.Time
	expires  time.Time
}

type registry struct {
	mu          sync.Mutex
	windows     map[string]window
	sessions    map[string]session
	max         int
	maxSessions int
	now         func() time.Time
}

func newRegistry(maxWindows, maxSessions int, now func() time.Time) *registry {
	return &registry{windows: map[string]window{}, sessions: map[string]session{}, max: maxWindows, maxSessions: maxSessions, now: now}
}

func (r *registry) expire(now time.Time) {
	for id, w := range r.windows {
		if !now.Before(w.expires) {
			delete(r.windows, id)
		}
	}
	for id, s := range r.sessions {
		if !now.Before(s.expires) {
			delete(r.sessions, id)
		}
	}
}

// putSession registers or renews a session. The first registration fixes its project and start; a later one may add
// a window to an unclaimed session, but a different window's claim is refused with errConflict.
func (r *registry) putSession(id, project, windowID string, start time.Time, ttl time.Duration) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	existing, ok := r.sessions[id]
	if ok && !now.Before(existing.expires) {
		ok = false
	}
	if !ok {
		if len(r.sessions) >= r.maxSessions {
			r.expire(now)
			if len(r.sessions) >= r.maxSessions {
				return errFull
			}
		}
		r.sessions[id] = session{project: project, windowID: windowID, start: start, expires: now.Add(ttl)}
		return nil
	}
	if existing.project == "" {
		// An unregistered session stays dropped until its entry expires.
		return nil
	}
	if windowID != "" && existing.windowID != "" && existing.windowID != windowID {
		return errConflict
	}
	if existing.windowID == "" {
		existing.windowID = windowID
	}
	existing.expires = now.Add(ttl)
	r.sessions[id] = existing
	return nil
}

func (r *registry) removeSession(id string, hold time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sessions[id] = session{expires: r.now().Add(hold)}
}

func (r *registry) lookupSession(id string) (session, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	s, ok := r.sessions[id]
	if ok && !r.now().Before(s.expires) {
		delete(r.sessions, id)
		return session{}, false
	}
	return s, ok
}

func (r *registry) put(id, project string, start time.Time, ttl time.Duration) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	if _, ok := r.windows[id]; !ok && len(r.windows) >= r.max {
		r.expire(now)
		if len(r.windows) >= r.max {
			return errFull
		}
	}
	r.windows[id] = window{project: project, start: start, expires: now.Add(ttl)}
	return nil
}

// remove marks the window as having no project for the hold period, so held and in-flight records are dropped.
func (r *registry) remove(id string, hold time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.windows[id] = window{expires: r.now().Add(hold)}
}

func (r *registry) lookup(id string) (window, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	w, ok := r.windows[id]
	if ok && !r.now().Before(w.expires) {
		delete(r.windows, id)
		return window{}, false
	}
	return w, ok
}

func (r *registry) counts() (windows, sessions int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.expire(r.now())
	for _, w := range r.windows {
		if w.project != "" {
			windows++
		}
	}
	for _, s := range r.sessions {
		if s.project != "" {
			sessions++
		}
	}
	return windows, sessions
}

type registration struct {
	Project    string `json:"project"`
	WindowID   string `json:"windowId,omitempty"`
	StartTime  int64  `json:"startTime"`
	TTLSeconds int    `json:"ttlSeconds"`
}

// Status is the GET /v1/status response.
type Status struct {
	Version             string `json:"version"`
	Windows             int    `json:"windows"`
	Sessions            int    `json:"sessions"`
	Held                int64  `json:"held"`
	Released            int64  `json:"released"`
	Gated               int64  `json:"gated"`
	LastRecordAt        int64  `json:"lastRecordAt,omitempty"`
	LastSessionRecordAt int64  `json:"lastSessionRecordAt,omitempty"`
}

// readRegistration decodes a strict registration body; window ids are rejected for windows and checked for sessions.
func readRegistration(w http.ResponseWriter, r *http.Request, defaultTTL, maxTTL time.Duration, allowWindow bool) (registration, time.Duration, bool) {
	var body registration
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	decoder.DisallowUnknownFields()
	if r.Header.Get("Content-Type") != "application/json" || decoder.Decode(&body) != nil || !identifier.MatchString(r.PathValue("id")) ||
		!identifier.MatchString(body.Project) || body.StartTime <= 0 || (body.WindowID != "" && (!allowWindow || !identifier.MatchString(body.WindowID))) {
		return body, 0, false
	}
	ttl := time.Duration(body.TTLSeconds) * time.Second
	if body.TTLSeconds == 0 {
		ttl = defaultTTL
	} else if body.TTLSeconds < 1 || ttl > maxTTL {
		return body, 0, false
	}
	return body, ttl, true
}

func (g *gate) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("PUT /v1/windows/{id}", func(w http.ResponseWriter, r *http.Request) {
		body, ttl, ok := readRegistration(w, r, 90*time.Second, time.Hour, false)
		if !ok {
			http.Error(w, "invalid registration", http.StatusBadRequest)
			return
		}
		if err := g.registry.put(r.PathValue("id"), body.Project, time.UnixMilli(body.StartTime), ttl); err != nil {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		g.wake()
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("DELETE /v1/windows/{id}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		if !identifier.MatchString(id) {
			http.Error(w, "invalid window", http.StatusBadRequest)
			return
		}
		g.registry.remove(id, g.cfg.Hold)
		g.wake()
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("PUT /v1/sessions/{id}", func(w http.ResponseWriter, r *http.Request) {
		body, ttl, ok := readRegistration(w, r, 24*time.Hour, 24*time.Hour, true)
		if !ok {
			http.Error(w, "invalid registration", http.StatusBadRequest)
			return
		}
		switch err := g.registry.putSession(r.PathValue("id"), body.Project, body.WindowID, time.UnixMilli(body.StartTime), ttl); {
		case errors.Is(err, errConflict):
			http.Error(w, err.Error(), http.StatusConflict)
			return
		case err != nil:
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		g.wake()
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("DELETE /v1/sessions/{id}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		if !identifier.MatchString(id) {
			http.Error(w, "invalid session", http.StatusBadRequest)
			return
		}
		g.registry.removeSession(id, g.cfg.Hold)
		g.wake()
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("GET /v1/status", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(g.status())
	})
	token := []byte(string(g.cfg.Token))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Browsers send Origin; a web page must never drive the gate, even on loopback.
		if r.Header.Get("Origin") != "" {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Copilot-Insights-Token")), token) != 1 {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		mux.ServeHTTP(w, r)
	})
}
