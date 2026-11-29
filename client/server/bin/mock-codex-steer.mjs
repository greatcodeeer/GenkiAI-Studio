#!/usr/bin/env node
// JSON-RPC fixture: real stdin/stdout, explicit steer ACK and completion races; no model calls.
import { createInterface } from 'node:readline';
const send = (x) => process.stdout.write(JSON.stringify(x) + '\n');
const reply = (id, result) => send({ id, result });
const notify = (method, params) => send({ method, params });
const delta = (text) => notify('item/agentMessage/delta', { itemId: 'answer', delta: text });
let sequence = 0, active = null;
const history = [];
const complete = (turn, status = 'completed') => {
  if (active !== turn) return;
  active = null;
  delta(`FINAL start=${sequence} inputs=${JSON.stringify(turn.inputs)}`);
  notify('turn/completed', { threadId: 'thread-steer', turn: { id: turn.id, status } });
};
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = msg;
  if (id === undefined) return;
  if (method === 'initialize') return reply(id, {});
  if (method === 'thread/start' || method === 'thread/resume') return reply(id, { thread: { id: 'thread-steer' } });
  if (method === 'turn/start') {
    const turn = active = { id: `turn-${++sequence}`, inputs: params.input.map((x) => x.text).join(''), prompt: params.input.map((x) => x.text).join('') };
    turn.items = []; history.push(turn);
    reply(id, { turn: { id: turn.id } });
    notify('turn/started', { threadId: 'thread-steer', turn: { id: turn.id } });
    // Unrelated child start/completion must never become the steer target.
    notify('turn/started', { threadId: 'child-thread', turn: { id: 'child-turn' } });
    notify('turn/completed', { threadId: 'child-thread', turn: { id: 'child-turn', status: 'completed' } });
    delta('READY');
    setTimeout(() => complete(turn), 450);
    return;
  }
  if (method === 'turn/steer') {
    const turn = active;
    if (!turn || params.threadId !== 'thread-steer' || params.expectedTurnId !== turn.id || /REJECT/.test(turn.prompt)) {
      return replyError(id);
    }
    if (turn.prompt === "DROP" || turn.prompt === "CHAT_DROP") return;
    if (/MISMATCH/.test(turn.prompt)) return reply(id, { turnId: 'wrong-turn' });
    turn.inputs += ` STEER=${params.input.map((x) => x.text).join('')}`;
    const item = { type: 'userMessage', id: `input-${sequence}`, content: params.input };
    if (!/UNKNOWN/.test(turn.prompt)) turn.items.push(item);
    if (/ACCEPT_EVENT/.test(turn.prompt)) notify('item/completed', { threadId: 'thread-steer', turnId: turn.id, item });
    if (/ACCEPT_DROP|ACCEPT_EVENT|UNKNOWN/.test(turn.prompt)) return;
    if (/END_BEFORE_ACK/.test(turn.prompt)) complete(turn);
    if (/FAIL_BEFORE_ACK/.test(turn.prompt)) complete(turn, 'failed');
    setTimeout(() => reply(id, { turnId: turn.id }), 100);
    return;
  }
  if (method === 'thread/read') return reply(id, { thread: { id: 'thread-steer', turns: history.map(t => ({ id: t.id, items: t.items })) } });
  if (method === 'thread/compact/start') {
    reply(id, {});
    setTimeout(() => notify('thread/compacted', {}), 200);
    return;
  }
  reply(id, {});
});
function replyError(id) { send({ id, error: { code: -32600, message: 'No matching active turn accepts steering' } }); }
rl.on('close', () => process.exit(0));
