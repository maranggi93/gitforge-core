// MCP surface: POST /mcp, JSON-RPC 2.0 over the Streamable HTTP transport.
//
// Speaks the modern 2026-07-28 era the suite prefers: `server/discover` answers the server's
// identity, capabilities and supportedVersions in one request, every later request is stateless
// (no session header is issued), and answers are plain JSON. The legacy handshake era is served
// too — `initialize` echoes a supported revision and `notifications/initialized` is accepted —
// so a client that negotiates down still works.
//
// The tools are github-mcp-server's names and act on the same store as REST and GraphQL (through
// the shared helpers in routes-graphql.ts), so an object created here reads back identically on
// the other surfaces. Tool results carry the object both as a JSON text block and as
// structuredContent. Errors follow the rules: no Authorization header is HTTP 401; a body that
// is not JSON is HTTP 400 with JSON-RPC -32700; an unknown tool and a call missing a required
// argument answer JSON-RPC -32602; a tool that runs and fails answers isError: true.

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  fxAddComment,
  fxCreateIssue,
  fxCreatePull,
  fxCreateRepo,
  fxGetIssue,
  fxGetRepo,
  fxListIssues,
  fxListPulls,
  fxMergePull,
  fxRefSha,
  issueJson,
  pullJson,
  repoJson,
  type ForgeCtx,
  type RepoRec,
} from './routes-graphql.ts';

const JSON_TYPE = 'application/json; charset=utf-8';
const SERVER_INFO = { name: 'gitforge', version: '1.0.0' } as const;
const SUPPORTED_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = `${JSON.stringify(body)}\n`;
  res.writeHead(status, { 'content-type': JSON_TYPE, 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function authorized(req: IncomingMessage): boolean {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match !== null && match[1].trim() !== '';
}

// ---------------------------------------------------------------------------------------------
// The tool list. Built once, in a fixed key order: two tools/list calls must answer the same
// list byte for byte.
// ---------------------------------------------------------------------------------------------

interface ToolDef {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required: string[];
  };
}

const str = (description: string): Record<string, unknown> => ({ type: 'string', description });

const TOOLS: ToolDef[] = [
  {
    name: 'create_repo',
    description: 'Create a new repository for the authenticated user.',
    inputSchema: {
      type: 'object',
      properties: {
        name: str('The name of the repository to create.'),
        description: str('A short description of the repository.'),
        private: { type: 'boolean', description: 'Whether the repository is private.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'get_repo',
    description: 'Get a repository by owner and name.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: str('The repository owner login.'),
        repo: str('The repository name.'),
      },
      required: ['owner', 'repo'],
    },
  },
  {
    name: 'create_issue',
    description: 'Create an issue in a repository.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: str('The repository owner login.'),
        repo: str('The repository name.'),
        title: str('The issue title.'),
        body: str('The issue body.'),
      },
      required: ['owner', 'repo', 'title'],
    },
  },
  {
    name: 'list_issues',
    description: 'List the issues of a repository, optionally filtered by state (open, closed or all).',
    inputSchema: {
      type: 'object',
      properties: {
        owner: str('The repository owner login.'),
        repo: str('The repository name.'),
        state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Filter by issue state.' },
      },
      required: ['owner', 'repo'],
    },
  },
  {
    name: 'get_issue',
    description: 'Get one issue of a repository by its number.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: str('The repository owner login.'),
        repo: str('The repository name.'),
        issue_number: { type: 'integer', description: 'The issue number.' },
      },
      required: ['owner', 'repo', 'issue_number'],
    },
  },
  {
    name: 'create_pull_request',
    description: 'Create a pull request from a head branch into a base branch of a repository.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: str('The repository owner login.'),
        repo: str('The repository name.'),
        title: str('The pull request title.'),
        body: str('The pull request body.'),
        head: str('The head branch to merge from.'),
        base: str('The base branch to merge into.'),
      },
      required: ['owner', 'repo', 'title', 'head', 'base'],
    },
  },
  {
    name: 'merge_pull_request',
    description: 'Merge a pull request by its number.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: str('The repository owner login.'),
        repo: str('The repository name.'),
        pull_number: { type: 'integer', description: 'The pull request number.' },
      },
      required: ['owner', 'repo', 'pull_number'],
    },
  },
  {
    name: 'list_pull_requests',
    description: 'List the pull requests of a repository, optionally filtered by state (open, closed or all).',
    inputSchema: {
      type: 'object',
      properties: {
        owner: str('The repository owner login.'),
        repo: str('The repository name.'),
        state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Filter by pull request state.' },
      },
      required: ['owner', 'repo'],
    },
  },
  {
    name: 'create_issue_comment',
    description: 'Add a comment to an issue or pull request.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: str('The repository owner login.'),
        repo: str('The repository name.'),
        issue_number: { type: 'integer', description: 'The issue or pull request number.' },
        body: str('The comment body.'),
      },
      required: ['owner', 'repo', 'issue_number', 'body'],
    },
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

