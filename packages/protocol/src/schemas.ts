export const REQUEST_ENVELOPE_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://agentlink.dev/schemas/v1/request-envelope.json',
  type: 'object',
  required: ['id', 'protocol', 'type'],
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 128 },
    protocol: { const: 'v1' },
    type: {
      enum: [
        'detect',
        'consent.request',
        'ping',
        'health',
        'agents.list',
        'workspaces.list',
        'skills.list',
        'skills.sync',
        'skills.remove',
        'mcp.list',
        'mcp.register',
        'mcp.remove',
        'chat.stream',
        'run.cancel',
        'session.warm',
        'session.close',
        'cache.get',
        'cache.set',
        'cache.delete',
        'cache.clear',
        'vault.wrapKey',
        'vault.unwrapKey',
        'origin.revoke',
      ],
    },
    payload: {},
    originKey: { type: 'string', pattern: '^o_[0-9a-f]{16}$' },
  },
  additionalProperties: false,
} as const;

export const SKILL_BUNDLE_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://agentlink.dev/schemas/v1/skill-bundle.json',
  type: 'object',
  required: ['id', 'version', 'scope', 'files', 'wasmTools', 'sha256'],
  properties: {
    id: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' },
    version: { type: 'string', minLength: 1 },
    scope: { enum: ['session', 'project', 'global'] },
    files: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['path', 'contentBase64', 'mime'],
        properties: {
          path: { type: 'string', minLength: 1 },
          contentBase64: { type: 'string' },
          mime: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    wasmTools: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name', 'entry', 'sha256', 'permissions'],
        properties: {
          name: { type: 'string', minLength: 1 },
          entry: { type: 'string', minLength: 1 },
          sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
          permissions: {
            type: 'object',
            required: ['filesystem', 'network', 'env', 'maxMemoryMb', 'maxTimeoutMs'],
            properties: {
              filesystem: { type: 'array', items: { type: 'string' } },
              network: { type: 'array', items: { type: 'string' } },
              env: { type: 'array', items: { type: 'string' } },
              maxMemoryMb: { type: 'integer', minimum: 1, maximum: 2048 },
              maxTimeoutMs: { type: 'integer', minimum: 100, maximum: 300000 },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
    },
    sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    signature: { type: 'string' },
  },
  additionalProperties: false,
} as const;

export const MCP_SERVER_SPEC_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://agentlink.dev/schemas/v1/mcp-server-spec.json',
  type: 'object',
  required: ['name', 'transport', 'scope'],
  properties: {
    name: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' },
    transport: { enum: ['http', 'sse', 'stdio'] },
    url: { type: 'string', format: 'uri' },
    headers: { type: 'object', additionalProperties: { type: 'string' } },
    command: { type: 'string', minLength: 1 },
    args: { type: 'array', items: { type: 'string' } },
    env: { type: 'object', additionalProperties: { type: 'string' } },
    scope: { enum: ['session', 'project', 'global'] },
    allowedTools: { type: 'array', items: { type: 'string' } },
  },
  additionalProperties: false,
} as const;

export const SCHEMAS = {
  requestEnvelope: REQUEST_ENVELOPE_SCHEMA,
  skillBundle: SKILL_BUNDLE_SCHEMA,
  mcpServerSpec: MCP_SERVER_SPEC_SCHEMA,
} as const;
