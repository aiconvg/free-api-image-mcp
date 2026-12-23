// 图片 MCP 工具：process_image / remove_background / make_id_photo / get_quota
// 调用 02 现有公开端点：/img/v1/process、/rembg/api/remove、/idphoto/idphoto、/api/*-gate/quota
import { z } from 'zod';
import { ToolError } from '../lib/errors.js';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_EXTS = new Set(['png', 'jpg', 'webp', 'gif', 'tiff', 'avif', 'heic', 'bmp']);

function ensureImage(input) {
  if (!IMAGE_EXTS.has(input.detected?.ext)) {
    throw new ToolError('INVALID_PARAM', '输入文件不是支持的图片（支持 PNG/JPG/WebP/GIF/TIFF/AVIF/HEIC/BMP）');
  }
  return input;
}

const fileJson = {
  type: 'object',
  description: '输入文件：公网 URL / 带签名的 OSS URL（url），或 Base64 / Data URL（base64）；二选一，单文件 ≤20MB',
  properties: {
    url: { type: 'string', format: 'uri', description: '公网 http(s) URL 或 OSS 签名 URL（服务端拉取，已做 SSRF 防护）' },
    base64: { type: 'string', description: 'Base64 或 data:<mime>;base64,...（小文件直接传）' },
    filename: { type: 'string', maxLength: 120, description: '可选文件名（含扩展名，用于上游格式判断与产物名）' },
  },
  additionalProperties: false,
};

const fileZod = z.object({
  url: z.string().url().optional(),
  base64: z.string().min(1).optional(),
  filename: z.string().max(120).optional(),
}).strict().refine((v) => !!v.url !== !!v.base64, {
  message: 'file.url 与 file.base64 必须且只能提供一个',
});

const fileOutput = {
  type: 'object',
  additionalProperties: true,
  properties: {
    artifact_id: { type: 'string' },
    filename: { type: 'string' },
    mime: { type: 'string' },
    bytes: { type: 'number' },
    sha256: { type: 'string' },
    expires_at: { type: 'string' },
    download_url: { type: 'string' },
    file_path: { type: 'string' },
    base64: { type: 'string' },
  },
};

function baseName(name) {
  const n = String(name || 'image');
  const i = n.lastIndexOf('.');
  return i > 0 ? n.slice(0, i) : n;
}

function decodeBase64Image(raw) {
  const s = String(raw || '').replace(/^data:[^;,]+(?:;[^,]*)?;base64,/i, '').replace(/\s+/g, '');
  if (!s || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) throw new ToolError('UPSTREAM_ERROR', '上游返回的图片 Base64 格式异常');
  const buf = Buffer.from(s, 'base64');
  if (!buf.length) throw new ToolError('UPSTREAM_ERROR', '上游返回空图片');
  return buf;
}

