#!/usr/bin/env node
// HTTP 冒烟：真实拉起 Streamable HTTP 服务 + mock 上游，验证鉴权透传、产物签名下载与端点状态。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startMockImageUpstream, TINY_PNG } from './mockImageUpstream.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'img-mcp-http-'));
const mock = await startMockImageUpstream();
const port = 18422 + Math.floor(Math.random() * 1500);
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['src/index.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    ...process.env,
    MCP_TRANSPORT: 'http',
    MCP_HTTP_PORT: String(port),
    FREE_API_BASE_URL: mock.url,
    MCP_ARTIFACT_DIR: tmpDir,
    MCP_ARTIFACT_TTL_SEC: '60',
    LOG_LEVEL: 'error',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (c) => { stderr += c.toString(); });

let failed = 0;
const check = (name, ok, detail = '') => {
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (!ok) failed += 1;
};
async function waitReady() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return await r.json();
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`HTTP 服务未就绪：${stderr.slice(-500)}`);
}

let client = null;
let anon = null;
try {
  const health = await waitReady();
  check('GET /healthz', health.ok === true && health.name === 'free-api-image' && health.tools === 4, JSON.stringify(health));
  const ver = await (await fetch(`${base}/version`)).json();
  check('GET /version', ver.name === 'free-api-image' && ver.tools === 4);

  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: 'Bearer good-token' } },
  });
  client = new Client({ name: 'image-http-smoke', version: '0.0.1' });
  await client.connect(transport);
  const listed = await client.listTools();
  check('POST /mcp initialize + tools/list', listed.tools?.length === 4
    && listed.tools.some((t) => t.name === 'make_id_photo'), `got ${listed.tools?.length}`);

  const res = await client.callTool({
    name: 'process_image',
    arguments: { file: { base64: TINY_PNG.toString('base64'), filename: 'a.png' }, format: 'png' },
  });
  const out = JSON.parse(res.content?.[0]?.text || '{}');
  check('HTTP 工具调用成功并返回签名下载 URL', !res.isError && out.output?.download_url?.startsWith(`${base}/artifacts/`)
    && !out.output?.file_path && out.output?.base64 === undefined);
  const dl = await fetch(out.output.download_url);
  const dlBuf = Buffer.from(await dl.arrayBuffer());
  check('GET /artifacts 下载内容正确', dl.status === 200 && dlBuf.equals(TINY_PNG)
    && (dl.headers.get('content-type') || '').includes('image/png'));

  const tampered = new URL(out.output.download_url);
  tampered.searchParams.set('sig', '0'.repeat(64));
  check('篡改产物签名返回 403', (await fetch(tampered)).status === 403);
  const missing = await fetch(`${base}/artifacts/nope/a.png?exp=1&sig=x`);
  check('不存在产物返回 404', missing.status === 404);

  anon = new Client({ name: 'image-http-anon', version: '0.0.1' });
  await anon.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const anonRes = await anon.callTool({ name: 'get_quota', arguments: {} });
  check('HTTP 无令牌返回 [AUTH_REQUIRED]', anonRes.isError === true && (anonRes.content?.[0]?.text || '').includes('[AUTH_REQUIRED]'));

  const getMcp = await fetch(`${base}/mcp`);
  check('GET /mcp → 405 Allow: POST', getMcp.status === 405 && getMcp.headers.get('allow') === 'POST');
  const sse = await fetch(`${base}/sse`);
  check('GET /sse → 404', sse.status === 404);
  const badJson = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' });
  check('非法 JSON → 400 JSON', badJson.status === 400 && (badJson.headers.get('content-type') || '').includes('application/json'));
} catch (e) {
  check('HTTP 冒烟异常', false, e?.stack || String(e));
} finally {
  if (client) await client.close().catch(() => {});
  if (anon) await anon.close().catch(() => {});
  await mock.close();
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 1500);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
