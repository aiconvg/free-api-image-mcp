# free-api-image-mcp

把 [free-api.aiconvg.xin](https://www.free-api.aiconvg.xin) 工具广场里的图片能力封装为独立 MCP 服务：**图片转换/压缩/缩放/加水印、去背景、证件照制作**，并附带只读额度查询。

- **独立包**：不修改 02 网站、现有 `mcp_server/`（13 个 TTS/ASR/OCR 工具）或计费/门卫链路；已发布 npm 包 `free-api-image-mcp`，同时提供托管 Streamable HTTP 端点 `https://www.free-api.aiconvg.xin/mcp/image`。
- **两种传输**：`stdio`（默认）与 Streamable HTTP（`POST /mcp`，默认仅回环 `127.0.0.1:8422`）。
- **复用账号额度**：使用 02 网站登录 Bearer JWT 识别用户，共享网页日额度与共享额度包；**默认不降级为游客**。
- **统一文件输入**：公网/OSS 签名 URL 或 Base64/Data URL；URL 拉取内置 SSRF 防护。
- **统一产物**：HTTP 返回带 TTL 的 HMAC 签名下载链接；stdio 返回本地 `file_path`（小文件同时内联 Base64）。
- **一次调用一个 JSON**：`content[0].text` 为纯 JSON，同时返回匹配的 `structuredContent`；失败返回 `isError: true` 与 `[错误码] 消息`。

## 工具（4 个）

| 工具 | 作用 | 上游端点 | 计费能力 |
|---|---|---|---|
| `process_image` | 图片转 JPG/PNG/WebP/AVIF，压缩质量、限制最大宽高、叠加文字水印 | `POST /img/v1/process` | `img` |
| `remove_background` | 自动去背景，输出透明底 PNG | `POST /rembg/api/remove` | `rembg` |
| `make_id_photo` | 上传正面人像，生成透明底标准证件照，可选高清版 | `POST /idphoto/idphoto` | `idphoto` |
| `get_quota` | 只读查询当前身份当日已用/剩余额度、共享额度包余额 | `GET /api/{cap}-gate/quota` | 不计次 |

### `process_image` 参数

| 参数 | 说明 |
|---|---|
| `file` | **必填**。`{ url?, base64?, filename? }`，`url` 与 `base64` 二选一，单文件 ≤20MB |
| `format` | `jpg`/`jpeg`/`png`/`webp`/`avif`，默认 `webp` |
| `quality` | 1–100，默认 80（JPG/WebP/AVIF 有效） |
| `max_width` / `max_height` | 0–8192，默认 0（不限制） |
| `watermark` | 可选文字水印，≤80 字符 |
| `position` | `bottom-right`/`bottom-left`/`top-right`/`top-left`/`center`，默认 `bottom-right` |
| `opacity` | 0.1–1，默认 0.55 |
| `font_size` | 0–160，默认 0（自动） |

返回 `input`、`image`（输出格式/宽高/原始宽高/字节数/是否加水印/耗时等，取自上游 `X-Img-*` 响应头）与 `output`（产物元数据）。

### `remove_background`

- `remove_background`：`file`；输出透明底 PNG。

### `make_id_photo`

- `file` 必填；`width`（默认 295）、`height`（默认 413）、`hd`（默认 true）、`dpi`（默认 300）。
- 返回 `standard` 标准照产物与可选 `hd` 高清照产物；无人脸/多张人脸返回 `NO_FACE_DETECTED`，上游失败由门卫自动返还本次额度。

### `get_quota`

`capability`：`img` | `rembg` | `idphoto`（默认 `img`）。返回 `identity`、`tier`、`used`、`limit`、`remaining`、`quotaPack`、`packConfig`、`resetAt`。

## 鉴权与额度

1. 令牌是 **02 网站登录后的 Bearer JWT**（浏览器登录 `https://www.free-api.aiconvg.xin` 后的登录令牌），不是单独的 API Key，也不是页面 Cookie。
2. 传递方式：
   - stdio：环境变量 `FREE_API_TOKEN`。
   - HTTP：请求头 `Authorization: Bearer <jwt>` 或 `X-Free-Api-Token: <jwt>`。
3. 每次工具调用前先只读请求 `GET /api/{cap}-gate/quota`，只有返回 `identity === "u"` 才继续；没有令牌返回 `AUTH_REQUIRED`，令牌无效/过期返回 `AUTH_INVALID`，**不会静默降级成游客**把调用记到 MCP 服务器出口 IP 上。
4. 仅本机自用且明确接受“所有调用共用出口 IP 游客额度”时，才可设置 `MCP_ALLOW_GUEST=1` 开启显式游客模式。
5. 与网页共享同一份日额度与共享额度包；额度口径以 02 门卫实际配置为准（当前参考：img 游客 10/登录 50/付费 200，rembg 与 idphoto 游客 5/免费 30/付费 100）。参数错误、SSRF 拦截等本地前置校验不会请求上游，不消耗额度；证件照处理上游返回非 2xx（如无脸 `NO_FACE_DETECTED` 或服务异常）时门卫自动返还本次额度。
6. 令牌只存在当前请求/进程内存，不写日志、不落盘、不出现在工具返回值中；不要在仓库、聊天记录或日志里暴露令牌。

## 文件输入与安全边界

- `file.url`：仅 `http`/`https`，禁止内嵌账号密码；拒绝 `localhost`、`.local`、`.internal` 等主机名；DNS 解析全部地址并拒绝私网/回环/链路本地/保留/组播/云元数据地址；连接固定到已校验 IP 防 DNS rebinding；重定向逐跳复验，最多 3 跳；拉取超时 30 秒、单文件 ≤20MB。公网 URL 与带签名的 OSS URL 均可使用。
- `file.base64`：标准 Base64 或 `data:<mime>;base64,...`；同样受 20MB 解码后上限约束。
- 上传前用文件魔数识别图片类型（PNG/JPG/WebP/GIF/TIFF/AVIF/HEIC/BMP），非图片返回 `INVALID_PARAM`，不请求上游、不扣额度。
- 文件名会清洗路径分隔符、控制字符和非法字符，限制长度。
- HTTP 服务默认只绑定 `127.0.0.1`；可选 `MCP_ALLOWED_ORIGINS` 做 Origin 白名单。令牌不写 access log。

## 产物与 TTL

- 默认产物 TTL `3600` 秒，可用 `MCP_ARTIFACT_TTL_SEC` 调整；过期后访问即拒绝并由定时器兜底删除文件。
- HTTP 模式：返回 `artifact_id`、`filename`、`mime`、`bytes`、`sha256`、`created_at`、`expires_at`、`download_url`（`GET /artifacts/:id/:filename?exp=<ms>&sig=<hmac>`，篡改签名返回 403，过期/不存在返回 404）。
- stdio 模式：返回 `file_path`；产物 ≤`MCP_INLINE_MAX_BYTES`（默认 262144 字节）时同时返回 `base64`。
- 产物目录：`MCP_ARTIFACT_DIR`，默认系统临时目录下 `free-api-mcp-artifacts/image`，目录权限 0700、文件权限 0600。产物是临时文件，不承诺长期保存。

## 快速开始

### 方式 A：stdio（推荐）

```bash
cd image_mcp
npm install
npm run verify

FREE_API_TOKEN='<02 网站登录 Bearer JWT>' node src/index.js
```

MCP 客户端配置示例：

```json
{
  "mcpServers": {
    "free-api-image": {
      "command": "npx",
      "args": ["-y", "free-api-image-mcp"],
      "env": {
        "MCP_TRANSPORT": "stdio",
        "FREE_API_TOKEN": "<02 网站登录 Bearer JWT>",
        "LOG_LEVEL": "error"
      }
    }
  }
}
```

> 已在 npm 发布为 `free-api-image-mcp@0.1.0`，可直接用 `npx -y free-api-image-mcp@0.1.0` 启动；本地开发也可用 `node src/index.js`。

### 方式 B：Streamable HTTP

```bash
cd image_mcp
MCP_TRANSPORT=http MCP_HTTP_HOST=127.0.0.1 MCP_HTTP_PORT=8422 \
  FREE_API_BASE_URL=https://www.free-api.aiconvg.xin node src/index.js

curl -s http://127.0.0.1:8422/healthz
```

HTTP 端点：托管地址 `https://www.free-api.aiconvg.xin/mcp/image`；本地为 `POST /mcp`（Streamable HTTP，JSON 响应）、`GET /healthz`、`GET /version`、`GET /artifacts/:id/:filename`。`GET /mcp` 返回 405 + `Allow: POST`；`/sse` 返回 404。自托管对外暴露必须放在 HTTPS 反向代理后；本包源码不改生产 nginx。

客户端请求头示例：`Authorization: Bearer <jwt>` 或 `X-Free-Api-Token: <jwt>`。

## 环境变量

见 `.env.example`。关键项：

| 变量 | 默认 | 说明 |
|---|---|---|
| `MCP_TRANSPORT` | `stdio` | `stdio` 或 `http` |
| `FREE_API_TOKEN` | 空 | stdio 模式令牌；空则默认拒绝 |
| `FREE_API_BASE_URL` | `https://www.free-api.aiconvg.xin` | 上游基地址（本地调试可指向 mock） |
| `MCP_ALLOW_GUEST` | 关闭 | 设为 `1` 显式允许本机游客模式 |
| `MCP_HTTP_HOST` / `MCP_HTTP_PORT` | `127.0.0.1` / `8422` | HTTP 监听地址与端口 |
| `MCP_PUBLIC_BASE_URL` | 自动取请求 Host | 反代下应设为外部可达根地址，供产物下载链接拼接 |
| `MCP_ARTIFACT_TTL_SEC` | `3600` | 产物有效期（秒） |
| `MCP_ARTIFACT_DIR` | 系统临时目录 | 产物落盘目录 |
| `MCP_INLINE_MAX_BYTES` | stdio `262144` / http `0` | stdio 内联 Base64 上限 |
| `MCP_JSON_LIMIT` | `32mb` | HTTP JSON 请求体上限（Base64 输入用） |
| `MCP_ALLOWED_ORIGINS` | 空（不校验） | 可选 Origin 白名单，支持 `https://*.example.com` |
| `LOG_LEVEL` | `info` | `debug`/`info`/`warn`/`error`/`silent`；日志只走 stderr |

## 错误码

| 错误码 | 含义 |
|---|---|
| `AUTH_REQUIRED` | 未提供令牌且未显式开启游客模式 |
| `AUTH_INVALID` | 令牌无效/过期，或产物下载签名无效 |
| `QUOTA_EXCEEDED` | 上游 429：日额度与共享额度包已用尽 |
| `PAYLOAD_TOO_LARGE` | 输入文件/请求体超过上限或上游 413 |
| `INVALID_PARAM` | 入参校验失败、文件类型不符、产物不存在或已过期 |
| `URL_NOT_ALLOWED` | URL 协议/主机名/解析地址被 SSRF 策略拒绝 |
| `FILE_FETCH_FAILED` | 公网文件下载失败、重定向过多或 DNS 解析失败 |
| `NO_FACE_DETECTED` | 证件照未检测到可用人脸（或检测到多张人脸） |
| `SERVICE_UNAVAILABLE` | 上游超时/网络不可达/503 |
| `UPSTREAM_ERROR` | 上游 5xx 或响应格式异常 |
| `CONFIG_ERROR` | `FREE_API_BASE_URL` 配置不合法 |

## 边界与未包含能力

- **不做图片 OCR**：图片文字识别继续走现有 `free-api-mcp`（13 工具）里的 OCR 能力，不在本包重复实现。
- **不代持页面 Cookie**：只接受登录 Bearer JWT；不读取、不转发浏览器 Cookie。
- **不改生产**：源码不修改 02 门卫/nginx/计费、不修改现有 `mcp_server/`；托管实例由项目方维护。
- 大图/批量任务受同步 HTTP 超时与内存限制（上游调用超时：`process_image` 120s、`remove_background`/`make_id_photo` 150s）。

## 配套 Skill

`skill/free-api-image/SKILL.md`：面向 Agent 的工具选择、鉴权前提与调用示例。

## 验证

```bash
npm run verify
```

离线执行 4 步：语法检查 → 图片单测（39 项，mock 上游：正常调用、SSRF 含 IPv4-mapped/NAT64/6to4/Teredo、Base64、大小上限、鉴权、额度/错误映射含无脸 422 与 500 区分、TTL 签名下载）→ stdio MCP 冒烟 → Streamable HTTP 冒烟。结果写入 `verify-results/latest.json`（已 gitignore）。

## License

MIT
