/**
 * Default per-1M token pricing (USD) used when spans omit explicit cost attributes.
 */
export const DEFAULT_MODEL_PRICING = Object.freeze({
  'gpt-4o': { inputPer1M: 2.5, outputPer1M: 10.0 },
  'gpt-4o-mini': { inputPer1M: 0.15, outputPer1M: 0.6 },
  'claude-3-5-sonnet': { inputPer1M: 3.0, outputPer1M: 15.0 },
  'claude-3-5-haiku': { inputPer1M: 0.8, outputPer1M: 4.0 },
  'gemini-2.5-flash': { inputPer1M: 0.15, outputPer1M: 0.6 },
  'gemini-2.5-pro': { inputPer1M: 1.25, outputPer1M: 10.0 },
  default: { inputPer1M: 1.0, outputPer1M: 3.0 },
});

/**
 * Decode an OTLP AttributeValue union or return plain JS values verbatim.
 * @param {unknown} rawValue
 * @returns {unknown}
 */
function unwrapOtlpValue(rawValue) {
  if (rawValue === null || rawValue === undefined || typeof rawValue !== 'object') {
    return rawValue;
  }
  if ('stringValue' in rawValue) return rawValue.stringValue;
  if ('intValue' in rawValue) return Number(rawValue.intValue);
  if ('doubleValue' in rawValue) return Number(rawValue.doubleValue);
  if ('boolValue' in rawValue) return Boolean(rawValue.boolValue);
  if ('arrayValue' in rawValue && Array.isArray(rawValue.arrayValue?.values)) {
    return rawValue.arrayValue.values.map(unwrapOtlpValue);
  }
  return rawValue;
}

/**
 * Convert OTLP `[{ key, value }]` attribute array or plain object into a flat map.
 * @param {unknown} attrs
 * @returns {Record<string, unknown>}
 */
export function normalizeAttributes(attrs) {
  if (!attrs) return {};
  if (Array.isArray(attrs)) {
    const out = {};
    for (const entry of attrs) {
      if (entry && typeof entry.key === 'string') {
        out[entry.key] = unwrapOtlpValue(entry.value);
      }
    }
    return out;
  }
  if (typeof attrs === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(attrs)) {
      out[k] = unwrapOtlpValue(v);
    }
    return out;
  }
  return {};
}

function toFiniteNumber(val, fallback = 0) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const num = Number(val);
    if (Number.isFinite(num)) return num;
  }
  return fallback;
}

function computeDurationMs(span) {
  if (typeof span.durationMs === 'number' && Number.isFinite(span.durationMs) && span.durationMs >= 0) {
    return span.durationMs;
  }
  if (span.startTimeUnixNano !== undefined && span.endTimeUnixNano !== undefined) {
    try {
      const startNs = BigInt(span.startTimeUnixNano);
      const endNs = BigInt(span.endTimeUnixNano);
      if (endNs >= startNs) {
        return Number(endNs - startNs) / 1e6;
      }
    } catch {
      // Fall through to ms check
    }
  }
  if (typeof span.startTimeMs === 'number' && typeof span.endTimeMs === 'number' && span.endTimeMs >= span.startTimeMs) {
    return span.endTimeMs - span.startTimeMs;
  }
  return 0;
}

function isErrorSpan(span) {
  if (span.error === true) return true;
  const statusCode = span.status?.code;
  // OTLP StatusCode: 2 or "STATUS_CODE_ERROR" or "ERROR"
  return statusCode === 2 || statusCode === 'STATUS_CODE_ERROR' || statusCode === 'ERROR';
}

