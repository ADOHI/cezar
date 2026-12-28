#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// The runner starts one process per session. Read the scenario from the fixture
// repo's .git directory so the script can run unchanged in a fresh process.
const journal = join('.git', 'opencode-requests.ndjson');
const plans = JSON.parse(readFileSync(join('.git', 'opencode-plan.json'), 'utf8'));
const prior = existsSync(journal) ? readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse) : [];
const instance = prior.filter((entry) => entry.kind === 'boot').length + 1;
const plan = plans[instance - 1];
const log = (entry) => appendFileSync(journal, JSON.stringify({ instance, ...entry }) + '\n');
log({ kind: 'boot', pid: process.pid });
if (!plan) throw new Error(`Unexpected OpenCode instance ${instance}`);

const args = process.argv.slice(2);
if (args[0] !== 'serve') throw new Error('Expected opencode serve');
const port = Number(args[args.indexOf('--port') + 1]);
const password = process.env.OPENCODE_SERVER_PASSWORD;
const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
const session = { id: `ses_reports_${instance}`, location: { directory: process.cwd() } };
let stream;
let promptCount = 0;

function answer(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function gate(key = plan) {
  while (!existsSync(join('.git', `opencode-release-${key}`))) await sleep(15);
}

function finishTurn(sessionID, turn) {
  const base = { sessionID, assistantMessageID: `msg_${instance}_${turn}` };
  const emit = (type, data = {}) => stream.write(`data: ${JSON.stringify({ type, data: { ...base, ...data } })}\n\n`);
  emit('session.execution.started');
  emit('session.step.started', { agent: 'build', model: { id: 'report-model', providerID: 'mock' }, started: Date.now() });
  const text = plan === 'live-422' ? 'Mock turn complete.' : 'Mock turn complete.\n\nCEZ:DONE';
  emit('session.text.ended', { ordinal: 0, text });
  emit('session.execution.succeeded');
  emit('session.idle');
}

const server = createServer(async (req, res) => {
  try {
    const { method, url } = req;
    if (!password || req.headers.authorization !== authorization) return answer(res, 401, {});
    if (method === 'GET' && url === '/api/info') return answer(res, 200, { version: '2.0.19' });
    if (method === 'GET' && url.startsWith('/api/session?')) return answer(res, 200, { data: [] });
    if (method === 'GET' && url === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      stream = res;
      return;
    }
    if (method === 'GET' && /^\/api\/session\/ses_reports_\d+$/.test(url)) {
      const status = plan === 'missing' || plan === 'hold-missing' ? 404 : 200;
      log({ kind: 'reopen', method, url, status });
      if (plan === 'hold-missing') await gate();
      // A 404 lets the runner terminate this process immediately. Journal the
      // released response before writing it, while we still own the process.
      log({ kind: 'reopen-response', status });
      return answer(res, status, { data: { ...session, id: url.split('/').at(-1) } });
    }
    if (method === 'POST' && url === '/api/session') {
      log({ kind: 'create', method, url });
      if (plan === 'hold-create') await gate();
      return answer(res, 200, { data: session });
    }
    const prompt = /^\/api\/session\/(ses_reports_\d+)\/prompt$/.exec(url);
    if (method === 'POST' && prompt && stream) {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { text } = JSON.parse(body);
      const turn = ++promptCount;
      log({ kind: 'prompt', method, url, text, turn });
      const rejectsA = (plan === 'live-422' || plan === 'retry-live-422') && text.includes('HUMAN_REPLAY_A');
      if (plan === 'live-422' && rejectsA) await gate('refuse-live-a');
      if (plan === 'retry-live-422') await gate(`receipt-${instance}-${turn}`);
      if (plan === 'hold-sequenced-receipt' || plan === 'hold-fallback-wait') await gate(`receipt-${instance}-${turn}`);
      else if (plan === 'drop-first' || plan.endsWith('-receipt') || plan === 'hold-rejected-prompt') await gate();
      if (plan === 'drop-first') {
        log({ kind: 'dropped', turn });
        req.socket.destroy();
        stream.end();
        return;
      }
      res.once('finish', () => log({ kind: 'response', turn, status: res.statusCode }));
      if (rejectsA && !existsSync(join('.git', 'opencode-release-lift-live-422'))) {
        return answer(res, 422, { error: 'Live human prompt rejected by fixture' });
      }
      if (plan === 'hold-rejected-prompt') return answer(res, 422, { error: 'Prompt rejected by fixture' });
      answer(res, 200, { data: { id: `in_${turn}`, sessionID: prompt[1], type: 'user' } });
      return;
    }
    const wait = /^\/api\/experimental\/session\/(ses_reports_\d+)\/wait$/.exec(url);
    if (method === 'POST' && wait && stream) {
      if (plan === 'hold-fallback-wait') {
        log({ kind: 'wait', method, url, turn: promptCount });
        await gate();
      }
      finishTurn(wait[1], promptCount);
      res.writeHead(204).end();
      return;
    }
    if (method === 'POST' && /^\/api\/session\/ses_reports_\d+\/interrupt$/.test(url)) {
      log({ kind: 'interrupt', method, url });
      return answer(res, 200, {});
    }
    log({ kind: 'unexpected', method, url });
    answer(res, 404, {});
  } catch (err) {
    console.error(err);
    res.destroy();
  }
});

// Independent fail-safe if the worker times out or the runner leaks a child.
setTimeout(() => process.exit(2), 20_000).unref();
server.listen(port, '127.0.0.1', () => console.log(`OpenCode http://127.0.0.1:${port}`));
