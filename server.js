#!/usr/bin/env node
import os from 'node:os';
import { loadConfig } from './backend/config.js';
import { createWiFiGuardServer } from './backend/app.js';

const config = loadConfig();

function lanAddresses(port) {
  const urls = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) urls.push(`http://${entry.address}:${port}`);
    }
  }
  return urls;
}

async function main() {
  const instance = createWiFiGuardServer({ config });
  const address = await instance.listen();
  const port = typeof address === 'object' && address ? address.port : config.port;
  console.log('');
  console.log('  WiFiGuard Local Agent is running');
  console.log(`  Local:   http://localhost:${port}`);
  for (const url of lanAddresses(port)) console.log(`  Network: ${url}`);
  console.log(`  Firewall mode: ${config.firewallMode} · Poll every ${Math.round(config.pollIntervalMs / 1000)}s`);
  console.log('  Open the Local URL in a browser, or install it from the browser menu.');
  console.log('');

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(`\n[wifiguard] ${signal} received, shutting down…`);
    try {
      await instance.close();
    } catch (error) {
      console.error('[wifiguard] error during shutdown:', error?.message ?? error);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error('[wifiguard] failed to start:', error?.message ?? error);
  process.exit(1);
});
