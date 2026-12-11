import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createLogger } from 'forge-core';
import { createApp, createInstallationTokenCache } from 'forge-core/github';
import { createFetchClient } from 'forge-core/http';
import { helloHandlers } from './hello.ts';

// Starts the hello app. Settings come from the environment; see docs/hello-app.md.

function setting(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') {
    console.error(`hello-app: set ${name} (see docs/hello-app.md)`);
    process.exit(1);
  }
  return value.trim();
}

function readKey(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unreadable';
    console.error(`hello-app: cannot read PRIVATE_KEY_PATH (${code}); give the full path to the .pem file`);
    process.exit(1);
  }
}

const appId = setting('APP_ID');
const privateKey = readKey(setting('PRIVATE_KEY_PATH'));
const secret = setting('WEBHOOK_SECRET');
const botLogin = setting('BOT_LOGIN');
const port = Number(process.env['PORT'] ?? '3000');
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error('hello-app: PORT must be a port number');
  process.exit(1);
}

const log = createLogger();
const http = createFetchClient();
const tokens = createInstallationTokenCache({ http, appId, privateKey });
if (!tokens.ok) {
  console.error(`hello-app: ${tokens.error.message}`);
  process.exit(1);
}
const app = createApp({ secret, handlers: helloHandlers(botLogin), github: { http, tokens: tokens.value }, log });

createServer(app).listen(port, '127.0.0.1', () => {
  log.info('hello-app listening on 127.0.0.1', { port });
});
