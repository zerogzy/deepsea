// 场景测试：audit-log / 审计里没有凭据 / 走一遍全部流程后
// 依据：openspec/changes/p2-manager/specs/audit-log/spec.md「审计里没有凭据」；tasks.md 13.1 清单第 1、5、7 条（走完全部流程
// 后审计文件和数据库里找不到任何一个密码、记住登录凭据、票据、后台会话凭据、接入凭据、授权 code；授权只记开始、成功；文件内容
// 不进审计）；CLAUDE.md「凭据」。
//
// 用已知的测试凭据走一遍：管理员登录、建子账号、建 VM、授权、分配、子账号登录、对话、exec、上传下载、改密码（子账号自己改、
// 管理员重置）、收回。中转端用原始连接模拟（授权、agent.logout 都由测试自己回）。之后在整个数据目录（审计文件、deepsea.db 及
// -wal、-shm 等）里逐个找这些秘密的原文。凭据全是测试现生成的假值。
import { streamEndFrame } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { changePassword, login, ticket } from '../../../../packages/client-core/src/account-api.ts';
import { startTestManager, TEST_ADMIN_PASSWORD } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { answerSubmit, isMethod, signInSubmit, startWithRaw } from '../claude-sign-in/helpers.ts';
import { createSubAccountAs, createVmAs, execResult, isResponse, mustConnectClient, sendRpc } from '../helpers.ts';
import { ep, filesContaining } from '../sub-accounts/helpers.ts';
import {
  agentStream,
  assistantText,
  auditRecords,
  call,
  collectStream,
  enc,
  isClientRequest,
  messagesOf,
  rawAuditAgent,
  mgrEvent,
  openSession,
  resultMessage,
  userMessage,
  waitAudit,
} from './helpers.ts';
import type { SubCtx } from './helpers.ts';

/** 这个用例要做十几次 scrypt 和几十次本机往返，比默认的 5 秒长。 */
const FULL_FLOW_TIMEOUT_MS = 30_000;

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

