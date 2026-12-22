// Speaks just enough of the protocol to test the client.
const fs = require('fs');
let buffer = '';
let next = 100;
const waiting = {};
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const update = (u) => send({ method: 'session/update', params: { sessionId: 's1', update: u } });
const options = (value) => [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: value, options: [{ group: 'g', name: 'G', options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B' }] }] }];
let promptId;
console.log('a banner that is not JSON');
process.stdin.on('data', (d) => {
	buffer += d;
	const lines = buffer.split('\n');
	buffer = lines.pop();
	for (const line of lines) if (line) handle(JSON.parse(line));
});
async function handle(m) {
	if (!m.method) return waiting[m.id](m.result);
	const reply = (result) => send({ id: m.id, result });
	if (m.method === 'initialize') return reply({ protocolVersion: 1 });
	if (m.method === 'session/new') return process.env.NO_LOGIN ? send({ id: m.id, error: { code: -32000, message: 'auth' } }) : reply({ sessionId: 's1', configOptions: options('a') });
	if (m.method === 'session/set_config_option') return reply({ configOptions: options(m.params.value) });
	if (m.method === 'session/cancel') return send({ id: promptId, result: { stopReason: 'cancelled' } });
	if (m.method !== 'session/prompt') return;
	promptId = m.id;
	const text = m.params.prompt[0].text;
	if (text === 'hang') return update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'wait' } });
	if (text === 'crash') { console.error('kaboom'); process.exit(3); }
	update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hm' } });
	update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Edit n.md', kind: 'edit', status: 'pending', locations: [{ path: 'n.md' }] });
	const answer = await new Promise((r) => {
		waiting[++next] = r;
		send({ id: next, method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 't1', content: [{ type: 'diff', path: 'n.md', oldText: 'x', newText: 'y' }] }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }] } });
	});
	if (answer.outcome.optionId === 'yes') fs.writeFileSync('n.md', 'y');
	update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done ' + JSON.stringify(answer.outcome) } });
	reply({ stopReason: 'end_turn' });
}
