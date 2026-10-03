// OpenTelemetry / Jaeger tracing bootstrap.
//
// This file MUST be the first thing imported by the process entrypoint
// (see src/main.ts) — before 'reflect-metadata', '@nestjs/core', 'express',
// etc. — so the auto-instrumentations can patch those modules before
// anything else requires them.
import dotenv from 'dotenv';
dotenv.config();

import { NodeSDK } from '@opentelemetry/sdk-node';
import {
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
} from '@opentelemetry/sdk-trace-base';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from '@opentelemetry/semantic-conventions';

const isEnabled =
  process.env.JAEGER_ENABLED !== 'false' && process.env.NODE_ENV !== 'test';

// Endpoints excluded from tracking — health checks and swagger docs (its UI
// assets live under /api-docs/* too) would otherwise flood every trace
// backend with noise.
const UNTRACKED_ENDPOINTS = ['/health', '/api-docs'];

if (isEnabled) {
  const serviceName =
    process.env.JAEGER_SERVICE_NAME || 'autofik-billing-service';
  // Jaeger (>=1.35) ingests traces natively over OTLP/HTTP on this endpoint.
  const endpoint =
    process.env.JAEGER_EXPORTER_OTLP_ENDPOINT ||
    'http://localhost:4318/v1/traces';
  const sampleRatio = Math.min(
    1,
    Math.max(0, parseFloat(process.env.JAEGER_SAMPLE_RATIO || '1')),
  );

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: serviceName,
      [ATTR_SERVICE_VERSION]: process.env.npm_package_version || '0.0.0',
      'deployment.environment': process.env.NODE_ENV || 'development',
    }),
    traceExporter: new OTLPTraceExporter({ url: endpoint }),
    sampler: new ParentBasedSampler({
      root: new TraceIdRatioBasedSampler(sampleRatio),
    }),
    instrumentations: [
      getNodeAutoInstrumentations({
        '@opentelemetry/instrumentation-http': {
          ignoreIncomingRequestHook: (req) =>
            UNTRACKED_ENDPOINTS.some((endpoint) =>
              req.url?.startsWith(endpoint),
            ),
        },
        '@opentelemetry/instrumentation-fs': { enabled: false },
      }),
    ],
  });

  sdk.start();
  console.log(
    `[Tracing] OpenTelemetry started — service="${serviceName}" exporter="${endpoint}"`,
  );

  const shutdown = () => {
    sdk
      .shutdown()
      .then(() => console.log('[Tracing] OpenTelemetry shut down'))
      .catch((err) =>
        console.error('[Tracing] Error shutting down OpenTelemetry', err),
      )
      .finally(() => process.exit(0));
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
} else {
  console.log('[Tracing] OpenTelemetry disabled');
}
