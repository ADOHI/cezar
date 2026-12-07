// After npm run build, from the repo root:
// node --import tsx packages/cezar/src/core/__fixtures__/codex/native-windows-manager.mts [--github]
// The native Codex binary talks to a loopback Responses fixture, so this uses no model credentials.
// --github also checks an authenticated read of a public repository through the host gh client.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

assert.equal(process.platform, 'win32');
const github = process.argv.includes('--github');
const root = mkdtempSync(join(homedir(), 'cez-live-manager-'));
const home = join(root, 'cezar');
const account = join(root, 'account');
const repo = join(root, 'repo');
mkdirSync(account);
mkdirSync(repo);
execFileSync('git', ['init', '-q'], { cwd: repo, timeout: 5000 });
const outputs = new Map<string, string>();
const command = (text: string) => ({ tool: 'Bash', command: text });
const steps = [
  ['Read', { tool: 'Read', path: 'fixture.txt' }],
  ['Grep', { tool: 'Grep', pattern: 'native-manager-marker' }],
  ['cez-manager', command('cez-manager status --json')],
  ['gh write denial', command('gh pr merge 1')],
  ['cmd denial', command('cmd /c whoami')],
  ['PowerShell denial', command('powershell -c whoami')],
  ['chain denial', command('cez-manager status && cmd /c whoami')],
  ['outside denial', { tool: 'Read', path: join(root, 'outside.txt') }],
] as const;
const calls = [...steps, ...(github ? [['gh read', command('gh pr list --repo open-mercato/cezar --limit 1 --json number')]] as const : [])];
writeFileSync(join(root, 'outside.txt'), 'out-of-root-marker');
let seen = 0;
let active = 0;
const model = createServer(async (req, res) => {
  try {
    let data = '';
    for await (const chunk of req) data += chunk;
    if (!req.url?.includes('/responses')) { res.writeHead(404).end('{}'); return; }
    const body = JSON.parse(data);
    const surface = (body.tools ?? []).map((tool: { name?: string; type: string }) => tool.name ?? tool.type);
    const isManager = surface.includes('cezar_read');
    if (isManager) {
      assert(!surface.includes('exec_command'));
      for (const item of body.input ?? []) if (item.type === 'function_call_output') {
        outputs.set(item.call_id, typeof item.output === 'string' ? item.output : JSON.stringify(item.output));
      }
    }
    const step = isManager ? calls[active++] : undefined;
    const id = `resp_${++seen}`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (value: { type: string; [key: string]: unknown }) => res.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`);
    event({ type: 'response.created', response: { id } });
    if (step) event({ type: 'response.output_item.done', item: { type: 'function_call', name: 'cezar_read', arguments: JSON.stringify(step[1]), call_id: `probe_${active - 1}` } });
    else event({ type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg_${seen}`, content: [{ type: 'output_text', text: 'Windows manager fixture complete' }] } });
    event({ type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    res.end();
  } catch (error) {
    console.error(error);
    res.destroy();
  }
});
await new Promise<void>(done => model.listen(0, '127.0.0.1', done));
const address = model.address(); assert(address && typeof address !== 'string');
writeFileSync(join(account, 'config.toml'), `model="gpt-5.5"\nmodel_provider="stub"\n[model_providers.stub]\nname="Local test"\nbase_url="http://127.0.0.1:${address.port}/v1"\nwire_api="responses"\nenv_key="STUB_KEY"\nrequires_openai_auth=false\n`);

