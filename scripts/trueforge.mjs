// Starts the TrueForge agent server (pinned version) with the outbound-URL
// guard opened for loopback only, so it can reach the local ReconForge MCP
// server. Usage: npm run trueforge   (leave it running in its own terminal)
import { spawn } from 'node:child_process';

const VERSION = process.env.TRUEFORGE_VERSION || '0.188.0';
const env = { ...process.env, OUTBOUND_URL_ALLOWED_HOSTS: process.env.OUTBOUND_URL_ALLOWED_HOSTS || '["localhost","127.0.0.1"]' };
console.log(`starting TrueForge ${VERSION} on http://localhost:8790 (Ctrl+C to stop)`);
const child = spawn('npx', ['-y', `@truefoundry/trueforge@${VERSION}`], { stdio: 'inherit', env, shell: process.platform === 'win32' });
child.on('exit', (code) => process.exit(code ?? 0));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
