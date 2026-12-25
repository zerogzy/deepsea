// 假的使用端入口：真实 WSS（测试 CA），由测试决定握手回什么状态码、什么时候以什么关闭码断开。
// 测使用端（命令行客户端、桌面应用的连接部分）对管理端拒绝握手、关闭连接的处理，不需要真的管理端和中转端。
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { generateCa, issueServerCert } from '../../../manager/src/tls.ts';

export interface FakeClientEntry {
  /** wss://localhost:<端口>/client */
  readonly url: string;
  /** 测试 CA 的证书 PEM。 */
  readonly ca: string;
  /** 收到的握手次数（含被拒的）。 */
  readonly handshakes: number;
  /** 每次握手的 Authorization 头（含被拒的），按顺序。 */
  readonly authorizations: Array<string | undefined>;
  /** 已升级的连接，按顺序。 */
  readonly conns: WebSocket[];
  /** 收到的 RPC 请求的方法名，按顺序（所有连接）。 */
  readonly rpcs: string[];
  /** 握手时回的状态码；undefined 表示升级。可以随时改。 */
  reject: number | undefined;
  close(): Promise<void>;
}

export interface FakeClientEntryOptions {
  /** 收到一个 RPC 请求时调用，返回要回的 result（undefined 不回）。默认 session.list 回空列表，别的不回。 */
  onRpc?: (method: string, params: unknown) => unknown;
}

const defaultOnRpc = (method: string): unknown => (method === 'session.list' ? { sessions: [] } : undefined);

export async function startFakeClientEntry(options: FakeClientEntryOptions = {}): Promise<FakeClientEntry> {
  const onRpc = options.onRpc ?? defaultOnRpc;
  const ca = await generateCa({ commonName: 'DeepSea Test CA' });
  const cert = await issueServerCert(ca, ['localhost', '127.0.0.1']);
  const server = https.createServer({ cert: cert.certPem, key: cert.keyPem });
  const wss = new WebSocketServer({ noServer: true });
  let handshakes = 0;
  const authorizations: Array<string | undefined> = [];
  const conns: WebSocket[] = [];
  const rpcs: string[] = [];
  const entry = {
    url: '',
    ca: ca.certPem,
    get handshakes() {
      return handshakes;
    },
    authorizations,
    conns,
    rpcs,
    reject: undefined as number | undefined,
    async close() {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
  server.on('upgrade', (req, socket, head) => {
    handshakes++;
    authorizations.push(req.headers.authorization);
    if (entry.reject !== undefined) {
      socket.end(`HTTP/1.1 ${entry.reject} Rejected\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      conns.push(ws);
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        let f: { ch?: unknown; id?: unknown; method?: unknown; params?: unknown };
        try {
          f = JSON.parse(data.toString()) as typeof f;
        } catch {
          return;
        }
        if (f.ch !== 'rpc' || typeof f.method !== 'string') return;
        rpcs.push(f.method);
        const result = onRpc(f.method, f.params);
        if (result !== undefined) ws.send(JSON.stringify({ ch: 'rpc', id: f.id, result }));
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  entry.url = `wss://localhost:${(server.address() as AddressInfo).port}/client`;
  return entry;
}
