// 场景测试（单元层）：client-package「连接文件的格式」（p3b-vm-access design.md 决策 11，tasks.md 18.2）的校验函数，
// 以及 desktop-client「安装包自带连接信息」「手选的 CA 文件只保存证书」用到的 certificateBlocks、connectionFilePath、
// loadBundledConnection（client/src/main/bundled-connection.ts）。
//
// 场景「地址不是 wss」「caPem 里混进了私钥」在这一层测校验函数的结果（field、message）；打包脚本以非 0 退出、不产出文件
// 在 dist-args.test.ts 里用子进程测。「合规的连接文件」「不带连接文件」是端到端层的（真的打一次包，用户决定不做）。
//
// 造数据：
// - 证书和私钥：bundle-helpers.ts 的 testPems()，测试里生成的两张自签 CA（ECDSA P-256，私钥 PKCS#8 "PRIVATE KEY"）和一把
//   SEC1 的 "EC PRIVATE KEY"，都是假的；
// - "不回显 caPem 的内容"：私钥 PEM 的每一行（含 BEGIN/END 行）都不在 message 里；
// - 文件：makeTempDir 里写；"太大"的文件是 MAX_CONNECTION_FILE_BYTES 个空格加一份合规的 JSON（只有大小不合格）。
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import {
  certificateBlocks,
  CONNECTION_FILE_ENV,
  CONNECTION_FILE_NAME,
  connectionFilePath,
  loadBundledConnection,
  MAX_CONNECTION_FILE_BYTES,
  parseConnectionFile,
} from '../../../src/main/bundled-connection.ts';
import type { ConnectionFileField, ConnectionFileResult } from '../../../src/main/bundled-connection.ts';
import { pemLines, testPems } from '../desktop-client/bundle-helpers.ts';
import type { TestPems } from '../desktop-client/bundle-helpers.ts';

const URL_OK = 'wss://frps.example.com:18444/client';

let p: TestPems;
beforeAll(async () => {
  p = await testPems();
});

const json = (o: unknown): string => JSON.stringify(o);

/** 断言不合规、是 field 这一处，message 里写明了字段名（json、extra 只断言 field）。 */
function expectBad(r: ConnectionFileResult, field: ConnectionFileField, nameInMessage?: string): string {
  expect(r.ok, `应判不合规：${JSON.stringify(r)}`).toBe(false);
  if (r.ok) return '';
  expect(r.field).toBe(field);
  expect(typeof r.message).toBe('string');
  expect(r.message).not.toBe('');
  if (nameInMessage !== undefined) expect(r.message).toContain(nameInMessage);
  return r.message;
}

function expectNoLines(message: string, pem: string): void {
  for (const line of pemLines(pem)) expect(message, `错误信息不应回显 caPem 的这一行：${line}`).not.toContain(line);
}

// ---------- parseConnectionFile ----------

