import { createServer } from 'node:http';
import { TraceCollector } from './collector.mjs';

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function readJsonBody(req, maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBodyBytes) {
        settled = true;
        const err = new Error(`Payload exceeds maxBodyBytes (${maxBodyBytes})`);
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks, size).toString('utf8');
      if (!raw.trim()) {
        const err = new Error('Request body cannot be empty');
        err.statusCode = 400;
        reject(err);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

/**
 * Create an HTTP server exposing OTLP-style GenAI trace ingestion & analytics routes.
 * @param {{
 *   collector?: TraceCollector,
 *   maxTraces?: number,
 *   maxBodyBytes?: number,
 *   pricingTable?: Record<string, { inputPer1M: number, outputPer1M: number }>
 * }} [options]
 */
export function createCollectorServer(options = {}) {
  const collector =
    options.collector ||
    new TraceCollector({
      maxTraces: options.maxTraces ?? 1000,
      pricingTable: options.pricingTable,
    });
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const startedAt = Date.now();
  let shuttingDown = false;

  const httpServer = createServer(async (req, res) => {
    if (shuttingDown) {
      sendJson(res, 503, { error: 'Server shutting down' });
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      const counts = collector.getHealthCounts();
      sendJson(res, 200, {
        status: 'ok',
        uptimeSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(3)),
        ...counts,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/v1/traces') {
      let body;
      try {
        body = await readJsonBody(req, maxBodyBytes);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { error: err.message });
        return;
      }

      try {
        const summary = collector.ingest(body);
        sendJson(res, 202, summary);
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/v1/stats') {
      const tenantId = url.searchParams.get('tenantId') || undefined;
      const model = url.searchParams.get('model') || undefined;
      sendJson(res, 200, collector.getStats({ tenantId, model }));
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/v1/traces/')) {
      const traceId = decodeURIComponent(pathname.slice('/v1/traces/'.length));
      if (!traceId) {
        sendJson(res, 400, { error: 'Missing traceId' });
        return;
      }
      const trace = collector.getTrace(traceId);
      if (!trace) {
        sendJson(res, 404, { error: `Trace '${traceId}' not found` });
        return;
      }
      sendJson(res, 200, trace);
      return;
    }

    sendJson(res, 404, { error: 'Not Found' });
  });

  async function listen(port = 0, host = '127.0.0.1') {
    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(port, host, () => {
        httpServer.off('error', reject);
        resolve();
      });
    });
    const addr = httpServer.address();
    return {
      host: typeof addr === 'string' ? host : addr.address,
      port: typeof addr === 'string' ? port : addr.port,
    };
  }

  async function shutdown() {
    shuttingDown = true;
    httpServer.closeIdleConnections?.();
    await new Promise((resolve) => {
      httpServer.close(() => resolve());
    });
  }

  return {
    collector,
    httpServer,
    listen,
    shutdown,
  };
}
