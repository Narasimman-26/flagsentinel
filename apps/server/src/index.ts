import { loadConfig } from './config.js';
import { buildApp } from './app.js';

const config = loadConfig();
const ctx = await buildApp(config);

await ctx.app.listen({ port: config.PORT, host: '0.0.0.0' });
console.log(`FlagSentinel listening on http://localhost:${config.PORT}`);

const shutdown = async () => {
  ctx.guardLoop.stop();
  await ctx.demo.close();
  await ctx.app.close();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
