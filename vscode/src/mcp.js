// @ts-check
'use strict';

const MODERN = '2026-07-28';
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26'];
const VERSIONS = [MODERN, ...LEGACY];
const VERSION_HEADER = 'mcp-protocol-version';
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
const PARSE_ERROR = -32700, INVALID_REQUEST = -32600, METHOD_NOT_FOUND = -32601, INVALID_PARAMS = -32602;
const HEADER_MISMATCH = -32020, UNSUPPORTED_VERSION = -32022;

/**
 * Something Claude Code can ask for. `run` returns the text to show Claude, or throws ToolFailure.
 * @typedef {{ name: string, title: string, description: string, readOnly: boolean,
 *             parameters: { name: string, description: string, required: boolean }[],
 *             run: (args: Record<string, string>) => Promise<string> }} Tool
 * @typedef {{ status: number, body: object | null }} Reply
 */

class ToolFailure extends Error {}

class RpcError extends Error {
  /** @param {number} status @param {number} code @param {string} message @param {object} [data] */
  constructor(status, code, message, data) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
const object = value => isObject(value) ? value : null;

/**
 * The server side of MCP over Streamable HTTP, for tools only, answering with plain JSON.
 *
 * Revision 2026-07-28 has no handshake: each request names its version. Earlier revisions
 * open with `initialize`. Both are served here, and neither needs a session. A request is
 * taken as modern when it carries anything only the modern revision has.
 */
class Mcp {
  /** @param {string} name @param {string} version @param {string} instructions @param {Tool[]} tools */
  constructor(name, version, instructions, tools) {
    this.info = { name, version };
    this.instructions = instructions;
    this.tools = tools;
  }

  /**
   * @param {string} method @param {Record<string, any>} headers  with names in lower case, as Node gives them
   * @param {string} body @returns {Promise<Reply>}
   */
  async handle(method, headers, body) {
    if (!trusted(headers.origin)) return { status: 403, body: null };
    if (method !== 'POST') return { status: 405, body: null };   // no event streams, no sessions to delete

    let message;
    try {
      message = JSON.parse(body);
    } catch {
      return { status: 400, body: failure(undefined, PARSE_ERROR, 'Parse error') };
    }
    if (!isObject(message)) return { status: 400, body: failure(undefined, INVALID_REQUEST, 'Expected one JSON-RPC message') };

    const { id, method: rpc } = message;
    try {
      if (typeof rpc !== 'string') throw new RpcError(400, INVALID_REQUEST, 'method is missing');
      if (id === undefined) return { status: 202, body: null };   // a notification, and none of them concern us
      const params = object(message.params) ?? {}, meta = object(params._meta);
      const modern = (meta && VERSION_KEY in meta) || headers['mcp-method'] !== undefined || headers[VERSION_HEADER] === MODERN;
      const result = modern ? await this.modern(rpc, params, meta, headers) : await this.legacy(rpc, params, headers);
      return { status: 200, body: { jsonrpc: '2.0', id, result } };
    } catch (e) {
      if (!(e instanceof RpcError)) throw e;
      return { status: e.status, body: failure(id, e.code, e.message, e.data) };
    }
  }

  // ---- 2026-07-28 -------------------------------------------------------------------

  async modern(rpc, params, meta, headers) {
    const mustMatch = (name, expected) => {
      const given = headers[name.toLowerCase()];
      if (given === undefined) throw new RpcError(400, HEADER_MISMATCH, `Header mismatch: ${name} is missing`);
      if (decoded(given) !== expected) {
        throw new RpcError(400, HEADER_MISMATCH, `Header mismatch: ${name} is '${given}' but the body says '${expected}'`);
      }
    };
    const asked = meta?.[VERSION_KEY];
    if (typeof asked !== 'string') throw new RpcError(400, INVALID_PARAMS, `_meta is missing ${VERSION_KEY}`);
    mustMatch('MCP-Protocol-Version', asked);
    if (asked !== MODERN) throw unsupported(asked);
    if (!isObject(meta[CAPABILITIES_KEY])) throw new RpcError(400, INVALID_PARAMS, `_meta is missing ${CAPABILITIES_KEY}`);
    mustMatch('Mcp-Method', rpc);
    if (rpc === 'tools/call') mustMatch('Mcp-Name', params.name);

    const cacheable = { ttlMs: 60_000, cacheScope: 'private' };   // an update can change the tools
    let result;
    switch (rpc) {
      case 'server/discover':
        result = { supportedVersions: VERSIONS, capabilities: { tools: {} }, instructions: this.instructions, ...cacheable };
        break;
      case 'tools/list': result = { ...this.list(), ...cacheable }; break;
      case 'tools/call': result = await this.call(params, 400); break;
      default: throw new RpcError(404, METHOD_NOT_FOUND, `Method not found: ${rpc}`);
    }
    return { ...result, resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': this.info } };
  }

  // ---- 2025 revisions ---------------------------------------------------------------

  async legacy(rpc, params, headers) {
    if (rpc === 'initialize') {
      return {
        protocolVersion: LEGACY.includes(params.protocolVersion) ? params.protocolVersion : LEGACY[0],
        capabilities: { tools: {} }, serverInfo: this.info, instructions: this.instructions,
      };
    }
    const version = headers[VERSION_HEADER];
    if (version !== undefined && !LEGACY.includes(version)) throw unsupported(version);
    switch (rpc) {
      case 'ping': return {};
      case 'tools/list': return this.list();
      case 'tools/call': return this.call(params, 200);
      default: throw new RpcError(200, METHOD_NOT_FOUND, `Method not found: ${rpc}`);
    }
  }

  // ---- both -------------------------------------------------------------------------

  list() {
    return {
      tools: this.tools.map(({ name, title, description, parameters, readOnly }) => ({
        name, title, description,
        inputSchema: {
          type: 'object',
          properties: Object.fromEntries(parameters.map(p => [p.name, { type: 'string', description: p.description }])),
          required: parameters.filter(p => p.required).map(p => p.name),
          additionalProperties: false,
        },
        annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: false },
      })),
    };
  }

  async call(params, unknownStatus) {
    const tool = this.tools.find(t => t.name === params.name);
    if (!tool) throw new RpcError(unknownStatus, INVALID_PARAMS, `Unknown tool: ${params.name}`);
    const args = object(params.arguments) ?? {};
    const say = (text, isError) => ({ content: [{ type: 'text', text }], isError });
    // Bad arguments are reported as a failed call, which Claude sees and can correct.
    const wrong = tool.parameters.find(p => p.name in args ? typeof args[p.name] !== 'string' : p.required);
    if (wrong) return say(`${wrong.name} must be given as a string.`, true);
    try {
      return say(await tool.run(args), false);
    } catch (e) {
      if (e instanceof ToolFailure) return say(e.message, true);
      throw e;
    }
  }
}

/** Browsers send Origin, and a web page has no business here. Claude Code sends none. */
function trusted(origin) {
  if (origin === undefined) return true;
  try {
    return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname);
  } catch {
    return false;
  }
}

function decoded(header) {
  const coded = /^=\?base64\?(.*)\?=$/.exec(header);
  return coded ? Buffer.from(coded[1], 'base64').toString() : header;
}

const unsupported = asked =>
  new RpcError(400, UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: VERSIONS, requested: asked });

/** @param {any} id @param {number} code @param {string} message @param {object} [data] */
const failure = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: { code, message, data } });

module.exports = { Mcp, ToolFailure, LEGACY };
