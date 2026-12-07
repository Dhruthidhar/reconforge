import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from './server/workspace.ts';

/** Reads .env (KEY=VALUE lines) without overriding variables already set in the environment. */
export function loadEnv(file = path.join(ROOT, '.env')): void {
  if (!existsSync(file)) return;
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnv();

export const config = {
  trueforgeUrl: (process.env.TRUEFORGE_BASE_URL || 'http://localhost:8790').replace(/\/+$/, ''),
  host: process.env.RECONFORGE_HOST || '127.0.0.1',
  port: Number(process.env.RECONFORGE_PORT || 8791),
  get mcpToken(): string {
    return process.env.RECONFORGE_MCP_TOKEN || '';
  },
  agentName: process.env.RECONFORGE_AGENT_NAME || 'gst-itc-reconciler',
  mcpServerName: 'reconforge',
};

export const publicUrl = () => `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}`;