export const processImageTool = {
  name: 'process_image',
  title: '图片转换/压缩/缩放/加水印',
  description: '把一张图片转换为 JPG/PNG/WebP/AVIF，可同时压缩质量、限制最大宽高、叠加文字水印。输入支持公网/OSS URL 或 Base64；输出为带 TTL 的产物（HTTP 返回签名下载 URL，stdio 返回本地路径/小文件 Base64）。消耗免费 API 图片转换日额度（与网页共享，登录用户额度用尽时自动扣共享额度包）。',
  inputSchema: {
    type: 'object',
    properties: {
      file: fileJson,
      format: { type: 'string', enum: ['jpg', 'jpeg', 'png', 'webp', 'avif'], default: 'webp', description: '输出格式，默认 webp' },
      quality: { type: 'integer', minimum: 1, maximum: 100, default: 80, description: '输出质量 1-100（JPG/WebP/AVIF 有效）' },
      max_width: { type: 'integer', minimum: 0, maximum: 8192, default: 0, description: '最大宽度（像素），0 表示不限制' },
      max_height: { type: 'integer', minimum: 0, maximum: 8192, default: 0, description: '最大高度（像素），0 表示不限制' },
      watermark: { type: 'string', maxLength: 80, description: '可选文字水印（≤80 字符）' },
      position: { type: 'string', enum: ['bottom-right', 'bottom-left', 'top-right', 'top-left', 'center'], default: 'bottom-right', description: '水印位置' },
      opacity: { type: 'number', minimum: 0.1, maximum: 1, default: 0.55, description: '水印不透明度 0.1-1' },
      font_size: { type: 'integer', minimum: 0, maximum: 160, default: 0, description: '水印字号，0 表示自动' },
    },
    required: ['file'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      input: { type: 'object', additionalProperties: true },
      image: { type: 'object', additionalProperties: true },
      output: fileOutput,
    },
  },
  zodSchema: z.object({
    file: fileZod,
    format: z.enum(['jpg', 'jpeg', 'png', 'webp', 'avif']).optional(),
    quality: z.number().int().min(1).max(100).optional(),
    max_width: z.number().int().min(0).max(8192).optional(),
    max_height: z.number().int().min(0).max(8192).optional(),
    watermark: z.string().max(80).optional(),
    position: z.enum(['bottom-right', 'bottom-left', 'top-right', 'top-left', 'center']).optional(),
    opacity: z.number().min(0.1).max(1).optional(),
    font_size: z.number().int().min(0).max(160).optional(),
  }).strict(),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(args, ctx) {
    const input = ensureImage(await ctx.resolveFile(args.file, MAX_IMAGE_BYTES));
    const format = args.format || 'webp';
    const quality = args.quality ?? 80;
    const maxWidth = args.max_width ?? 0;
    const maxHeight = args.max_height ?? 0;
    const watermark = String(args.watermark || '').slice(0, 80);
    const position = args.position || 'bottom-right';
    const opacity = args.opacity ?? 0.55;
    const fontSize = args.font_size ?? 0;
    const qs = new URLSearchParams({
      filename: input.filename,
      format,
      quality: String(quality),
      maxWidth: String(maxWidth),
      maxHeight: String(maxHeight),
      watermark,
      position,
      opacity: String(opacity),
      fontSize: String(fontSize),
    });
    const res = await ctx.api.request('img', `/img/v1/process?${qs.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: input.buffer,
      timeoutMs: 120_000,
    });
    const h = res.headers;
    const outFmt = h['x-img-format'] || format;
    const outExt = outFmt === 'jpeg' ? 'jpg' : outFmt;
    const mime = res.contentType?.split(';')[0].trim() || `image/${outFmt === 'jpg' ? 'jpeg' : outFmt}`;
    const artifact = ctx.deliver(res.buffer, {
      mime,
      filename: `${baseName(input.filename)}.${outExt}`,
    });
    const num = (v, def = null) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? def : Number(v));
    return {
      tool: 'process_image',
      input: {
        filename: input.filename,
        bytes: input.bytes,
        source: input.source,
        ...(input.finalUrl ? { url: input.finalUrl } : {}),
      },
      image: {
        format: outFmt,
        width: num(h['x-img-width']),
        height: num(h['x-img-height']),
        original_width: num(h['x-img-original-width']),
        original_height: num(h['x-img-original-height']),
        original_format: h['x-img-original-format'] || null,
        input_bytes: num(h['x-img-input-bytes'], input.bytes),
        output_bytes: num(h['x-img-output-bytes'], res.buffer.length),
        watermark: h['x-img-watermark'] === '1',
        quality: num(h['x-img-quality'], quality),
        duration_ms: num(h['x-img-duration-ms']),
      },
      output: artifact,
    };
  },
};

export const removeBackgroundTool = {
  name: 'remove_background',
  title: '图片去背景（透明底 PNG）',
  description: '上传一张图片（JPG/PNG/WebP/BMP 等 ≤20MB）自动抠出主体、去除背景，输出透明底 PNG。输入支持公网/OSS URL 或 Base64；输出为带 TTL 的产物。消耗图片去背景日额度（与网页共享，登录用户额度用尽时自动扣共享额度包）。',
  inputSchema: {
    type: 'object',
    properties: { file: fileJson },
    required: ['file'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      input: { type: 'object', additionalProperties: true },
      output: fileOutput,
    },
  },
  zodSchema: z.object({ file: fileZod }).strict(),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(args, ctx) {
    const input = ensureImage(await ctx.resolveFile(args.file, MAX_IMAGE_BYTES));
    const form = new FormData();
    form.append('file', new Blob([input.buffer], { type: input.mime }), input.filename);
    const res = await ctx.api.request('rembg', '/rembg/api/remove', {
      method: 'POST',
      body: form,
      timeoutMs: 150_000,
    });
    const mime = res.contentType?.split(';')[0].trim() || 'image/png';
    const ext = mime.includes('png') ? 'png' : 'bin';
    const artifact = ctx.deliver(res.buffer, {
      mime,
      filename: `${baseName(input.filename)}-nobg.${ext}`,
    });
    return {
      tool: 'remove_background',
      input: {
        filename: input.filename,
        bytes: input.bytes,
        source: input.source,
        ...(input.finalUrl ? { url: input.finalUrl } : {}),
      },
      output: artifact,
    };
  },
};

export const makeIdPhotoTool = {
  name: 'make_id_photo',
  title: '证件照制作（透明底标准照/高清照）',
  description: '上传正面人像照片（≤20MB），按指定像素尺寸生成透明底标准证件照，可选输出高清版。常用尺寸：一寸 295×413、小一寸 260×378、大一寸 390×567、二寸 413×579、小二寸 413×531、护照/签证 354×472。输入支持公网/OSS URL 或 Base64；输出两张带 TTL 的产物。消耗证件照日额度（与网页共享）。',
  inputSchema: {
    type: 'object',
    properties: {
      file: fileJson,
      width: { type: 'integer', minimum: 100, maximum: 3000, default: 295, description: '输出宽度（像素）' },
      height: { type: 'integer', minimum: 100, maximum: 3000, default: 413, description: '输出高度（像素）' },
      hd: { type: 'boolean', default: true, description: '是否同时生成高清版' },
      dpi: { type: 'integer', minimum: 72, maximum: 1200, default: 300, description: 'DPI（默认 300）' },
    },
    required: ['file'],
  },
  outputSchema: {
    type: 'object',
    additionalProperties: true,
    properties: {
      input: { type: 'object', additionalProperties: true },
      standard: fileOutput,
      hd: fileOutput,
    },
  },
  zodSchema: z.object({
    file: fileZod,
    width: z.number().int().min(100).max(3000).optional(),
    height: z.number().int().min(100).max(3000).optional(),
    hd: z.boolean().optional(),
    dpi: z.number().int().min(72).max(1200).optional(),
  }).strict(),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  async handler(args, ctx) {
    const input = ensureImage(await ctx.resolveFile(args.file, MAX_IMAGE_BYTES));
    const width = args.width ?? 295;
    const height = args.height ?? 413;
    const wantHd = args.hd ?? true;
    const dpi = args.dpi ?? 300;
    const form = new FormData();
    form.append('input_image', new Blob([input.buffer], { type: input.mime }), input.filename);
    form.append('width', String(width));
    form.append('height', String(height));
    form.append('hd', wantHd ? 'true' : 'false');
    form.append('dpi', String(dpi));
    const res = await ctx.api.request('idphoto', '/idphoto/idphoto', {
      method: 'POST',
      body: form,
      timeoutMs: 150_000,
    });
    const data = res.json;
    if (!data || typeof data !== 'object') throw new ToolError('UPSTREAM_ERROR', '证件照上游返回格式异常');
    if (!data.status || !data.image_base64_standard) {
      throw new ToolError('NO_FACE_DETECTED', '未检测到清晰人脸（或检测到多张人脸），请换一张正面、无遮挡的照片');
    }
    const standardBuf = decodeBase64Image(data.image_base64_standard);
    const standard = ctx.deliver(standardBuf, {
      mime: 'image/png',
      filename: `${baseName(input.filename)}-${width}x${height}-standard.png`,
    });
    let hd = null;
    if (wantHd && data.image_base64_hd) {
      const hdBuf = decodeBase64Image(data.image_base64_hd);
      hd = ctx.deliver(hdBuf, {
        mime: 'image/png',
        filename: `${baseName(input.filename)}-${width}x${height}-hd.png`,
      });
    }
    return {
      tool: 'make_id_photo',
      input: {
        filename: input.filename,
        bytes: input.bytes,
        source: input.source,
        ...(input.finalUrl ? { url: input.finalUrl } : {}),
      },
      size: { width, height, dpi },
      standard,
      ...(hd ? { hd } : {}),
    };
  },
};

export const getQuotaTool = {
  name: 'get_quota',
  title: '查询图片额度与共享额度包',
  description: '只读查询当前令牌身份在图片转换（img）/去背景（rembg）/证件照（idphoto）能力上的当日已用、剩余额度、账号档位与共享额度包余额。不消耗额度。',
  inputSchema: {
    type: 'object',
    properties: {
      capability: { type: 'string', enum: ['img', 'rembg', 'idphoto'], default: 'img', description: '能力：img 图片转换/rembg 去背景/idphoto 证件照' },
    },
  },
  outputSchema: { type: 'object', additionalProperties: true },
  zodSchema: z.object({ capability: z.enum(['img', 'rembg', 'idphoto']).optional() }).strict(),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  async handler(args, ctx) {
    const capability = args.capability || 'img';
    const q = await ctx.api.quota(capability);
    return {
      capability,
      identity: q.identity,
      tier: q.tier,
      used: q.used,
      limit: q.limit,
      remaining: q.remaining,
      quotaPack: q.quotaPack || null,
      packConfig: q.packConfig || null,
      resetAt: q.resetAt || null,
    };
  },
};

export const TOOLS = [processImageTool, removeBackgroundTool, makeIdPhotoTool, getQuotaTool];
export const TOOL_COUNT = TOOLS.length;