describe('parseConnectionFile', () => {
  test('连接文件的格式 / 地址不是 wss：url 是 ws://frps.example.com:18444/client，判不合规，错误信息指出是 url', () => {
    const r = parseConnectionFile(json({ v: 1, url: 'ws://frps.example.com:18444/client', caPem: p.caA.certPem }));
    expectBad(r, 'url', 'url');
  });

  test('连接文件的格式 / 地址不是 wss：https://、没有协议的地址也判不合规，指出是 url', () => {
    for (const url of ['https://frps.example.com:18444/client', 'frps.example.com:18444/client', 'WSS-ish://frps.example.com/client', '']) {
      expectBad(parseConnectionFile(json({ v: 1, url, caPem: p.caA.certPem })), 'url', 'url');
    }
  });

  test('连接文件的格式 / 地址不是 wss：路径不是 /client（/agent、没有路径、/client/x）判不合规，指出是 url', () => {
    for (const url of ['wss://frps.example.com:18444/agent', 'wss://frps.example.com:18444', 'wss://frps.example.com:18444/', 'wss://frps.example.com:18444/client/x']) {
      expectBad(parseConnectionFile(json({ v: 1, url, caPem: p.caA.certPem })), 'url', 'url');
    }
  });

  test('连接文件的格式 / 地址不是 wss：url 不是字符串、缺 url，指出是 url', () => {
    expectBad(parseConnectionFile(json({ v: 1, url: 18444, caPem: p.caA.certPem })), 'url', 'url');
    expectBad(parseConnectionFile(json({ v: 1, caPem: p.caA.certPem })), 'url', 'url');
  });

  test('连接文件的格式 / caPem 里混进了私钥：证书后面跟着 PRIVATE KEY 块，判不合规，错误信息指出是 caPem，不回显它的内容', () => {
    const caPem = p.caA.certPem + p.caA.keyPem;
    // 前提：造的 caPem 里确实有私钥块
    expect(caPem).toContain('-----BEGIN PRIVATE KEY-----');
    const message = expectBad(parseConnectionFile(json({ v: 1, url: URL_OK, caPem })), 'caPem', 'caPem');
    expectNoLines(message, p.caA.keyPem);
    expectNoLines(message, p.caA.certPem);
  });

  test('连接文件的格式 / caPem 里混进了私钥：私钥在证书前面、EC PRIVATE KEY、只有私钥，都判不合规，不回显内容', () => {
    const cases = [p.caA.keyPem + p.caA.certPem, p.caA.certPem + p.ecKey, p.ecKey, p.caB.keyPem];
    expect(p.ecKey).toContain('-----BEGIN EC PRIVATE KEY-----');
    for (const caPem of cases) {
      const message = expectBad(parseConnectionFile(json({ v: 1, url: URL_OK, caPem })), 'caPem', 'caPem');
      expectNoLines(message, p.caA.keyPem);
      expectNoLines(message, p.caB.keyPem);
      expectNoLines(message, p.ecKey);
    }
  });

  test('连接文件的格式：caPem 里证书块之外有别的文字、空串、没有证书块、不是字符串、缺 caPem，指出是 caPem', () => {
    const cases: unknown[] = [`note: deepsea-test\n${p.caA.certPem}`, `${p.caA.certPem}trailing deepsea-test text\n`, '', 'not a pem', 42, null];
    for (const caPem of cases) expectBad(parseConnectionFile(json({ v: 1, url: URL_OK, caPem })), 'caPem', 'caPem');
    expectBad(parseConnectionFile(json({ v: 1, url: URL_OK })), 'caPem', 'caPem');
  });

  test('连接文件的格式：有多余的键时判不合规（extra）', () => {
    expectBad(parseConnectionFile(json({ v: 1, url: URL_OK, caPem: p.caA.certPem, token: 'deepsea-test-fake' })), 'extra');
    expectBad(parseConnectionFile(json({ v: 1, url: URL_OK, caPem: p.caA.certPem, caKey: p.caA.keyPem })), 'extra');
  });

  test('连接文件的格式：不是 JSON、不是 JSON 对象时判不合规（json）', () => {
    for (const text of ['', '{', 'v=1', `{"v":1,"url":"${URL_OK}"`, '[]', 'null', '"x"', '1', json([{ v: 1, url: URL_OK, caPem: p.caA.certPem }])]) {
      expectBad(parseConnectionFile(text), 'json');
    }
  });

  test('连接文件的格式：v 不是 1（2、"1"、缺 v）判不合规（v）', () => {
    for (const v of [2, '1', 0, null]) expectBad(parseConnectionFile(json({ v, url: URL_OK, caPem: p.caA.certPem })), 'v');
    expectBad(parseConnectionFile(json({ url: URL_OK, caPem: p.caA.certPem })), 'v');
  });

  test('连接文件的格式：合规的连接文件（一张证书）校验通过，地址和 caPem 原样返回', () => {
    expect(parseConnectionFile(json({ v: 1, url: URL_OK, caPem: p.caA.certPem }))).toEqual({ ok: true, connection: { url: URL_OK, caPem: p.caA.certPem } });
  });

  test('连接文件的格式：合规的连接文件（两张证书，中间有空行）校验通过，键的顺序不要求', () => {
    const caPem = `${p.caA.certPem}\n\n${p.caB.certPem}`;
    expect(parseConnectionFile(json({ caPem, url: URL_OK, v: 1 }))).toEqual({ ok: true, connection: { url: URL_OK, caPem } });
  });

  test('连接文件的格式：合规的连接文件，JSON 有缩进和换行、地址是 IP 和 localhost 也通过', () => {
    for (const url of ['wss://203.0.113.7:18444/client', 'wss://localhost:443/client']) {
      const text = JSON.stringify({ v: 1, url, caPem: p.caA.certPem }, null, 2) + '\n';
      expect(parseConnectionFile(text)).toEqual({ ok: true, connection: { url, caPem: p.caA.certPem } });
    }
  });
});

// ---------- certificateBlocks ----------

describe('certificateBlocks', () => {
  test('手选的 CA 文件只保存证书 / 文件里同时有证书和私钥：只取出 CERTIFICATE 块，按出现的顺序，私钥丢掉', () => {
    // 私钥用和这两张证书无关的（pkcs8Key、ecKey）：证书自己的 EC 私钥 PEM 里带着同一个公钥点，有的行会是证书某一行的子串
    const text = `${p.pkcs8Key}${p.caA.certPem}comment deepsea-test\n${p.ecKey}${p.caB.certPem}`;
    const keyLines = [...pemLines(p.pkcs8Key), ...pemLines(p.ecKey)];
    const certs = p.caA.certPem + p.caB.certPem;
    // 前提：私钥的行本来就不在证书里
    for (const line of keyLines) expect(certs).not.toContain(line);
    const blocks = certificateBlocks(text);
    expect(blocks).toEqual([p.caA.certPem.trim(), p.caB.certPem.trim()]);
    const joined = blocks.join('\n');
    for (const line of keyLines) expect(joined).not.toContain(line);
  });

  test('手选的 CA 文件只保存证书 / 文件里只有私钥：一个块也没有，返回空数组', () => {
    expect(certificateBlocks(p.caA.keyPem)).toEqual([]);
    expect(certificateBlocks(p.ecKey)).toEqual([]);
    expect(certificateBlocks('')).toEqual([]);
    expect(certificateBlocks('not a pem')).toEqual([]);
  });

  test('certificateBlocks：每块从 BEGIN CERTIFICATE 行到 END CERTIFICATE 行，含这两行', () => {
    const [block] = certificateBlocks(p.caA.certPem);
    expect(block).toBeDefined();
    expect(block!.startsWith('-----BEGIN CERTIFICATE-----')).toBe(true);
    expect(block!.endsWith('-----END CERTIFICATE-----')).toBe(true);
  });
});

