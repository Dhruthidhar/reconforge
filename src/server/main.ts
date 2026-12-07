import { randomUUID, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import { config, publicUrl } from '../config.ts';
import { buildMcpServer } from './mcp.ts';
import { mountWeb } from './web.ts';

const log = (msg: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${msg}`);

if (!config.mcpToken) {
  console.error('RECONFORGE_MCP_TOKEN is not set. Run `npm run setup` first (it writes one to .env).');
  process.exit(1);
}

const app = express();
app.disable('x-powered-by');

const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
app.use((req, res, next) => {
  // DNS-rebinding guard: only answer to loopback host names.
  const host = (req.headers.host ?? '').replace(/:\d+$/, '');
  if (!LOCAL.has(host)) {
    res.status(403).send('forbidden host');
    return;
  }
  next();
});

const auth = (req: Request, res: Response, next: NextFunction) => {
  const header = req.headers.authorization ?? '';
  const presented = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '');
  const expected = Buffer.from(config.mcpToken);
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    res.status(401).json({ error: 'invalid or missing bearer token' });
    return;
  }
  next();
};

const sessions = new Map<string, { transport: StreamableHTTPServerTransport; server: McpServer }>();

app.post('/mcp', auth, express.json({ limit: '8mb' }), async (req, res) => {
  try {
    const id = req.headers['mcp-session-id'];
    const existing = typeof id === 'string' ? sessions.get(id) : undefined;
    if (existing) {
      await existing.transport.handleRequest(req, res, req.body);
      return;
    }
    if (!isInitializeRequest(req.body)) {
      res.status(400).json({ jsonrpc: '2.0', error: { code: -32000, message: 'No valid MCP session; send initialize first' }, id: null });
      return;
    }
    const server = buildMcpServer(log);
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        sessions.set(sid, { transport, server });
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    log(`MCP POST failed: ${(error as Error).message}`);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: String((error as Error).message) }, id: null });
  }
});
const bySession = async (req: Request, res: Response) => {
  const id = req.headers['mcp-session-id'];
  const existing = typeof id === 'string' ? sessions.get(id) : undefined;
  if (!existing) {
    res.status(400).send('unknown MCP session');
    return;
  }
  await existing.transport.handleRequest(req, res);
};
app.get('/mcp', auth, bySession);
app.delete('/mcp', auth, bySession);
app.get('/health', (_req, res) => {
  res.json({ ok: true, server: config.mcpServerName, sessions: sessions.size });
});

mountWeb(app);

app.listen(config.port, config.host, () => {
  log(`ReconForge MCP server: ${publicUrl()}/mcp`);
  log(`ReconForge desk (load inputs, view reports): ${publicUrl()}/`);
  log(`TrueForge: ${config.trueforgeUrl}`);
});
