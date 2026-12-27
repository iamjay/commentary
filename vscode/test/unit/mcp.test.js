'use strict';
const assert = require('assert/strict');
const test = require('node:test');
const { Mcp, ToolFailure, LEGACY } = require('../../src/mcp');

const mcp = new Mcp('test', '1', 'Read this.', [{
  name: 'echo', title: 'Echo', description: 'Says it back', readOnly: true,
  parameters: [{ name: 'text', description: 'What', required: true }, { name: 'more', description: 'Also', required: false }],
  run: async ({ text }) => {
    if (text === 'fail') throw new ToolFailure('It failed.');
    return text;
  },
}]);

const send = (body, headers = {}, method = 'POST') => mcp.handle(method, headers, typeof body === 'string' ? body : JSON.stringify(body));
const legacy = (rpc, params = {}, headers = {}) => send({ jsonrpc: '2.0', id: 7, method: rpc, params }, headers);
const meta = version => ({ _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} } });
const NEW = '2026-07-28';
const modern = (rpc, params = {}, headers = {}) =>
  send({ jsonrpc: '2.0', id: 'a', method: rpc, params: { ...params, ...meta(NEW) } }, { 'mcp-protocol-version': NEW, 'mcp-method': rpc, ...headers });
const check = async (status, code, reply) => assert.deepEqual([(await reply).status, (await reply).body.error.code], [status, code]);

test('an older client shakes hands, lists and calls', async () => {
  for (const version of LEGACY) {
    const { body } = await legacy('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'c', version: '1' } });
    assert.equal(body.result.protocolVersion, version);
    assert.equal(body.id, 7);
  }
  assert.equal((await legacy('initialize', { protocolVersion: '2024-11-05' })).body.result.protocolVersion, '2025-11-25');
  assert.deepEqual(await send({ jsonrpc: '2.0', method: 'notifications/initialized' }), { status: 202, body: null });

  const version = { 'mcp-protocol-version': '2025-11-25' };
  assert.deepEqual((await legacy('tools/list', {}, version)).body.result.tools[0].inputSchema, {
    type: 'object', properties: { text: { type: 'string', description: 'What' }, more: { type: 'string', description: 'Also' } },
    required: ['text'], additionalProperties: false });
  assert.deepEqual((await legacy('tools/call', { name: 'echo', arguments: { text: 'hi' } }, version)).body.result,
    { content: [{ type: 'text', text: 'hi' }], isError: false });
  await check(200, -32601, legacy('resources/list', {}, version));
  await check(400, -32022, legacy('tools/list', {}, { 'mcp-protocol-version': '1999-01-01' }));
});

test('a current client discovers, lists and calls without a handshake', async () => {
  const found = await modern('server/discover');
  assert.equal(found.body.id, 'a');
  assert.equal(found.body.result.supportedVersions[0], NEW);
  for (const { body } of [found, await modern('tools/list')]) {
    for (const field of ['resultType', 'ttlMs', 'cacheScope']) assert.ok(field in body.result, field);
  }
  const call = { name: 'echo', arguments: { text: 'hi' } };
  assert.equal((await modern('tools/call', call, { 'mcp-name': 'echo' })).body.result.content[0].text, 'hi');
  assert.equal((await modern('tools/call', call, { 'mcp-name': '=?base64?ZWNobw==?=' })).status, 200);
});

test("a current client's mistakes get the errors the specification names", async () => {
  await check(404, -32601, modern('ping'));
  await check(400, -32020, modern('tools/call', { name: 'echo' }));
  await check(400, -32020, modern('tools/call', { name: 'echo' }, { 'mcp-name': 'other' }));
  await check(400, -32602, modern('tools/call', { name: 'other' }, { 'mcp-name': 'other' }));
  await check(400, -32020, modern('tools/list', {}, { 'mcp-method': 'tools/call' }));
  await check(400, -32020, send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: meta(NEW) }));
  await check(400, -32602, send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'mcp-protocol-version': NEW, 'mcp-method': 'tools/list' }));
  const future = send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: meta('2030-01-01') }, { 'mcp-protocol-version': '2030-01-01', 'mcp-method': 'tools/list' });
  await check(400, -32022, future);
  assert.equal((await future).body.error.data.requested, '2030-01-01');
});

test('a failed tool is a result Claude can read, not a protocol error', async () => {
  for (const [args, expected] of [[{ text: 'fail' }, 'It failed.'], [{}, 'text must be'], [{ text: 'x', more: 3 }, 'more must be']]) {
    const { result } = (await legacy('tools/call', { name: 'echo', arguments: args })).body;
    assert.equal(result.isError, true);
    assert.ok(result.content[0].text.startsWith(expected));
  }
});

test('web pages, streams and junk are turned away', async () => {
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  assert.equal((await send(ping, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await send(ping, { origin: 'null' })).status, 403);
  assert.equal((await send(ping, { origin: 'http://localhost:3000' })).status, 200);
  assert.equal((await send('', {}, 'GET')).status, 405);
  assert.equal((await send('', {}, 'DELETE')).status, 405);
  await check(400, -32700, send('{'));
  await check(400, -32600, send([ping]));
});