// ---------- connectionFilePath ----------

describe('connectionFilePath', () => {
  const resources = path.join('C:', 'deepsea-test-app', 'resources');
  const custom = path.join('C:', 'deepsea-test-elsewhere', 'conn.json');

  test('安装包自带连接信息：打包后是 resourcesPath 下的 deepsea-connection.json，不认环境变量', () => {
    expect(CONNECTION_FILE_NAME).toBe('deepsea-connection.json');
    expect(connectionFilePath({ packaged: true, resourcesPath: resources, env: {} })).toBe(path.join(resources, CONNECTION_FILE_NAME));
    expect(connectionFilePath({ packaged: true, resourcesPath: resources, env: { [CONNECTION_FILE_ENV]: custom } })).toBe(path.join(resources, CONNECTION_FILE_NAME));
  });

  test('安装包自带连接信息：没打包时只认 DEEPSEA_CONNECTION_FILE，没设或为空时没有连接文件', () => {
    expect(CONNECTION_FILE_ENV).toBe('DEEPSEA_CONNECTION_FILE');
    expect(connectionFilePath({ packaged: false, resourcesPath: resources, env: { [CONNECTION_FILE_ENV]: custom } })).toBe(custom);
    expect(connectionFilePath({ packaged: false, resourcesPath: resources, env: {} })).toBeNull();
    expect(connectionFilePath({ packaged: false, resourcesPath: resources, env: { [CONNECTION_FILE_ENV]: '' } })).toBeNull();
    expect(connectionFilePath({ packaged: false, resourcesPath: resources, env: { [CONNECTION_FILE_ENV]: undefined } })).toBeNull();
  });
});

// ---------- loadBundledConnection ----------

describe('loadBundledConnection', () => {
  test('安装包自带连接信息 / 没有连接文件：file 为 null、文件不存在时是 none', () => {
    const dir = makeTempDir('bundle-load');
    expect(loadBundledConnection(null)).toEqual({ kind: 'none' });
    expect(loadBundledConnection(path.join(dir, 'missing.json'))).toEqual({ kind: 'none' });
  });

  test('安装包自带连接信息 / 连接文件损坏：不是 JSON、url 以 ws:// 开头、缺 caPem、caPem 混进私钥，都是 broken', () => {
    const dir = makeTempDir('bundle-load');
    const bad = [
      'deepsea-test not json {',
      json({ v: 1, url: 'ws://frps.example.com:18444/client', caPem: p.caA.certPem }),
      json({ v: 1, url: URL_OK }),
      json({ v: 1, url: URL_OK, caPem: p.caA.certPem + p.caA.keyPem }),
    ];
    bad.forEach((text, i) => {
      const file = path.join(dir, `bad-${i}.json`);
      writeFileSync(file, text);
      expect(loadBundledConnection(file), `第 ${i} 个`).toEqual({ kind: 'broken' });
    });
  });

  test('安装包自带连接信息 / 连接文件损坏：超过大小上限、路径是个目录（读不了），是 broken，不抛出', () => {
    const dir = makeTempDir('bundle-load');
    const big = path.join(dir, 'big.json');
    writeFileSync(big, ' '.repeat(MAX_CONNECTION_FILE_BYTES) + json({ v: 1, url: URL_OK, caPem: p.caA.certPem }));
    expect(loadBundledConnection(big)).toEqual({ kind: 'broken' });
    const sub = path.join(dir, 'a-dir.json');
    mkdirSync(sub);
    expect(loadBundledConnection(sub)).toEqual({ kind: 'broken' });
  });

  test('安装包自带连接信息：合规的连接文件是 ok，带地址和 CA', () => {
    const dir = makeTempDir('bundle-load');
    const file = path.join(dir, CONNECTION_FILE_NAME);
    writeFileSync(file, json({ v: 1, url: URL_OK, caPem: p.caA.certPem }));
    expect(loadBundledConnection(file)).toEqual({ kind: 'ok', connection: { url: URL_OK, caPem: p.caA.certPem } });
  });
});
