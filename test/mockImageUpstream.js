// 测试用 mock 02 上游：只实现本包需要的端点，不发真实请求。
import http from 'node:http';

export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

export async function startMockImageUpstream(opts = {}) {
  const state = {
    requests: [],
    quotaCalls: 0,
    imgStatus: 200,
    imgErrorBody: null,
    rembgStatus: 200,
    idphotoNoFace: false,
    idphotoStatus: 200,
    idphotoErrorBody: null,
    validTokens: opts.validTokens || ['good-token'],
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://127.0.0.1');
      const auth = String(req.headers.authorization || '');
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      const valid = state.validTokens.includes(token);
      state.requests.push({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams.entries()),
        headers: { ...req.headers },
        body,
        tokenValid: valid,
      });
      const json = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(obj));
      };
      const quotaMatch = /^\/api\/(img|rembg|idphoto)-gate\/quota$/.exec(url.pathname);
      if (req.method === 'GET' && quotaMatch) {
        state.quotaCalls += 1;
        const caps = { img: 50, rembg: 30, idphoto: 30 };
        if (valid) {
          return json(200, {
            success: true,
            identity: 'u',
            tier: 'free',
            used: 3,
            limit: caps[quotaMatch[1]],
            remaining: caps[quotaMatch[1]] - 3,
            quotaPack: { remaining: 5 },
            packConfig: { credits: 20, calls: 10, maxPacks: 100 },
            resetAt: '2026-12-24T00:00:00.000Z',
          });
        }
        return json(200, { success: true, identity: 'ip', tier: 'guest', used: 1, limit: 10, remaining: 9 });
      }
      if (url.pathname === '/img/v1/process' && req.method === 'POST') {
        if (state.imgStatus !== 200) return json(state.imgStatus, state.imgErrorBody || { error: 'mock failure' });
        const q = url.searchParams;
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': String(TINY_PNG.length),
          'X-Img-Format': q.get('format') === 'jpg' ? 'jpeg' : (q.get('format') || 'webp'),
          'X-Img-Width': q.get('maxWidth') || '1',
          'X-Img-Height': q.get('maxHeight') || '1',
          'X-Img-Original-Width': '1',
          'X-Img-Original-Height': '1',
          'X-Img-Original-Format': 'png',
          'X-Img-Input-Bytes': String(body.length),
          'X-Img-Output-Bytes': String(TINY_PNG.length),
          'X-Img-Watermark': q.get('watermark') ? '1' : '0',
          'X-Img-Quality': q.get('quality') || '80',
          'X-Img-Duration-Ms': '12',
        });
        return res.end(TINY_PNG);
      }
      if (url.pathname === '/rembg/api/remove' && req.method === 'POST') {
        if (state.rembgStatus !== 200) return json(state.rembgStatus, { error: 'rembg mock failure' });
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(TINY_PNG.length) });
        return res.end(TINY_PNG);
      }
      if (url.pathname === '/idphoto/idphoto' && req.method === 'POST') {
        if (state.idphotoStatus !== 200) return json(state.idphotoStatus, state.idphotoErrorBody || { error: 'idphoto mock failure' });
        if (state.idphotoNoFace) return json(422, {
          status: false,
          code: 'NO_FACE_DETECTED',
          error: 'NO_FACE_DETECTED',
          message: '未检测到清晰人脸（或检测到多张人脸），请换一张正面、无遮挡的照片',
        });
        return json(200, {
          status: true,
          image_base64_standard: TINY_PNG.toString('base64'),
          image_base64_hd: TINY_PNG.toString('base64'),
        });
      }
      return json(404, { error: 'not found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
