// Package windowgate is a Collector processor that passes only records from VS Code windows registered with a
// project. The companion extension registers each project window over a loopback control API that this component
// serves; records from unknown windows are held briefly, then released or dropped, and everything else is dropped.
package windowgate // import "github.com/microsoft/copilot-insights/collector/components/windowgate"

import (
	"errors"
	"fmt"
	"net"
	"time"

	"go.opentelemetry.io/collector/config/configopaque"
)

// Config configures the gate and its control API.
type Config struct {
	// Endpoint is the loopback address of the control API, for example 127.0.0.1:4320.
	Endpoint string `mapstructure:"endpoint"`
	// Token must accompany every control request in the X-Copilot-Insights-Token header.
	Token configopaque.String `mapstructure:"token"`
	// Hold is how long records from a window that has not registered yet are kept before they are dropped.
	Hold time.Duration `mapstructure:"hold"`
	// MaxHeldBytes bounds the held records of each signal; the oldest are dropped first.
	MaxHeldBytes int `mapstructure:"max_held_bytes"`
	// MaxWindows bounds the number of registered windows.
	MaxWindows int `mapstructure:"max_windows"`
	// MaxSessions bounds the number of registered Copilot sessions (the Agent Host's gen_ai.conversation.id).
	MaxSessions int `mapstructure:"max_sessions"`
	// MaxTraces bounds the trace-to-window table used for spans without a session.id.
	MaxTraces int `mapstructure:"max_traces"`
}

func createDefaultConfig() *Config {
	return &Config{
		Endpoint:     "127.0.0.1:4320",
		Hold:         30 * time.Second,
		MaxHeldBytes: 8 << 20,
		MaxWindows:   1000,
		MaxSessions:  5000,
		MaxTraces:    10000,
	}
}

// Validate rejects a control API that is not on loopback or has no strong token.
func (c *Config) Validate() error {
	host, _, err := net.SplitHostPort(c.Endpoint)
	if err != nil {
		return fmt.Errorf("endpoint: %w", err)
	}
	if ip := net.ParseIP(host); host != "localhost" && (ip == nil || !ip.IsLoopback()) {
		return errors.New("endpoint must be a loopback address")
	}
	if len(c.Token) < 32 {
		return errors.New("token must be at least 32 characters")
	}
	if c.Hold <= 0 || c.Hold > 10*time.Minute {
		return errors.New("hold must be between 0 and 10m")
	}
	if c.MaxHeldBytes <= 0 || c.MaxWindows <= 0 || c.MaxSessions <= 0 || c.MaxTraces <= 0 {
		return errors.New("max_held_bytes, max_windows, max_sessions, and max_traces must be positive")
	}
	return nil
}
