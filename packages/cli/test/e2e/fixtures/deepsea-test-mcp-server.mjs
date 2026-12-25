// 端到端测试用的 stdio MCP 服务器（p1c-desktop-client tasks 16.1「disabledMcpServers」），在开发 VM 里由真实 claude 启动：
// p1c-agent.e2e.test.ts 在工作目录的 .mcp.json 里配它（command 是 VM 上 node 的绝对路径，args 是本文件同步到
// ~/deepsea-e2e/work 后的绝对路径）。
//
// 只实现 claude 列工具要用的最小部分，按行分隔的 JSON-RPC 2.0：
//   initialize      回协议版本（照抄对方的）、tools 能力、服务器名；
//   tools/list      一个工具 deepsea_echo（参数 text，原样返回）；
//   tools/call      deepsea_echo 原样返回 text；
//   ping            回空结果；
//   其他带 id 的请求回 -32601，通知（没有 id）一律忽略。
// 标准输入结束就退出。不读写文件，不联网，不读环境变量。
import { createInterface } from 'node:readline';

const SERVER_NAME = 'deepsea-test-mcp';
const TOOL = {
  name: 'deepsea_echo',
  description: 'Echo the given text back (DeepSea end-to-end test tool).',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
};

function reply(id, body) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
}

function handle(msg) {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return;
  const { id, method, params } = msg;
  // 通知（以及对方发来的回应）不回
  if (id === undefined || id === null || typeof method !== 'string') return;
  switch (method) {
    case 'initialize':
      reply(id, {
        result: {
          protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: '0.0.0' },
        },
      });
      return;
    case 'tools/list':
      reply(id, { result: { tools: [TOOL] } });
      return;
    case 'tools/call': {
      if (params?.name !== TOOL.name) {
        reply(id, { error: { code: -32602, message: 'unknown tool' } });
        return;
      }
      const text = typeof params?.arguments?.text === 'string' ? params.arguments.text : '';
      reply(id, { result: { content: [{ type: 'text', text }] } });
      return;
    }
    case 'ping':
      reply(id, { result: {} });
      return;
    default:
      reply(id, { error: { code: -32601, message: 'method not found' } });
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (line.trim() === '') return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  handle(msg);
});
rl.on('close', () => process.exit(0));
