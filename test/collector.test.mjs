import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { test } from 'node:test';
import { TraceCollector, createCollectorServer, normalizeAttributes } from '../src/index.mjs';

function createSocketPair() {
  let a;
  let b;
  const makeEnd = (getPeer) => {
    const sock = new Duplex({
      read() {},
      write(chunk, encoding, callback) {
        const peer = getPeer();
        if (!peer.destroyed) {
          peer.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
        }
        callback();
      },
      final(callback) {
        const peer = getPeer();
        if (!peer.destroyed) peer.push(null);
        callback();
      },
      destroy(err, callback) {
        const peer = getPeer();
        queueMicrotask(() => {
          if (!peer.destroyed) {
            peer.push(null);
            peer.destroy();
          }
        });
        callback(err);
      },
    });
    sock.setNoDelay = () => sock;
    sock.setTimeout = () => sock;
    sock.remoteAddress = '127.0.0.1';
    sock.remotePort = 0;
    return sock;
  };
  a = makeEnd(() => b);
  b = makeEnd(() => a);
  return [a, b];
}

function createHttpClient(server) {
  function request(method, path, body = undefined) {
    return new Promise((resolve, reject) => {
      const [clientSock, serverSock] = createSocketPair();
      server.httpServer.emit('connection', serverSock);

      let raw = Buffer.alloc(0);
      clientSock.on('error', reject);
      clientSock.on('data', (chunk) => {
        raw = Buffer.concat([raw, chunk]);
      });
      clientSock.on('end', () => {
        const text = raw.toString('utf8');
        const splitIdx = text.indexOf('\r\n\r\n');
        if (splitIdx === -1) {
          reject(new Error(`Malformed HTTP response: ${text}`));
          return;
        }
        const head = text.slice(0, splitIdx);
        const bodyStr = text.slice(splitIdx + 4);
        const match = /^HTTP\/1\.1\s+(\d{3})/.exec(head);
        const status = match ? Number(match[1]) : 0;
        resolve({ status, body: bodyStr ? JSON.parse(bodyStr) : null });
      });

      const bodyBuf =
        body === undefined
          ? Buffer.alloc(0)
          : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
      const reqLines = [
        `${method} ${path} HTTP/1.1`,
        'Host: 127.0.0.1',
        'Connection: close',
        ...(body !== undefined
          ? ['Content-Type: application/json', `Content-Length: ${bodyBuf.length}`]
          : []),
        '',
        '',
      ];
      clientSock.write(reqLines.join('\r\n'));
      if (bodyBuf.length > 0) clientSock.write(bodyBuf);
    });
  }

  return { request };
}

test('normalizeAttributes decodes OTLP attribute arrays and plain objects', () => {
  const attrs = normalizeAttributes([
    { key: 'gen_ai.request.model', value: { stringValue: 'gpt-4o-mini' } },
    { key: 'gen_ai.usage.input_tokens', value: { intValue: '120' } },
    { key: 'temperature', value: { doubleValue: 0.2 } },
    { key: 'cached', value: { boolValue: true } },
  ]);
  assert.deepEqual(attrs, {
    'gen_ai.request.model': 'gpt-4o-mini',
    'gen_ai.usage.input_tokens': 120,
    temperature: 0.2,
    cached: true,
  });
});

