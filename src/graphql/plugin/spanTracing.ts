import {
  type Attributes,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';

// Independent of the auto-instrumentation registered in src/tracing.ts —
// that covers protocol-level spans (HTTP/AMQP) automatically. This wraps a
// specific microservice call (plan service HTTP request, RabbitMQ event handling,
// etc.) in a named span carrying business attributes (plan id, event id,
// billing id, ...) so those hops are identifiable in Jaeger by more
// than "GET /api/admin/internal/plans".
const tracer = trace.getTracer(
  process.env.JAEGER_SERVICE_NAME || 'autofik-billing-service',
);

/**
 * Runs fn inside a new span named `name`, recording thrown errors on the
 * span (exception + ERROR status) before rethrowing, and always ending the
 * span. kind defaults to CLIENT since this is meant for outbound/inbound
 * calls to other services; pass SpanKind.CONSUMER for queue handlers.
 */
export async function withSpan<T>(
  name: string,
  fn: () => Promise<T>,
  options?: { kind?: SpanKind; attributes?: Attributes },
): Promise<T> {
  return tracer.startActiveSpan(
    name,
    { kind: options?.kind ?? SpanKind.CLIENT, attributes: options?.attributes },
    async (span) => {
      try {
        return await fn();
      } catch (error) {
        span.recordException(error as Error);
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: error instanceof Error ? error.message : String(error),
        });
        throw error;
      } finally {
        span.end();
      }
    },
  );
}