describe('audit-log / 审计里没有凭据 / 走一遍全部流程后', () => {
  test(
    '用已知的测试凭据走一遍全部流程：审计文件和数据库里找不到其中任何一个密码、凭据、票据和 code 的原文',
    async () => {
      const m = (tm = await startTestManager());
      const secrets: Array<[string, string]> = [['管理员密码', TEST_ADMIN_PASSWORD]];

      // 管理员登录（后台会话凭据）
      const s = await m.adminSession();
      secrets.push(['后台会话凭据', s.cookie.slice(s.cookie.indexOf('=') + 1)]);

      // 建子账号
      const pass1 = 'deepsea-test-alice-first-7Hq2';
      const aliceId = await createSubAccountAs(s, 'alice', pass1);
      secrets.push(['子账号的初始密码', pass1]);

      // 建 VM（接入凭据），中转端连上
      const { vmId, agentToken } = await createVmAs(m, s, 'vm-a');
      secrets.push(['接入凭据', agentToken]);
      const online = m.waitForLog('agent_online', (e) => e.agentId === vmId);
      const { A, mgr } = await rawAuditAgent(m, agentToken);
      await online;

      // 授权（链接的查询部分、code）
      const linkQuery = 'code=true&client_id=deepsea-test-client-9f&state=deepsea-test-state-Qw3';
      const code = 'deepsea-test-signin-code-Zx81#deepsea-test-state-Qw3';
      await startWithRaw(s, vmId, A, `https://claude.ai/oauth/authorize?${linkQuery}`);
      const submitP = signInSubmit(s, vmId, code);
      await answerSubmit(A, { ok: true });
      expect((await submitP).status).toBe(200);
      secrets.push(['授权链接的查询部分', linkQuery], ['授权 code', code], ['授权 code 的 # 左边', code.split('#')[0]!]);

      // 分配
      const assigned = await s.post(`/admin/api/vms/${vmId}/assign`, { subAccountId: aliceId });
      expect(assigned.status, `assign: ${String(assigned.body?.error)}`).toBe(200);

      // 子账号登录（记住登录的凭据）、换票据
      const lr = await login(ep(m), { username: 'alice', password: pass1, clientVersion: '1.0.0' });
      if (!lr.ok) throw new Error(`alice 登录失败：${lr.status}`);
      secrets.push(['记住登录的凭据', lr.refreshToken]);
      const tr = await ticket(ep(m), lr.refreshToken);
      if (!tr.ok) throw new Error(`换票据失败：${tr.status}`);
      secrets.push(['票据', tr.ticket]);
      const c = await mustConnectClient(m, tr.ticket);
      const ctx: SubCtx = { subId: aliceId, vmId, agentToken, A, mgr, c };

      // 对话
      await openSession(ctx, 's1');
      await call(c, A, 'send-1', 'session.send', { sid: 's1', message: userMessage('列一下家目录') }, { result: {} });
      mgrEvent(A, 's1', 1, assistantText('家目录里有 project 和 notes.txt。'));
      mgrEvent(A, 's1', 2, resultMessage());

      // exec
      await call(c, A, 'x1', 'exec', { command: 'ls ~', stdin: 'ignored' }, { result: execResult('project\nnotes.txt\n') });

      // 上传
      sendRpc(c, 'up-1', 'fs.upload', { streamId: 1, path: '/home/deepsea/up.txt' });
      const upReq = await A.next(isClientRequest('fs.upload'));
      A.send({ ch: 'rpc', id: upReq.id, result: {} });
      expect((await c.next(isResponse('up-1'))).error).toBeUndefined();
      c.sendStream({ op: 'data', streamId: 1, data: enc('uploaded content deepsea-test-upload-body') });
      await A.nextStream((f) => f.op === 'data' && f.streamId === 1);
      agentStream(A, upReq.cid as string, streamEndFrame(1, { bytes: 41 }));
      await collectStream(c, 1);

      // 下载
      sendRpc(c, 'dl-2', 'fs.download', { streamId: 2, path: '/home/deepsea/notes.txt' });
      const dlReq = await A.next(isClientRequest('fs.download'));
      A.send({ ch: 'rpc', id: dlReq.id, result: { size: 33, mtimeMs: 0 } });
      expect((await c.next(isResponse('dl-2'))).error).toBeUndefined();
      agentStream(A, dlReq.cid as string, { op: 'data', streamId: 2, data: enc('deepsea-test-download-body-000000') });
      agentStream(A, dlReq.cid as string, streamEndFrame(2, { bytes: 33 }));
      await collectStream(c, 2);
      secrets.push(['上传的文件内容', 'deepsea-test-upload-body'], ['下载的文件内容', 'deepsea-test-download-body']);

      // 改密码：子账号自己改，管理员再重置
      const pass2 = 'deepsea-test-alice-second-3Lp9';
      const cp = await changePassword(ep(m), lr.refreshToken, { oldPassword: pass1, newPassword: pass2 });
      if (!cp.ok) throw new Error(`改密码失败：${cp.status}`);
      secrets.push(['子账号改后的密码', pass2], ['改密码后的记住登录凭据', cp.refreshToken]);
      const pass3 = 'deepsea-test-alice-reset-8Vb4';
      expect((await s.post(`/admin/api/sub-accounts/${aliceId}/reset-password`, { password: pass3 })).status).toBeLessThan(300);
      secrets.push(['管理员重置的密码', pass3]);

      // 收回（中转端回 agent.logout）
      const destroyP = s.post(`/admin/api/vms/${vmId}/destroy`, { confirmName: 'vm-a' });
      const logout = await A.next(isMethod('agent.logout'));
      A.send({ ch: 'rpc', id: logout.id, result: {} });
      expect((await destroyP).status).toBe(200);

      // 前提：流程里的每一类操作都记进了审计（审计是空的时下面的断言会空过）
      const recs = await waitAudit(
        m,
        (r) =>
          messagesOf(r, 's1').length >= 2 &&
          r.some((x) => x.cat === 'exec') &&
          r.filter((x) => x.kind === 'transfer').length >= 2 &&
          r.some((x) => x.cat === 'admin' && x.action === 'vm.destroy'),
        '流程里的各类记录',
      );
      for (const cat of ['chat', 'exec', 'file', 'admin', 'login']) expect(recs.some((x) => x.cat === cat), `有 ${cat} 类的记录`).toBe(true);
      expect(recs.some((x) => x.cat === 'admin' && x.action === 'sign_in.start')).toBe(true);
      expect(recs.some((x) => x.cat === 'admin' && x.action === 'sign_in.succeeded')).toBe(true);
      expect(recs.some((x) => x.cat === 'login' && x.who === 'sub' && x.action === 'login')).toBe(true);
      expect(recs.some((x) => x.cat === 'login' && x.who === 'admin' && x.action === 'login')).toBe(true);

      // 关掉管理端前先等写完；数据库的 -wal 里也查
      await auditRecords(m);
      for (const [what, secret] of secrets) {
        expect(filesContaining(m.dir, secret), `${what}（长度 ${secret.length}）出现在数据目录的文件里`).toEqual([]);
      }
    },
    FULL_FLOW_TIMEOUT_MS,
  );
});
