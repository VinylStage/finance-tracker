#!/usr/bin/env node
'use strict';

// finance-tracker MCP 브리지(ADR 0011). Claude Desktop 이 stdio 로 띄운다.
//
//   Claude Desktop ──stdio──▶ 이 프로세스 ──HTTP──▶ 앱(127.0.0.1) ──▶ SQLite
//
// 이 프로세스는 DB 를 열지 않고, 앱 서버를 켜지도 않는다.

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  ListToolsRequestSchema, CallToolRequestSchema, ListPromptsRequestSchema, GetPromptRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');
const { createClient, DEFAULT_BASE_URL } = require('./client');
const { TOOLS, listTools } = require('./tools');
const { PROMPTS, getPrompt } = require('./prompts');
const { version } = require('../package.json');

function readConfig(env = process.env) {
  return {
    baseUrl: env.FT_BASE_URL || DEFAULT_BASE_URL,
    writeEnabled: env.FT_MCP_WRITE === '1',
  };
}

function buildServer({ config = readConfig(), client, tools = TOOLS } = {}) {
  const api = client || createClient({ baseUrl: config.baseUrl });
  const ctx = { writeEnabled: config.writeEnabled };
  const visible = listTools(ctx, tools);

  const server = new Server(
    { name: 'finance-tracker', version },
    { capabilities: { tools: {}, prompts: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: visible.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = visible.find((t) => t.name === req.params.name);
    if (!tool) {
      return { isError: true, content: [{ type: 'text', text: `없는 툴입니다: ${req.params.name}` }] };
    }
    try {
      const result = await tool.handler(api, req.params.arguments || {}, ctx);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: e.message }] };
    }
  });

  // 프롬프트(#745)는 툴 호출 순서를 적은 문장일 뿐 데이터를 읽지 않는다.
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: PROMPTS.map((p) => ({ name: p.name, title: p.title, description: p.description, arguments: p.arguments })),
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (req) => {
    const p = getPrompt(req.params.name, req.params.arguments);
    if (!p) throw new Error(`없는 프롬프트입니다: ${req.params.name}`);
    return p;
  });

  return server;
}

async function main() {
  const server = buildServer();
  await server.connect(new StdioServerTransport());
}

if (require.main === module) {
  main().catch((e) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  });
}

module.exports = { buildServer, readConfig };
