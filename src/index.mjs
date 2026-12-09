import { pathToFileURL } from 'node:url';
import { createCollectorServer } from './server.mjs';

export { DEFAULT_MODEL_PRICING, TraceCollector, normalizeAttributes, percentile } from './collector.mjs';
export { createCollectorServer } from './server.mjs';

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number(process.env.PORT || 4318);
  const host = process.env.HOST || '127.0.0.1';
  const maxTraces = Number(process.env.MAX_TRACES || 1000);

  const server = createCollectorServer({ maxTraces });
  const bound = await server.listen(port, host);
  console.log(`otel-llm-trace-collector listening on http://${bound.host}:${bound.port}`);

  const stop = async () => {
    await server.shutdown();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