// ---------------------------------------------------------------------------------------------
// Tool execution.
// ---------------------------------------------------------------------------------------------

interface ToolOutcome {
  result?: unknown;
  rpcError?: { code: number; message: string };
}

function toolResult(value: unknown): ToolOutcome {
  return {
    result: {
      content: [{ type: 'text', text: JSON.stringify(value) }],
      structuredContent: value,
      isError: false,
    },
  };
}

function toolError(message: string): ToolOutcome {
  return {
    result: {
      content: [{ type: 'text', text: message }],
      isError: true,
    },
  };
}

async function requireRepo(ctx: ForgeCtx, args: Record<string, unknown>): Promise<RepoRec | null> {
  if (typeof args.owner !== 'string' || typeof args.repo !== 'string') return null;
  const repo = await fxGetRepo(ctx.store, args.owner, args.repo);
  if (repo === null || repo.owner !== args.owner) return null;
  return repo;
}

async function runTool(ctx: ForgeCtx, name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  const def = TOOL_BY_NAME.get(name);
  if (def === undefined) return { rpcError: { code: INVALID_PARAMS, message: `unknown tool: ${name}` } };
  for (const required of def.inputSchema.required) {
    if (args[required] === undefined || args[required] === null) {
      return { rpcError: { code: INVALID_PARAMS, message: `missing required argument: ${required}` } };
    }
  }
  try {
    switch (name) {
      case 'create_repo': {
        const existing = await fxGetRepo(ctx.store, ctx.login, String(args.name));
        if (existing !== null) return toolError(`repository ${ctx.login}/${String(args.name)} already exists`);
        const rec = await fxCreateRepo(ctx.store, ctx.login, String(args.name), {
          description: typeof args.description === 'string' ? args.description : null,
          private: typeof args.private === 'boolean' ? args.private : false,
        });
        return toolResult(repoJson(rec));
      }
      case 'get_repo': {
        const repo = await requireRepo(ctx, args);
        if (repo === null) return toolError(`repository ${String(args.owner)}/${String(args.repo)} not found`);
        return toolResult(repoJson(repo));
      }
      case 'create_issue': {
        const repo = await requireRepo(ctx, args);
        if (repo === null) return toolError(`repository ${String(args.owner)}/${String(args.repo)} not found`);
        const rec = await fxCreateIssue(ctx.store, repo, {
          title: String(args.title),
          body: typeof args.body === 'string' ? args.body : '',
        }, ctx.login);
        return toolResult(issueJson(rec));
      }
      case 'list_issues': {
        const repo = await requireRepo(ctx, args);
        if (repo === null) return toolError(`repository ${String(args.owner)}/${String(args.repo)} not found`);
        const state = typeof args.state === 'string' ? args.state : 'open';
        let list = await fxListIssues(ctx.store, repo);
        if (state === 'open' || state === 'closed') list = list.filter((rec) => rec.state === state);
        return toolResult(list.map((rec) => issueJson(rec)));
      }
      case 'get_issue': {
        const repo = await requireRepo(ctx, args);
        if (repo === null) return toolError(`repository ${String(args.owner)}/${String(args.repo)} not found`);
        const rec = await fxGetIssue(ctx.store, repo, Number(args.issue_number));
        if (rec === null) return toolError(`issue #${String(args.issue_number)} not found`);
        return toolResult(rec.isPR ? pullJson(rec) : issueJson(rec));
      }
      case 'create_pull_request': {
        const repo = await requireRepo(ctx, args);
        if (repo === null) return toolError(`repository ${String(args.owner)}/${String(args.repo)} not found`);
        const headSha = await fxRefSha(ctx.store, repo, String(args.head));
        if (headSha === null) return toolError(`head branch ${String(args.head)} not found`);
        const baseSha = (await fxRefSha(ctx.store, repo, String(args.base))) ?? '';
        const rec = await fxCreatePull(ctx.store, repo, {
          title: String(args.title),
          body: typeof args.body === 'string' ? args.body : '',
          headRef: String(args.head),
          headSha,
          baseRef: String(args.base),
          baseSha,
        }, ctx.login);
        return toolResult(pullJson(rec));
      }
      case 'merge_pull_request': {
        const repo = await requireRepo(ctx, args);
        if (repo === null) return toolError(`repository ${String(args.owner)}/${String(args.repo)} not found`);
        const rec = await fxGetIssue(ctx.store, repo, Number(args.pull_number));
        if (rec === null || !rec.isPR) return toolError(`pull request #${String(args.pull_number)} not found`);
        await fxMergePull(ctx.store, repo, rec);
        return toolResult(pullJson(rec));
      }
      case 'list_pull_requests': {
        const repo = await requireRepo(ctx, args);
        if (repo === null) return toolError(`repository ${String(args.owner)}/${String(args.repo)} not found`);
        const state = typeof args.state === 'string' ? args.state : 'open';
        let list = await fxListPulls(ctx.store, repo);
        if (state === 'open') list = list.filter((rec) => rec.state === 'open' && !rec.merged);
        if (state === 'closed') list = list.filter((rec) => rec.state === 'closed' || rec.merged);
        return toolResult(list.map((rec) => pullJson(rec)));
      }
      case 'create_issue_comment': {
        const repo = await requireRepo(ctx, args);
        if (repo === null) return toolError(`repository ${String(args.owner)}/${String(args.repo)} not found`);
        const rec = await fxGetIssue(ctx.store, repo, Number(args.issue_number));
        if (rec === null) return toolError(`issue #${String(args.issue_number)} not found`);
        const comment = await fxAddComment(ctx.store, repo, rec.number, String(args.body), ctx.login);
        const comments = Array.isArray(rec.comments) ? rec.comments : [];
        const stored = comment ?? comments[comments.length - 1] ?? { body: String(args.body) };
        return toolResult({
          id: (stored as { id?: unknown }).id ?? null,
          body: (stored as { body?: unknown }).body ?? String(args.body),
          user: { login: (stored as { user?: { login?: string } }).user?.login ?? ctx.login },
          created_at: (stored as { created_at?: unknown }).created_at ?? null,
          updated_at: (stored as { updated_at?: unknown }).updated_at ?? null,
        });
      }
      default:
        return { rpcError: { code: INVALID_PARAMS, message: `unknown tool: ${name}` } };
    }
  } catch (err) {
    return toolError(err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------------------------
// JSON-RPC dispatch.
// ---------------------------------------------------------------------------------------------

type JsonRpcId = string | number | null;

function rpcResult(id: JsonRpcId, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): Record<string, unknown> {
  const error: Record<string, unknown> = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

async function dispatch(ctx: ForgeCtx, message: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const isNotification = !('id' in message) || message.id === undefined;
  const id = (message.id ?? null) as JsonRpcId;
  const method = typeof message.method === 'string' ? message.method : '';
  const params = (message.params ?? {}) as Record<string, unknown>;
  const answer = (body: Record<string, unknown>): Record<string, unknown> | null => (isNotification ? null : body);

  switch (method) {
    case 'server/discover':
      return answer(rpcResult(id, {
        resultType: 'complete',
        supportedVersions: [...SUPPORTED_VERSIONS],
        capabilities: { tools: {} },
        serverInfo: { ...SERVER_INFO },
        _meta: { 'io.modelcontextprotocol/serverInfo': { ...SERVER_INFO } },
      }));
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const chosen = (LEGACY_VERSIONS as readonly string[]).includes(requested) ? requested : '2025-11-25';
      return answer(rpcResult(id, {
        protocolVersion: chosen,
        capabilities: { tools: {} },
        serverInfo: { ...SERVER_INFO },
      }));
    }
    case 'ping':
      return answer(rpcResult(id, {}));
    case 'tools/list':
      return answer(rpcResult(id, { tools: TOOLS }));
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const outcome = await runTool(ctx, name, args !== null && typeof args === 'object' ? args : {});
      if (outcome.rpcError !== undefined) return answer(rpcError(id, outcome.rpcError.code, outcome.rpcError.message));
      return answer(rpcResult(id, outcome.result));
    }
    default:
      if (method.startsWith('notifications/')) return null;
      return answer(rpcError(id, METHOD_NOT_FOUND, `method not found: ${method}`));
  }
}

// ---------------------------------------------------------------------------------------------
// The route: POST /mcp. Stateless: no session is issued, so no header is required back.
// ---------------------------------------------------------------------------------------------

export async function handleMcp(req: IncomingMessage, res: ServerResponse, ctx: ForgeCtx): Promise<boolean> {
  if (req.method !== 'POST' || ctx.url.pathname !== '/mcp') return false;
  if (!authorized(req)) {
    sendJson(res, 401, rpcError(null, INVALID_REQUEST, 'Unauthorized'));
    return true;
  }
  const text = await readBody(req);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    sendJson(res, 400, rpcError(null, PARSE_ERROR, 'Parse error'));
    return true;
  }
  if (Array.isArray(body)) {
    const answers: Array<Record<string, unknown>> = [];
    for (const entry of body) {
      if (entry !== null && typeof entry === 'object') {
        const answer = await dispatch(ctx, entry as Record<string, unknown>);
        if (answer !== null) answers.push(answer);
      }
    }
    if (answers.length === 0) {
      res.writeHead(202, { 'content-length': 0 });
      res.end();
      return true;
    }
    sendJson(res, 200, answers);
    return true;
  }
  if (body === null || typeof body !== 'object') {
    sendJson(res, 400, rpcError(null, INVALID_REQUEST, 'Invalid Request'));
    return true;
  }
  const answer = await dispatch(ctx, body as Record<string, unknown>);
  if (answer === null) {
    res.writeHead(202, { 'content-length': 0 });
    res.end();
    return true;
  }
  sendJson(res, 200, answer);
  return true;
}