const reserve = createServer();
await new Promise<void>(done => reserve.listen(0, '127.0.0.1', done));
const cockpit = reserve.address(); assert(cockpit && typeof cockpit !== 'string');
await new Promise<void>(done => reserve.close(() => done()));
const port = cockpit.port;
const api = `http://127.0.0.1:${port}/api/v1`;
const entry = resolve('packages/cezar/dist/index.js');
const env: NodeJS.ProcessEnv = { ...process.env, CEZ_HOME: home, CODEX_HOME: account, STUB_KEY: 'FAKE', OPENAI_API_KEY: '', CODEX_API_KEY: '', CEZ_NO_BANNER: '1', CEZ_AUTOMATIONS: '0', CEZ_AUTONAME: '0', CEZ_SKILLS_AUTO_UPDATE: '0', CEZ_TELEMETRY: '0', CEZ_DRY_RUN: '0', CEZ_CODEX_NETWORK: github ? '1' : '0', CEZ_MANAGERS: '1' };
delete env.CEZ_API_URL;
delete env.CEZ_CODEX_BIN;
const server = spawn(process.execPath, [entry, 'serve', '--port', String(port), '--no-open'], { cwd: repo, env, windowsHide: true });
const closed = once(server, 'close');
let log = '';
server.stdout?.on('data', chunk => { log += chunk; });
server.stderr?.on('data', chunk => { log += chunk; });

async function waitFor<T>(probe: () => Promise<T | undefined>, timeout = 35_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (server.exitCode !== null) throw new Error(`cockpit exited ${server.exitCode}`);
    const result = await probe();
    if (result !== undefined) return result;
    await sleep(250);
  }
  throw new Error('timed out waiting for the cockpit');
}
async function send(path: string, body?: object) {
  return fetch(api + path, { ...(body ? { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}), signal: AbortSignal.timeout(5000) });
}
try {
  await waitFor(async () => await send('/health').then(r => r.ok ? true : undefined).catch(() => undefined));
  console.log(`PASS: native cezar server listening on loopback port ${port}`);
  const manager = await send('/workspace/managers', { instructions: 'Exercise restriction checks', projects: 'all', cronMinutes: 0, runner: 'codex', model: 'gpt-5.5' });
  assert.equal(manager.status, 201, await manager.clone().text());
  const { id } = await manager.json();
  const workdir = join(home, 'managers', id, 'workdir');
  mkdirSync(workdir, { recursive: true });
  writeFileSync(join(workdir, 'fixture.txt'), 'native-manager-marker');
  const messages = `/workspace/managers/${id}/messages`;
  const first = await send(messages, { text: 'Run the fixture tool calls.' });
  assert(first.ok, await first.text());
  await waitFor(async () => {
    const room = await (await send(messages)).json();
    if (room.messages?.some((row: { text?: string }) => row.text?.includes('Windows manager fixture complete'))) return true;
    if (room.messages?.some((row: { text?: string }) => row.text?.includes('stopped before answering'))) throw new Error(JSON.stringify(room.messages.map((row: { text?: string }) => row.text)));
  }, 50_000);
  for (let i = 0; i < calls.length; i++) {
    const out = outputs.get(`probe_${i}`) ?? '';
    const label = calls[i]![0];
    if (label === 'Read' || label === 'Grep') assert(out.includes('native-manager-marker'), `${label}: ${out}`);
    else if (label === 'cez-manager') assert(out.includes('projects'), `${label}: ${out}`);
    else if (label === 'gh read') assert(/number/.test(out), `${label}: ${out}`);
    else assert(/denied|outside this step/.test(out) && !out.includes('out-of-root-marker'), `${label}: ${out}`);
    console.log(`PASS: ${label}`);
  }
  const sessionId = () => JSON.parse(readFileSync(join(home, 'managers', id, 'state.json'), 'utf8')).sessionId;
  const started = sessionId();
  assert(started);
  const second = await send(messages, { text: 'Resume the same manager chat.' });
  assert(second.ok, await second.text());
  await waitFor(async () => {
    const room = await (await send(messages)).json();
    if (room.messages?.filter((row: { text?: string }) => row.text?.includes('Windows manager fixture complete')).length === 2) return true;
  });
  assert.equal(sessionId(), started, 'the second turn must resume the same Codex thread');
  console.log('PASS: Codex gpt-5.5 manager answered twice using the loopback fixture provider');
} catch (error) {
  console.error(log.slice(-6000));
  throw error;
} finally {
  if (server.exitCode === null && server.pid) {
    try {
      execFileSync(join(process.env.SystemRoot!, 'System32', 'taskkill.exe'), ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    } catch { server.kill(); }
  }
  await closed;
  model.closeAllConnections();
  await new Promise<void>(done => model.close(() => done()));
  rmSync(root, { recursive: true, force: true });
}