test('POST /v1/traces, GET /v1/stats, GET /v1/traces/:traceId, and GET /health integration', async () => {
  const server = createCollectorServer({ maxTraces: 100 });
  const bound = await server.listen(0, '127.0.0.1');
  assert.ok(bound.port > 0);
  const client = createHttpClient(server);

  try {
    const health0 = await client.request('GET', '/health');
    assert.equal(health0.status, 200);
    assert.equal(health0.body.status, 'ok');
    assert.equal(health0.body.activeTraces, 0);

    // OTLP resourceSpans payload with two spans across trace-1 and trace-2
    const otlpPayload = {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'tenant.id', value: { stringValue: 'acme' } }],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 'trace-1',
                  spanId: 'span-1',
                  name: 'chat gpt-4o-mini',
                  startTimeUnixNano: '1000000000',
                  endTimeUnixNano: '1120000000', // 120 ms
                  attributes: [
                    { key: 'gen_ai.request.model', value: { stringValue: 'gpt-4o-mini' } },
                    { key: 'gen_ai.usage.input_tokens', value: { intValue: 1000 } },
                    { key: 'gen_ai.usage.output_tokens', value: { intValue: 500 } },
                  ],
                },
                {
                  traceId: 'trace-2',
                  spanId: 'span-2',
                  name: 'chat claude-3-5-sonnet',
                  durationMs: 300,
                  status: { code: 'STATUS_CODE_ERROR', message: 'Upstream 429' },
                  attributes: [
                    { key: 'gen_ai.request.model', value: { stringValue: 'claude-3-5-sonnet' } },
                    { key: 'gen_ai.usage.prompt_tokens', value: { intValue: 2000 } },
                    { key: 'gen_ai.usage.completion_tokens', value: { intValue: 100 } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const ingest1 = await client.request('POST', '/v1/traces', otlpPayload);
    assert.equal(ingest1.status, 202);
    assert.equal(ingest1.body.acceptedSpans, 2);
    assert.equal(ingest1.body.acceptedTraces, 2);

    // Append a second child span to trace-1 for another tenant/model check
    const ingest2 = await client.request('POST', '/v1/traces', {
      spans: [
        {
          traceId: 'trace-1',
          spanId: 'span-1b',
          parentSpanId: 'span-1',
          name: 'rerank',
          durationMs: 40,
          attributes: {
            'tenant.id': 'acme',
            'gen_ai.request.model': 'gpt-4o-mini',
            'gen_ai.usage.input_tokens': 500,
            'gen_ai.usage.output_tokens': 0,
          },
        },
        {
          traceId: 'trace-3',
          spanId: 'span-3',
          durationMs: 80,
          attributes: {
            'tenant.id': 'globex',
            'gen_ai.request.model': 'gpt-4o',
            'gen_ai.usage.input_tokens': 1000,
            'gen_ai.usage.output_tokens': 500,
          },
        },
      ],
    });
    assert.equal(ingest2.status, 202);
    assert.equal(ingest2.body.acceptedSpans, 2);

    const stats = await client.request('GET', '/v1/stats');
    assert.equal(stats.status, 200);
    assert.equal(stats.body.activeTraces, 3);
    assert.equal(stats.body.totalSpans, 4);
    assert.equal(stats.body.errorSpans, 1);
    assert.equal(stats.body.errorRate, 0.25);
    assert.equal(stats.body.promptTokens, 4500);
    assert.equal(stats.body.completionTokens, 1100);
    assert.equal(stats.body.p50LatencyMs, 100); // sorted [40, 80, 120, 300] -> (80+120)/2
    assert.ok(stats.body.byModel['gpt-4o-mini']);
    assert.equal(stats.body.byModel['gpt-4o-mini'].spans, 2);
    assert.equal(stats.body.byTenant.acme.spans, 3);
    assert.equal(stats.body.byTenant.globex.spans, 1);

    // Filtered stats query
    const acmeStats = await client.request('GET', '/v1/stats?tenantId=acme&model=gpt-4o-mini');
    assert.equal(acmeStats.status, 200);
    assert.equal(acmeStats.body.totalSpans, 2);
    assert.equal(acmeStats.body.promptTokens, 1500);
    assert.equal(acmeStats.body.completionTokens, 500);

    // Trace lookup
    const trace1 = await client.request('GET', '/v1/traces/trace-1');
    assert.equal(trace1.status, 200);
    assert.equal(trace1.body.spanCount, 2);
    assert.equal(trace1.body.hasError, false);
    assert.equal(trace1.body.spans[1].parentSpanId, 'span-1');

    const missingTrace = await client.request('GET', '/v1/traces/nope');
    assert.equal(missingTrace.status, 404);
  } finally {
    await server.shutdown();
  }
});

test('bounded ring buffer evicts oldest traces and rejects malformed or oversized requests', async () => {
  const collector = new TraceCollector({ maxTraces: 2 });
  const server = createCollectorServer({ collector, maxBodyBytes: 256 });
  const client = createHttpClient(server);

  try {
    await client.request('POST', '/v1/traces', { spans: [{ traceId: 't1', durationMs: 10 }] });
    await client.request('POST', '/v1/traces', { spans: [{ traceId: 't2', durationMs: 20 }] });
    await client.request('POST', '/v1/traces', { spans: [{ traceId: 't3', durationMs: 30 }] });

    const health = await client.request('GET', '/health');
    assert.equal(health.body.activeTraces, 2);
    assert.equal(health.body.evictedTraces, 1);

    const t1Res = await client.request('GET', '/v1/traces/t1');
    assert.equal(t1Res.status, 404);
    const t3Res = await client.request('GET', '/v1/traces/t3');
    assert.equal(t3Res.status, 200);

    const badJson = await client.request('POST', '/v1/traces', '{bad json');
    assert.equal(badJson.status, 400);

    const emptyBody = await client.request('POST', '/v1/traces', '   ');
    assert.equal(emptyBody.status, 400);

    const oversized = await client.request('POST', '/v1/traces', {
      spans: [{ traceId: 't4', attributes: { pad: 'x'.repeat(400) } }],
    });
    assert.equal(oversized.status, 413);

    const notFound = await client.request('GET', '/unknown');
    assert.equal(notFound.status, 404);
  } finally {
    await server.shutdown();
  }
});
