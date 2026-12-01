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

var errFull = errors.New("too many registered windows")

type window struct {
	// project is empty for a window that unregistered; its records are dropped until the entry expires.
	project string
	start   time.Time
	expires time.Time
}

type registry struct {
	mu      sync.Mutex
	windows map[string]window
	max     int
	now     func() time.Time
}

func newRegistry(maxWindows int, now func() time.Time) *registry {
	return &registry{windows: map[string]window{}, max: maxWindows, now: now}
}

func (r *registry) expire(now time.Time) {
	for id, w := range r.windows {
		if !now.Before(w.expires) {
			delete(r.windows, id)
		}
	}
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

func (r *registry) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.expire(r.now())
	n := 0
	for _, w := range r.windows {
		if w.project != "" {
			n++
		}
	}
	return n
}

type registration struct {
	Project    string `json:"project"`
	StartTime  int64  `json:"startTime"`
	TTLSeconds int    `json:"ttlSeconds"`
}

// Status is the GET /v1/status response.
type Status struct {
	Version      string `json:"version"`
	Windows      int    `json:"windows"`
	Held         int64  `json:"held"`
	Released     int64  `json:"released"`
	Gated        int64  `json:"gated"`
	LastRecordAt int64  `json:"lastRecordAt,omitempty"`
}

func (g *gate) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("PUT /v1/windows/{id}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		var body registration
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
		decoder.DisallowUnknownFields()
		if r.Header.Get("Content-Type") != "application/json" || decoder.Decode(&body) != nil || !identifier.MatchString(id) || !identifier.MatchString(body.Project) || body.StartTime <= 0 {
			http.Error(w, "invalid registration", http.StatusBadRequest)
			return
		}
		ttl := time.Duration(body.TTLSeconds) * time.Second
		if body.TTLSeconds == 0 {
			ttl = 90 * time.Second
		} else if body.TTLSeconds < 1 || body.TTLSeconds > 3600 {
			http.Error(w, "invalid registration", http.StatusBadRequest)
			return
		}
		if err := g.registry.put(id, body.Project, time.UnixMilli(body.StartTime), ttl); err != nil {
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
