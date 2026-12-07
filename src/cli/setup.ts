/**
 * One-shot provisioning: writes .env (with a fresh MCP token) if needed, then
 * registers the model providers, the ReconForge MCP server, the GST skill
 * (natively when TrueForge has a sandbox) and the gst-itc-reconciler agent
 * with TrueForge. Safe to re-run.  Usage: npm run setup
 */
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from '../server/workspace.ts';
import { config, loadEnv, publicUrl } from '../config.ts';
import { listSkills } from '../server/mcp.ts';

const ENV_FILE = path.join(ROOT, '.env');
const log = (msg: string) => console.log(msg);

function ensureEnv(): void {
  if (!existsSync(ENV_FILE)) {
    copyFileSync(path.join(ROOT, '.env.example'), ENV_FILE);
    log('created .env from .env.example');
  }
  let text = readFileSync(ENV_FILE, 'utf8');
  if (!/^RECONFORGE_MCP_TOKEN=\S+/m.test(text)) {
    const token = randomBytes(24).toString('hex');
    text = /^RECONFORGE_MCP_TOKEN=.*$/m.test(text) ? text.replace(/^RECONFORGE_MCP_TOKEN=.*$/m, `RECONFORGE_MCP_TOKEN=${token}`) : `${text.trimEnd()}\nRECONFORGE_MCP_TOKEN=${token}\n`;
    writeFileSync(ENV_FILE, text);
    process.env.RECONFORGE_MCP_TOKEN = token;
    log('generated RECONFORGE_MCP_TOKEN in .env');
  }
  loadEnv(ENV_FILE);
}

