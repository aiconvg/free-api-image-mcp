#!/usr/bin/env node
// 图片 MCP 单测（离线 mock 上游）：正常路径、文件输入/SSRF、大小上限、鉴权、错误映射、产物 TTL。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { startMockImageUpstream, TINY_PNG } from './mockImageUpstream.js';
import { createContext } from '../src/context.js';
import { createArtifactStore } from '../src/lib/artifacts.js';
import { isPrivateIp, fetchPublicUrl } from '../src/lib/ssrf.js';
import { resolveFileInput, sniffBuffer, sanitizeFilename } from '../src/lib/fileInput.js';
import { ToolError } from '../src/lib/errors.js';
import { TOOLS, processImageTool, removeBackgroundTool, makeIdPhotoTool, getQuotaTool } from '../src/tools/index.js';

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  if (ok) passed++; else failed++;
};
const expectCode = async (fn, code) => {
  try {
    await fn();
    return { ok: false, detail: '未抛错' };
  } catch (e) {
    return { ok: e instanceof ToolError && e.code === code, detail: `${e?.name}:${e?.code}:${e?.message}` };
  }
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'img-mcp-test-'));
const mock = await startMockImageUpstream();
try {
  // 1) SSRF / 文件输入
  const privateCases = [
    '127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1',
    '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '::ffff:a00:1', '::7f00:1',
    '64:ff9b::7f00:1', '2002:7f00:1::', '2001:0:4136:e378::1', '2001:db8::1',
    'fc00::1', 'fe80::1', 'ff02::1',
  ];
  check('SSRF 拒绝私网/回环/元数据地址（含 IPv4-mapped/NAT64/6to4/Teredo）', privateCases.every((ip) => isPrivateIp(ip)));
  check('SSRF 放行公网地址', ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8']
    .every((ip) => !isPrivateIp(ip)));
  const rMappedLoop = await expectCode(() => fetchPublicUrl('http://[::ffff:7f00:1]/a.png'), 'URL_NOT_ALLOWED');
  check('URL IPv4-mapped IPv6 回环地址被拒', rMappedLoop.ok, rMappedLoop.detail);
  const rMappedMeta = await expectCode(() => fetchPublicUrl('http://[::ffff:a9fe:a9fe]/latest/meta-data'), 'URL_NOT_ALLOWED');
  check('URL IPv4-mapped IPv6 元数据地址被拒', rMappedMeta.ok, rMappedMeta.detail);
  const rLocal = await expectCode(() => fetchPublicUrl('http://127.0.0.1:3001/a.png'), 'URL_NOT_ALLOWED');
  check('URL 127.0.0.1 被拒', rLocal.ok, rLocal.detail);
  const rLocalhost = await expectCode(() => fetchPublicUrl('http://localhost/a.png'), 'URL_NOT_ALLOWED');
  check('URL localhost 被拒', rLocalhost.ok, rLocalhost.detail);
  const rMetas = await expectCode(() => fetchPublicUrl('http://169.254.169.254/latest/meta-data'), 'URL_NOT_ALLOWED');
  check('URL 云元数据地址被拒', rMetas.ok, rMetas.detail);
  const rProto = await expectCode(() => fetchPublicUrl('file:///etc/passwd'), 'URL_NOT_ALLOWED');
  check('URL 非 http(s) 被拒', rProto.ok, rProto.detail);
  const rUser = await expectCode(() => fetchPublicUrl('http://user:pass@example.com/a.png'), 'URL_NOT_ALLOWED');
  check('URL 带账号密码被拒', rUser.ok, rUser.detail);
  const rDns = await expectCode(() => fetchPublicUrl('http://evil.example/a.png', { lookupImpl: async () => [{ address: '10.1.2.3', family: 4 }] }), 'URL_NOT_ALLOWED');
  check('URL DNS 解析到内网被拒', rDns.ok, rDns.detail);

  const b64 = TINY_PNG.toString('base64');
  const f1 = await resolveFileInput({ base64: `data:image/png;base64,${b64}` }, { maxBytes: 1024 * 1024 });
  check('Base64 Data URL 解析并识别 PNG', f1.detected.ext === 'png' && f1.mime === 'image/png' && f1.filename.endsWith('.png'));
  const rBoth = await expectCode(() => resolveFileInput({ url: 'https://example.com/a.png', base64: b64 }), 'INVALID_PARAM');
  check('url 与 base64 同时提供被拒', rBoth.ok, rBoth.detail);
  const rNeither = await expectCode(() => resolveFileInput({}), 'INVALID_PARAM');
  check('url 与 base64 都缺被拒', rNeither.ok, rNeither.detail);
  const rBadB64 = await expectCode(() => resolveFileInput({ base64: '!!!!notbase64' }), 'INVALID_PARAM');
  check('非法 Base64 被拒', rBadB64.ok, rBadB64.detail);
  const rBig = await expectCode(() => resolveFileInput({ base64: b64 }, { maxBytes: 10 }), 'PAYLOAD_TOO_LARGE');
  check('超过大小上限被拒', rBig.ok, rBig.detail);
  check('文件名清洗去除路径与控制字符', sanitizeFilename('../../a/b"c.png') === 'b_c.png');
  check('魔数识别 JPEG/PDF', sniffBuffer(Buffer.from([0xff, 0xd8, 0xff, 0x00])).ext === 'jpg'
    && sniffBuffer(Buffer.from('%PDF-1.7')).ext === 'pdf');

  // 2) 上下文与正常路径
  const makeCtx = (extra = {}) => createContext({
    transport: 'stdio',
    env: {
      FREE_API_BASE_URL: mock.url,
      MCP_ARTIFACT_DIR: tmpDir,
      MCP_ARTIFACT_TTL_SEC: '60',
      MCP_INLINE_MAX_BYTES: '1048576',
      ...extra.env,
    },
    token: extra.token !== undefined ? extra.token : 'good-token',
    allowGuest: extra.allowGuest,
    fetchUrlImpl: extra.fetchUrlImpl,
  });
  const ctx = makeCtx();
  const ctx2 = makeCtx();
  const p = await processImageTool.handler({
    file: { base64: b64, filename: 'photo.png' },
    format: 'jpg',
    quality: 70,
    max_width: 800,
    max_height: 600,
    watermark: 'test',
    position: 'center',
    opacity: 0.4,
    font_size: 24,
  }, ctx);
  const imgReq = mock.state.requests.filter((r) => r.path === '/img/v1/process').pop();
  check('process_image 请求参数正确', imgReq.query.filename === 'photo.png' && imgReq.query.format === 'jpg'
    && imgReq.query.quality === '70' && imgReq.query.maxWidth === '800' && imgReq.query.maxHeight === '600'
    && imgReq.query.watermark === 'test' && imgReq.query.position === 'center' && imgReq.query.opacity === '0.4'
    && imgReq.query.fontSize === '24');
  check('process_image 上游收到原始图片字节', imgReq.body.equals(TINY_PNG) && imgReq.headers['content-type'] === 'application/octet-stream');
  check('process_image 返回元数据与 TTL 产物', p.image.format === 'jpeg' && p.image.width === 800
    && p.image.watermark === true && p.output.mime === 'image/png' && p.output.filename === 'photo.jpg'
    && p.output.bytes === TINY_PNG.length && typeof p.output.expires_at === 'string'
    && fs.existsSync(p.output.file_path) && p.output.base64 === b64);

  // URL 输入（注入 fetchUrlImpl 验证完整分支；实际 SSRF 已在上方单测）
  const pUrl = await processImageTool.handler({
    file: { url: 'https://cdn.example.com/pic.png', filename: 'from-url.png' },
    format: 'png',
  }, makeCtx({
    fetchUrlImpl: async (url) => ({ buffer: TINY_PNG, contentType: 'image/png', filename: 'pic.png', finalUrl: url }),
  }));
  check('process_image 支持 URL 输入', pUrl.input.source === 'url' && pUrl.input.bytes === TINY_PNG.length
    && pUrl.output.filename === 'from-url.png');

  // 3) 去背景 / 证件照
  const rb = await removeBackgroundTool.handler({ file: { base64: b64, filename: 'cat.png' } }, makeCtx());
  const rbReq = mock.state.requests.filter((r) => r.path === '/rembg/api/remove').pop();
  check('remove_background 走 multipart 字段 file', rbReq.body.includes(Buffer.from('name="file"'))
    && rbReq.body.includes(TINY_PNG) && rb.output.filename === 'cat-nobg.png' && rb.output.mime === 'image/png');

  const idp = await makeIdPhotoTool.handler({ file: { base64: b64, filename: 'face.jpg' }, width: 295, height: 413, hd: true, dpi: 300 }, makeCtx());
  const idReq = mock.state.requests.filter((r) => r.path === '/idphoto/idphoto').pop();
  check('make_id_photo 表单字段正确', idReq.body.includes(Buffer.from('name="input_image"'))
    && idReq.body.includes(Buffer.from('name="width"')) && idReq.body.includes(Buffer.from('295'))
    && idReq.body.includes(Buffer.from('name="hd"')) && idReq.body.includes(Buffer.from('true')));
  check('make_id_photo 返回标准照与高清照产物', idp.standard.mime === 'image/png' && idp.hd?.mime === 'image/png'
    && idp.standard.bytes === TINY_PNG.length && idp.hd.base64 === b64);

  mock.state.idphotoNoFace = true;
  const noFace = await expectCode(() => makeIdPhotoTool.handler({ file: { base64: b64 } }, makeCtx()), 'NO_FACE_DETECTED');
  check('上游 422 NO_FACE_DETECTED 映射为 NO_FACE_DETECTED', noFace.ok, noFace.detail);
  mock.state.idphotoNoFace = false;
  mock.state.idphotoStatus = 500;
  mock.state.idphotoErrorBody = { error: 'Internal Server Error' };
  const idp500 = await expectCode(() => makeIdPhotoTool.handler({ file: { base64: b64 } }, makeCtx()), 'UPSTREAM_ERROR');
  check('上游任意 500 仍映射 UPSTREAM_ERROR（不误报无脸）', idp500.ok, idp500.detail);
  mock.state.idphotoStatus = 200;
  mock.state.idphotoErrorBody = null;

  // 4) 鉴权与访客模式
  const noTok = await expectCode(() => processImageTool.handler({ file: { base64: b64 } }, makeCtx({ token: '' })), 'AUTH_REQUIRED');
  check('未配置令牌默认 AUTH_REQUIRED', noTok.ok, noTok.detail);
  const badTok = await expectCode(() => processImageTool.handler({ file: { base64: b64 } }, makeCtx({ token: 'bad-token' })), 'AUTH_INVALID');
  check('无效令牌 AUTH_INVALID（不降级游客）', badTok.ok, badTok.detail);
  const guestCtx = makeCtx({ token: '', allowGuest: true });
  const gm = await getQuotaTool.handler({ capability: 'img' }, guestCtx);
  check('显式允许游客模式可查游客额度', gm.identity === 'ip' && gm.tier === 'guest');
  const gp = await processImageTool.handler({ file: { base64: b64 } }, makeCtx({ token: '', allowGuest: true }));
  const guestReq = mock.state.requests.filter((r) => r.path === '/img/v1/process').pop();
  check('显式允许游客模式可调用', !guestReq.headers.authorization && gp.output.bytes > 0);

  // 5) 额度与错误映射
  const q = await getQuotaTool.handler({ capability: 'rembg' }, makeCtx());
  check('get_quota 返回身份/额度/共享额度包', q.capability === 'rembg' && q.identity === 'u' && q.limit === 30 && q.remaining === 27 && q.quotaPack?.remaining === 5);
  mock.state.imgStatus = 429;
  mock.state.imgErrorBody = { error: '今日免费额度已用完', capability: 'img', used: 50, limit: 50, action: 'recharge', resetAt: '2026-12-24T00:00:00.000Z' };
  const r429 = await expectCode(() => processImageTool.handler({ file: { base64: b64 } }, makeCtx()), 'QUOTA_EXCEEDED');
  check('上游 429 映射 QUOTA_EXCEEDED', r429.ok && r429.detail.includes('今日免费额度已用完'), r429.detail);
  mock.state.imgStatus = 413; mock.state.imgErrorBody = { error: 'too large' };
  check('上游 413 映射 PAYLOAD_TOO_LARGE', (await expectCode(() => processImageTool.handler({ file: { base64: b64 } }, makeCtx()), 'PAYLOAD_TOO_LARGE')).ok);
  mock.state.imgStatus = 503; mock.state.imgErrorBody = { error: '停用' };
  check('上游 503 映射 SERVICE_UNAVAILABLE', (await expectCode(() => processImageTool.handler({ file: { base64: b64 } }, makeCtx()), 'SERVICE_UNAVAILABLE')).ok);
  mock.state.imgStatus = 400; mock.state.imgErrorBody = { error: '参数不对' };
  check('上游 400 映射 INVALID_PARAM', (await expectCode(() => processImageTool.handler({ file: { base64: b64 } }, makeCtx()), 'INVALID_PARAM')).ok);
  mock.state.imgStatus = 200; mock.state.imgErrorBody = null;

  // 6) 工具清单
  check('注册 4 个工具且名称唯一（含 make_id_photo）', TOOLS.length === 4
    && new Set(TOOLS.map((t) => t.name)).size === 4 && TOOLS.some((t) => t.name === 'make_id_photo')
    && TOOLS.every((t) => t.inputSchema?.type === 'object' && t.outputSchema && t.annotations));

  // 7) 产物 TTL / 签名下载
  const store = createArtifactStore({ namespace: 'ttl-test', ttlMs: 1000, inlineMaxBytes: 0, exposeFilePath: false, secret: 'test-secret' });
  const a = store.put(Buffer.from('hello'), { mime: 'text/plain', filename: 'a.txt' }, { baseUrl: 'https://m.example' });
  const u = new URL(a.download_url);
  const exp = u.searchParams.get('exp');
  const sig = u.searchParams.get('sig');
  const rec = store.download(a.artifact_id, exp, sig);
  check('产物签名下载可用且 TTL 字段存在', rec.bytes === 5 && a.ttl_seconds >= 1 && a.expires_at);
  const badSig = await expectCode(() => Promise.resolve().then(() => store.download(a.artifact_id, exp, '0'.repeat(64))), 'AUTH_INVALID');
  check('产物下载篡改签名被拒', badSig.ok, badSig.detail);
  await new Promise((r) => setTimeout(r, 1100));
  const expired = await expectCode(() => Promise.resolve().then(() => store.download(a.artifact_id, exp, sig)), 'INVALID_PARAM');
  check('产物过期后不可下载', expired.ok, expired.detail);
  store.close();
} catch (e) {
  check('单测未捕获异常', false, e?.stack || String(e));
} finally {
  await mock.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