export function percentile(sortedValues, p) {
  if (!sortedValues.length) return 0;
  if (sortedValues.length === 1) return Number(sortedValues[0].toFixed(3));
  const rank = (p / 100) * (sortedValues.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const frac = rank - lo;
  const val = sortedValues[lo] * (1 - frac) + sortedValues[hi] * frac;
  return Number(val.toFixed(3));
}

function aggregateBucket(spans) {
  const latencies = spans.map((s) => s.durationMs).sort((a, b) => a - b);
  let errorCount = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let estimatedCostUsd = 0;

  for (const s of spans) {
    if (s.isError) errorCount += 1;
    promptTokens += s.promptTokens;
    completionTokens += s.completionTokens;
    estimatedCostUsd += s.estimatedCostUsd;
  }

  const count = spans.length;
  return {
    spans: count,
    errorCount,
    errorRate: count > 0 ? Number((errorCount / count).toFixed(4)) : 0,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
  };
}

/**
 * Bounded OTLP-style GenAI trace and span collector.
 */
export class TraceCollector {
  /**
   * @param {{ maxTraces?: number, pricingTable?: Record<string, { inputPer1M: number, outputPer1M: number }> }} [options]
   */
  constructor({ maxTraces = 1000, pricingTable = DEFAULT_MODEL_PRICING } = {}) {
    if (!Number.isInteger(maxTraces) || maxTraces < 1) {
      throw new Error('maxTraces must be a positive integer');
    }
    this.maxTraces = maxTraces;
    this.pricingTable = { ...DEFAULT_MODEL_PRICING, ...pricingTable };
    /** @type {Map<string, { traceId: string, createdAt: number, spans: Array<object> }>} */
    this.traces = new Map();
    this.evictedTraces = 0;
  }

  estimateSpanCostUsd(model, promptTokens, completionTokens) {
    const rates = this.pricingTable[model] || this.pricingTable.default;
    const cost = (promptTokens / 1e6) * rates.inputPer1M + (completionTokens / 1e6) * rates.outputPer1M;
    return Number(cost.toFixed(8));
  }

  /**
   * Normalize either OTLP `resourceSpans` or flat `{ spans }` into collector span records.
   * @param {unknown} payload
   */
  ingest(payload) {
    if (!payload || typeof payload !== 'object') {
      throw new Error('Trace payload must be a JSON object');
    }

    const rawEntries = [];
    if (Array.isArray(payload.resourceSpans)) {
      for (const rs of payload.resourceSpans) {
        const resAttrs = normalizeAttributes(rs?.resource?.attributes);
        const scopeSpans = Array.isArray(rs?.scopeSpans) ? rs.scopeSpans : [];
        for (const ss of scopeSpans) {
          const spans = Array.isArray(ss?.spans) ? ss.spans : [];
          for (const span of spans) {
            rawEntries.push({ span, resourceAttrs: resAttrs });
          }
        }
      }
    } else if (Array.isArray(payload.spans)) {
      const resAttrs = normalizeAttributes(payload.resource?.attributes);
      for (const span of payload.spans) {
        rawEntries.push({ span, resourceAttrs: resAttrs });
      }
    } else {
      throw new Error("Payload must include 'resourceSpans' or 'spans' array");
    }

    let acceptedSpans = 0;
    let rejectedSpans = 0;
    const touchedTraces = new Set();

    for (const { span, resourceAttrs } of rawEntries) {
      if (!span || typeof span !== 'object' || typeof span.traceId !== 'string' || !span.traceId.trim()) {
        rejectedSpans += 1;
        continue;
      }

      const traceId = span.traceId.trim();
      const spanId = typeof span.spanId === 'string' && span.spanId.trim() ? span.spanId.trim() : `span-${acceptedSpans + 1}`;
      const spanAttrs = normalizeAttributes(span.attributes);
      const attrs = { ...resourceAttrs, ...spanAttrs };

      const model = String(
        attrs['gen_ai.response.model'] ||
          attrs['gen_ai.request.model'] ||
          attrs.model ||
          'unknown'
      );
      const tenantId = String(attrs['tenant.id'] || attrs.tenant_id || attrs['service.tenant'] || 'default');
      const promptTokens = Math.max(
        0,
        toFiniteNumber(attrs['gen_ai.usage.input_tokens'] ?? attrs['gen_ai.usage.prompt_tokens'] ?? attrs.prompt_tokens, 0)
      );
      const completionTokens = Math.max(
        0,
        toFiniteNumber(
          attrs['gen_ai.usage.output_tokens'] ?? attrs['gen_ai.usage.completion_tokens'] ?? attrs.completion_tokens,
          0
        )
      );
      const durationMs = computeDurationMs(span);
      const explicitCost = attrs['gen_ai.usage.cost_usd'];
      const estimatedCostUsd =
        typeof explicitCost === 'number' && Number.isFinite(explicitCost) && explicitCost >= 0
          ? explicitCost
          : this.estimateSpanCostUsd(model, promptTokens, completionTokens);

      const record = {
        traceId,
        spanId,
        parentSpanId: typeof span.parentSpanId === 'string' ? span.parentSpanId : null,
        name: typeof span.name === 'string' && span.name ? span.name : 'llm.span',
        model,
        tenantId,
        durationMs: Number(durationMs.toFixed(3)),
        promptTokens,
        completionTokens,
        estimatedCostUsd,
        isError: isErrorSpan(span),
        statusMessage: span.status?.message ? String(span.status.message) : null,
        attributes: attrs,
      };

      if (!this.traces.has(traceId)) {
        while (this.traces.size >= this.maxTraces) {
          const oldestTraceId = this.traces.keys().next().value;
          this.traces.delete(oldestTraceId);
          this.evictedTraces += 1;
        }
        this.traces.set(traceId, { traceId, createdAt: Date.now(), spans: [] });
      }

      this.traces.get(traceId).spans.push(record);
      acceptedSpans += 1;
      touchedTraces.add(traceId);
    }

    return {
      acceptedSpans,
      rejectedSpans,
      acceptedTraces: touchedTraces.size,
      activeTraces: this.traces.size,
    };
  }

  getTrace(traceId) {
    const entry = this.traces.get(traceId);
    if (!entry) return null;
    const summary = aggregateBucket(entry.spans);
    return {
      traceId: entry.traceId,
      spanCount: entry.spans.length,
      hasError: summary.errorCount > 0,
      p50LatencyMs: summary.p50LatencyMs,
      p95LatencyMs: summary.p95LatencyMs,
      promptTokens: summary.promptTokens,
      completionTokens: summary.completionTokens,
      totalTokens: summary.totalTokens,
      estimatedCostUsd: summary.estimatedCostUsd,
      spans: entry.spans,
    };
  }

  getStats({ tenantId, model } = {}) {
    const matchingSpans = [];
    for (const trace of this.traces.values()) {
      for (const span of trace.spans) {
        if (tenantId && span.tenantId !== tenantId) continue;
        if (model && span.model !== model) continue;
        matchingSpans.push(span);
      }
    }

    const byModelMap = new Map();
    const byTenantMap = new Map();
    for (const span of matchingSpans) {
      if (!byModelMap.has(span.model)) byModelMap.set(span.model, []);
      byModelMap.get(span.model).push(span);
      if (!byTenantMap.has(span.tenantId)) byTenantMap.set(span.tenantId, []);
      byTenantMap.get(span.tenantId).push(span);
    }

    const byModel = {};
    for (const key of Array.from(byModelMap.keys()).sort()) {
      byModel[key] = aggregateBucket(byModelMap.get(key));
    }

    const byTenant = {};
    for (const key of Array.from(byTenantMap.keys()).sort()) {
      byTenant[key] = aggregateBucket(byTenantMap.get(key));
    }

    const overall = aggregateBucket(matchingSpans);
    return {
      activeTraces: this.traces.size,
      evictedTraces: this.evictedTraces,
      maxTraces: this.maxTraces,
      totalSpans: overall.spans,
      errorSpans: overall.errorCount,
      errorRate: overall.errorRate,
      p50LatencyMs: overall.p50LatencyMs,
      p95LatencyMs: overall.p95LatencyMs,
      promptTokens: overall.promptTokens,
      completionTokens: overall.completionTokens,
      totalTokens: overall.totalTokens,
      estimatedCostUsd: overall.estimatedCostUsd,
      byModel,
      byTenant,
    };
  }

  getHealthCounts() {
    let totalSpans = 0;
    for (const trace of this.traces.values()) {
      totalSpans += trace.spans.length;
    }
    return {
      activeTraces: this.traces.size,
      evictedTraces: this.evictedTraces,
      totalSpans,
      maxTraces: this.maxTraces,
    };
  }
}