async function api<T = unknown>(method: string, route: string, body?: unknown): Promise<T> {
  const res = await fetch(`${config.trueforgeUrl}${route}`, {
    method,
    headers: { 'content-type': 'application/json', ...(process.env.TRUEFORGE_API_KEY ? { authorization: `Bearer ${process.env.TRUEFORGE_API_KEY}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}: ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

interface ProviderSpec {
  role: 'primary' | 'fallback';
  manifest: Record<string, unknown>;
  modelRef: string;
}

function provider(role: 'primary' | 'fallback'): ProviderSpec | { role: string; skipped: string } {
  const P = role.toUpperCase();
  const get = (k: string) => (process.env[`${P}_${k}`] ?? '').trim();
  const type = get('PROVIDER_TYPE') || 'custom';
  const modelId = get('MODEL_ID');
  const apiKey = get('API_KEY');
  const baseUrl = get('BASE_URL');
  if (!modelId) return { role, skipped: `${P}_MODEL_ID is empty` };
  if (!apiKey) return { role, skipped: `${P}_API_KEY is empty` };
  if (type === 'custom' && !baseUrl) return { role, skipped: `${P}_BASE_URL is empty (custom providers need an OpenAI-compatible base URL)` };
  const name = type === 'custom' ? `reconforge-${role}` : type;
  const properties: Record<string, unknown> = {};
  const ctx = Number(get('CONTEXT_LENGTH'));
  if (ctx > 0) properties.context_length = ctx;
  const maxOut = Number(get('MAX_OUTPUT_TOKENS'));
  if (maxOut > 0) properties.max_output_tokens = maxOut;
  const manifest: Record<string, unknown> = { type, models: [{ name: role, model_id: modelId, properties }], auth: { api_key: apiKey } };
  if (type === 'custom') manifest.name = name;
  if (baseUrl) manifest.base_url = baseUrl;
  return { role, manifest, modelRef: `${name}/${role}` };
}

async function main(): Promise<void> {
  ensureEnv();
  try {
    await api('GET', '/api/v1/capabilities');
  } catch {
    console.error(`TrueForge is not reachable at ${config.trueforgeUrl}. Start it in another terminal with: npm run trueforge`);
    process.exit(1);
  }

  const refs: Partial<Record<'primary' | 'fallback', string>> = {};
  for (const role of ['primary', 'fallback'] as const) {
    const p = provider(role);
    if ('skipped' in p) {
      log(`skipped ${role} model: ${p.skipped}`);
      continue;
    }
    await api('PUT', '/api/v1/settings/model-providers', { manifest: p.manifest });
    refs[role] = p.modelRef;
    log(`registered ${role} model ${p.modelRef} (${(p.manifest.models as Array<{ model_id: string }>)[0]!.model_id})`);
  }
  if (!refs.primary) {
    console.error('No primary model. Fill PRIMARY_* in .env (see .env.example) and run npm run setup again.');
    process.exit(1);
  }

  const mcpUrl = `${publicUrl()}/mcp`;
  await api('PUT', '/api/v1/settings/mcp-servers', {
    manifest: {
      type: 'remote',
      name: config.mcpServerName,
      url: mcpUrl,
      description: 'ReconForge GST ITC reconciliation tools: inspect inputs, deterministic reconciliation with file:line citations, source rows, GSTIN check, approval-gated supplier e-mails and ITC-hold journal, traceability-checked report.',
      auth: { type: 'header', headers: { Authorization: `Bearer ${config.mcpToken}` } },
    },
  });
  log(`registered MCP server ${config.mcpServerName} -> ${mcpUrl}`);

  // Optional cloud sandbox (Daytona): needed by TrueForge for native skills and Code Mode.
  let sandboxEnv: string | undefined;
  const daytonaKey = (process.env.DAYTONA_API_KEY ?? '').trim();
  if (daytonaKey) {
    await api('PUT', '/api/v1/settings/sandbox-providers', {
      manifest: { type: 'daytona', auth: { api_key: daytonaKey }, exec_timeout_ms: 60000, auto_stop_interval_in_minutes: 5, auto_archive_interval_in_minutes: 60, auto_delete_interval_in_minutes: 1440 },
    });
    sandboxEnv = 'reconforge';
    const envManifest = { name: sandboxEnv, description: 'Sandbox for the gst-itc-reconciler agent (skills).' };
    try {
      await api('POST', '/api/v1/sandbox-environments', { manifest: envManifest });
    } catch (error) {
      if (!/exist|409|conflict/i.test((error as Error).message)) throw error;
    }
    log(`registered Daytona sandbox provider and environment "${sandboxEnv}"`);
  }

  const caps = await api<{ data: { skill?: { enabled: boolean; reason?: string }; sandbox?: { enabled: boolean } } }>('GET', '/api/v1/capabilities');
  const skills = listSkills();
  const gitUrl = (process.env.SKILLS_GIT_URL ?? '').trim();
  const native: string[] = [];
  if (caps.data.skill?.enabled && gitUrl) {
    for (const s of skills) {
      await api('PUT', '/api/v1/settings/skills', {
        manifest: { type: 'git', name: s.name, url: gitUrl, ref: process.env.SKILLS_GIT_REF || 'main', path: `trueforge/skills/${s.name}`, description: s.description },
      });
      native.push(s.name);
    }
    log(`registered native TrueForge skills: ${native.join(', ')}`);
  } else {
    log(`skills served through the MCP load_skill tool (${caps.data.skill?.enabled ? 'SKILLS_GIT_URL is empty' : caps.data.skill?.reason ?? 'TrueForge skills disabled'})`);
  }

  const definition = JSON.parse(readFileSync(path.join(ROOT, 'trueforge', 'agent.json'), 'utf8'));
  const skillHint = native.length
    ? 'If a category or rule is unclear, use the gst-itc-reconciliation skill.'
    : 'If a category or rule is unclear, call load_skill with name "gst-itc-reconciliation".';
  definition.manifest.model.name = refs.primary;
  definition.manifest.instructions = readFileSync(path.join(ROOT, 'trueforge', 'instructions.md'), 'utf8').replace('{{SKILL_HINT}}', skillHint);
  definition.manifest.skills = native.map((name) => ({ name, preload: false }));
  const useSandbox = Boolean(caps.data.sandbox?.enabled && native.length);
  definition.manifest.config.sandbox = useSandbox ? { enabled: true, file_downloads: false, ...(sandboxEnv ? { environment_name: sandboxEnv } : {}) } : { enabled: false, file_downloads: false };
  definition.name = config.agentName;

  const list = await api<{ data: Array<{ id: string; name: string }> }>('GET', `/api/v1/agents?agent_name=${encodeURIComponent(config.agentName)}&limit=50`);
  const existing = list.data.find((a) => a.name === config.agentName);
  if (existing) {
    await api('PUT', `/api/v1/agents/${encodeURIComponent(existing.id)}`, { description: definition.description, manifest: definition.manifest });
    log(`updated agent ${config.agentName} (${existing.id}) on ${refs.primary}`);
  } else {
    const created = await api<{ data: { id: string } }>('POST', '/api/v1/agents', definition);
    log(`created agent ${config.agentName} (${created.data.id}) on ${refs.primary}`);
  }

  // Monthly run: GSTR-2B is generated on the 14th. The schedule starts paused; "Run now" in
  // TrueForge's Schedules page (or activating it) starts a session that waits for approvals.
  const schedule = {
    agent_name: config.agentName,
    name: 'monthly-itc-reconciliation',
    manifest: { task: 'Reconcile GST ITC for case current-month', cron: '0 9 14 * *', timezone: 'Asia/Kolkata', status: 'paused' },
  };
  try {
    const existingSchedules = await api<{ data: Array<{ id: string; name: string }> }>('GET', '/api/v1/schedules?limit=25');
    const found = existingSchedules.data.find((s) => s.name === schedule.name);
    if (found) await api('PUT', `/api/v1/schedules/${encodeURIComponent(found.id)}`, { manifest: schedule.manifest });
    else await api('POST', '/api/v1/schedules', schedule);
    log(`schedule ${schedule.name}: 09:00 IST on the 14th of every month (paused; activate or "Run now" in TrueForge)`);
  } catch (error) {
    log(`schedule not created: ${(error as Error).message}`);
  }

  log('');
  log('Ready. Next:');
  log('  npm start                      # ReconForge MCP server + desk (keep it running)');
  log(`  open ${config.trueforgeUrl}  # New chat -> agent "${config.agentName}" -> "Reconcile GST ITC for case sample-1-normal"`);
  if (refs.fallback) log(`  fallback model ${refs.fallback} is registered: pick it in TrueForge's model menu if the primary is down`);
}

main().catch((error) => {
  console.error(`setup failed: ${(error as Error).message}`);
  process.exit(1);
});
