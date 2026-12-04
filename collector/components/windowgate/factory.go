package windowgate // import "github.com/microsoft/copilot-insights/collector/components/windowgate"

import (
	"context"

	"go.opentelemetry.io/collector/component"
	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/processor"
)

var componentType = component.MustNewType("windowgate")

const stability = component.StabilityLevelAlpha

// NewFactory returns the windowgate processor factory.
func NewFactory() processor.Factory {
	return processor.NewFactory(componentType, func() component.Config { return createDefaultConfig() },
		processor.WithTraces(createTraces, stability),
		processor.WithMetrics(createMetrics, stability),
		processor.WithLogs(createLogs, stability))
}

func createTraces(_ context.Context, set processor.Settings, cfg component.Config, next consumer.Traces) (processor.Traces, error) {
	g, err := acquire(set, cfg.(*Config))
	if err != nil {
		return nil, err
	}
	g.setTraces(next)
	return &signalProcessor{gate: g, traces: g.consumeTraces}, nil
}

func createMetrics(_ context.Context, set processor.Settings, cfg component.Config, next consumer.Metrics) (processor.Metrics, error) {
	g, err := acquire(set, cfg.(*Config))
	if err != nil {
		return nil, err
	}
	g.setMetrics(next)
	return &signalProcessor{gate: g, metrics: g.consumeMetrics}, nil
}

func createLogs(_ context.Context, set processor.Settings, cfg component.Config, next consumer.Logs) (processor.Logs, error) {
	g, err := acquire(set, cfg.(*Config))
	if err != nil {
		return nil, err
	}
	g.setLogs(next)
	return &signalProcessor{gate: g, logs: g.consumeLogs}, nil
}
