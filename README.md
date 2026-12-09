# otel-llm-trace-collector

[![CI](https://github.com/kishore2797/otel-llm-trace-collector/actions/workflows/ci.yml/badge.svg)](https://github.com/kishore2797/otel-llm-trace-collector/actions/workflows/ci.yml)

Zero-dependency Node.js (>= 24) OTLP-style GenAI trace and span collector with a bounded trace ring buffer, per-model and per-tenant p50/p95 latency, error rate, token usage, and estimated USD cost analytics.

## Architecture

```mermaid
flowchart LR
  SDK["LLM App / OTLP Exporter"] -->|"POST /v1/traces (OTLP resourceSpans or spans[])"| HTTP["node:http Server (server.mjs)"]
  HTTP --> Norm["Attribute & Timing Normalizer (collector.mjs)"]
  Norm --> Ring["Bounded Trace Ring Buffer (maxTraces FIFO eviction)"]
  Ring -->|"GET /v1/stats?tenantId&model"| Stats["p50 / p95 Latency, Error Rate, Tokens, USD Cost"]
  Ring -->|"GET /v1/traces/:traceId"| Lookup["Trace Span Tree Inspection"]
  HTTP -->|"GET /health"| Health["Collector Health & Eviction Counters"]
```

## Features

- **Zero runtime dependencies**: Built purely with Node.js built-ins (`node:http`, `node:url`, `node:test`).
- **OTLP + Flat JSON Ingestion (`POST /v1/traces`)**: Parses OpenTelemetry `resourceSpans[].scopeSpans[].spans[]` (including `stringValue`/`intValue`/`doubleValue`/`boolValue` attribute unions and `startTimeUnixNano`/`endTimeUnixNano`) as well as flat `{ spans: [...] }`.
- **GenAI Analytics (`GET /v1/stats`)**: Computes `p50LatencyMs`, `p95LatencyMs`, `errorRate`, `promptTokens`, `completionTokens`, `totalTokens`, and `estimatedCostUsd` overall and grouped by `byModel` and `byTenant`, with optional `?tenantId=...&model=...` filtering.
- **Bounded Ring Buffer**: Evicts the oldest `traceId` once `maxTraces` is reached (`evictedTraces` tracked in `/health` and `/v1/stats`).

## Quick Start

```bash
PORT=4318 MAX_TRACES=1000 npm start
```

Programmatic usage:

```js
import { createCollectorServer } from 'otel-llm-trace-collector';

const server = createCollectorServer({ maxTraces: 1000 });
const { host, port } = await server.listen(4318, '127.0.0.1');
console.log(`Collector listening at http://${host}:${port}`);
```

## Endpoints

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/v1/traces` | Ingest OTLP `resourceSpans` or flat `spans` batch (`202 Accepted`, `400` invalid JSON, `413` oversized) |
| `GET` | `/v1/stats` | Aggregated latency, error rate, token, and USD cost stats (`?tenantId&model` optional) |
| `GET` | `/v1/traces/:traceId` | Inspect full span list and rollup for a single trace (`404` if missing/evicted) |
| `GET` | `/health` | Active/evicted trace and span counts |

## Testing

```bash
npm test
```
