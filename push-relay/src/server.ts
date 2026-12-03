// 中转站的 HTTP 服务：不用框架，几条固定的路由。
// - 所有响应都是 JSON；出错一律 { error: { code: "<固定英文>", message: "<中文>" } }
// - 凭证放在 Authorization: Bearer <handle>；凭证不存在、和编号对不上、没带，一律 404 not_found（不让人拿来探测编号）
// - 每个请求一行日志：方法、路由模板、状态码、凭证 id（认出来了的话）、来源地址、耗时。
//   不记原始路径、请求体，也就不会出现标题、路径、密文、凭证明文、推送编号
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import type { ApnsClient, ApnsResult } from "./apns.ts";
import { clientIp } from "./client-ip.ts";
import { hashHandle, openStore, type ApnsEnv, type HandleRow, type Store } from "./db.ts";
import { buildPayload, parsePush } from "./payload.ts";
import { SlidingWindow } from "./ratelimit.ts";

export const MAX_BODY = 8 * 1024;
const MIN = 60_000;
export const CLEANUP_INTERVAL_MS = 24 * 3600_000;

export type RelayOptions = {
  dbPath: string;
  // 只收这个应用的登记（APNS_BUNDLE）
  bundle: string;
  trustedProxies: string[];
  // 连 Apple 的客户端；没配 Apple 密钥时是 null，POST /v1/push 回 503 apns_unconfigured
  apns?: ApnsClient | null;
  now?: () => number;
  log?: (line: string) => void;
  // 测试里换掉，好手动触发每天一次的清理
  setInterval?: (fn: () => void, ms: number) => Timer;
};

export type Timer = { unref(): void; stop?(): void };

export type Relay = {
  server: Server;
  store: Store;
  // 清一次 90 天没动过的凭证，回清了几张
  cleanup(): number;
  // 启动时清一次，之后每天一次
  startCleanup(): void;
  close(): Promise<void>;
};

class RelayError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;
  constructor(status: number, code: string, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

const notFound = () => new RelayError(404, "not_found", "找不到这张通知凭证");
const invalid = (message: string) => new RelayError(400, "invalid_request", message);
const rateLimited = (waitMs: number) =>
  new RelayError(429, "rate_limited", "请求太频繁，稍后再试", { "retry-after": String(Math.max(1, Math.ceil(waitMs / 1000))) });

type Ctx = {
  req: IncomingMessage;
  ip: string;
  params: Record<string, string>;
  // 认出了凭证时填上，日志里记
  id?: string;
  // 发过 Apple 时填上 Apple 回的状态码和原因，日志里记（原因是 Apple 的固定英文，不含内容）
  apns?: ApnsResult;
};
type Handler = (ctx: Ctx) => Promise<unknown>;
type Route = { method: string; template: string; pattern: RegExp; handler: Handler };

const APNS_TOKEN = /^[0-9a-fA-F]{64,200}$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseApnsToken(v: unknown): string {
  if (typeof v !== "string" || !APNS_TOKEN.test(v)) throw invalid("apnsToken 要是 64 到 200 位十六进制");
  return v.toLowerCase();
}

function parseEnv(v: unknown): ApnsEnv {
  if (v !== "production" && v !== "sandbox") throw invalid("env 只能是 production 或 sandbox");
  return v;
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const declared = Number(req.headers["content-length"]);
  if (declared > MAX_BODY) return Promise.reject(new RelayError(413, "too_large", "请求体超过 8 KB"));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        done = true;
        reject(new RelayError(413, "too_large", "请求体超过 8 KB"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        reject(invalid("请求体不是合法的 JSON"));
        return;
      }
      if (!isObject(body)) reject(invalid("请求体要是一个 JSON 对象"));
      else resolve(body);
    });
  });
}

function bearer(req: IncomingMessage): string | null {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? "");
  return m ? m[1] : null;
}

export function createRelay(opts: RelayOptions): Relay {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: string) => console.log(line));
  const schedule =
    opts.setInterval ??
    ((fn: () => void, ms: number): Timer => {
      const t = setInterval(fn, ms);
      return { unref: () => t.unref(), stop: () => clearInterval(t) };
    });
  const store = openStore(opts.dbPath);

  // 限速数字是和控制面、手机应用说好的，不要改
  const pushPerHandle = new SlidingWindow(30, 10 * MIN);
  const pushPerIp = new SlidingWindow(600, 10 * MIN);
  const registerPerIp = new SlidingWindow(10, 60 * MIN);

  function limit(window: SlidingWindow, key: string): void {
    const wait = window.hit(key, now());
    if (wait > 0) throw rateLimited(wait);
  }

  // 按凭证找这一张；带了编号的还要编号对得上
  function authenticate(ctx: Ctx, id?: string): HandleRow {
    const handle = bearer(ctx.req);
    const row = handle ? store.findByHash(hashHandle(handle)) : undefined;
    if (!row || (id !== undefined && row.id !== id)) throw notFound();
    ctx.id = row.id;
    return row;
  }

  const routes: Route[] = [];
  function route(method: string, template: string, handler: Handler): void {
    const pattern = new RegExp(`^${template.replace(/\{(\w+)\}/g, "(?<$1>[^/]+)")}$`);
    routes.push({ method, template, pattern, handler });
  }

  route("GET", "/healthz", async () => ({ ok: true }));

  route("POST", "/v1/handles", async (ctx) => {
    limit(registerPerIp, ctx.ip);
    const body = await readBody(ctx.req);
    const apnsToken = parseApnsToken(body.apnsToken);
    const env = parseEnv(body.env);
    if (body.bundle !== opts.bundle) throw invalid("bundle 和中转站配置的应用对不上");
    const { id, handle } = store.create(apnsToken, env, now());
    ctx.id = id;
    return { id, handle };
  });

  route("PUT", "/v1/handles/{id}", async (ctx) => {
    const body = await readBody(ctx.req);
    const row = authenticate(ctx, ctx.params.id);
    const apnsToken = parseApnsToken(body.apnsToken);
    const env = parseEnv(body.env);
    if (!store.update(row.id, row.handle_hash, apnsToken, env, now())) throw notFound();
    return { ok: true };
  });

  route("DELETE", "/v1/handles/{id}", async (ctx) => {
    const row = authenticate(ctx, ctx.params.id);
    if (!store.remove(row.id, row.handle_hash)) throw notFound();
    return { ok: true };
  });

  // 发通知：认凭证、限速、校验，拼好固定的内容发给 Apple，按 Apple 的结果回。不重试，由调用方决定
  route("POST", "/v1/push", async (ctx) => {
    limit(pushPerIp, ctx.ip);
    const body = await readBody(ctx.req);
    const row = authenticate(ctx);
    limit(pushPerHandle, row.id);
    const req = parsePush(body);
    if (typeof req === "string") throw invalid(req);
    if (!opts.apns) throw new RelayError(503, "apns_unconfigured", "中转站还没有配置 Apple 推送密钥");
    let result: ApnsResult;
    try {
      result = await opts.apns.send({ token: row.apns_token, env: row.env, payload: buildPayload(req, row.id) });
    } catch {
      ctx.apns = { status: 0 };
      throw new RelayError(502, "apns_failed", "发给 Apple 推送服务失败");
    }
    ctx.apns = result;
    if (result.status === 200) {
      store.touchPush(row.id, now());
      return { ok: true };
    }
    // 这部手机的推送编号失效了（卸载、换了应用、环境不对）：这张凭证没用了，删掉，让调用方也删掉登记
    if (result.status === 410 || (result.status === 400 && (result.reason === "BadDeviceToken" || result.reason === "DeviceTokenNotForTopic"))) {
      store.remove(row.id, row.handle_hash);
      throw new RelayError(410, "gone", "这张通知凭证对应的手机已经收不到通知了，已作废");
    }
    throw new RelayError(502, "apns_failed", "Apple 推送服务没有收下这条通知");
  });

  function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const data = JSON.stringify(body);
    res.writeHead(status, {
      ...headers,
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(data)),
      "cache-control": "no-store",
    });
    res.end(data);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = performance.now();
    const ctx: Ctx = {
      req,
      ip: clientIp(req.socket.remoteAddress ?? "", req.headers["x-forwarded-for"] as string | undefined, opts.trustedProxies),
      params: {},
    };
    const path = (req.url ?? "/").split("?")[0];
    let template = "-";
    let status = 500;
    try {
      const matched = routes.filter((r) => r.pattern.test(path));
      if (matched.length === 0) throw new RelayError(404, "not_found", "没有这个接口");
      template = matched[0].template;
      const r = matched.find((m) => m.method === req.method);
      if (!r) throw new RelayError(405, "method_not_allowed", "这个接口不支持这个方法", { allow: matched.map((m) => m.method).join(", ") });
      for (const [k, v] of Object.entries(r.pattern.exec(path)?.groups ?? {})) {
        // 坏的百分号编码当成不存在的编号，和其它对不上的情况一样回 404
        try {
          ctx.params[k] = decodeURIComponent(v);
        } catch {
          throw notFound();
        }
      }
      const body = await r.handler(ctx);
      status = 200;
      send(res, status, body);
    } catch (err) {
      if (err instanceof RelayError) {
        status = err.status;
        // 413 时请求体没读完，回完就关掉连接
        send(res, status, { error: { code: err.code, message: err.message } }, status === 413 ? { ...err.headers, connection: "close" } : err.headers);
      } else {
        status = 500;
        log(JSON.stringify({ level: "error", route: template, error: err instanceof Error ? err.message : String(err) }));
        send(res, status, { error: { code: "internal", message: "中转站内部出错" } });
      }
    } finally {
      log(
        JSON.stringify({
          t: new Date(now()).toISOString(),
          method: req.method,
          route: template,
          status,
          id: ctx.id,
          apns: ctx.apns?.status,
          reason: ctx.apns?.reason,
          ip: ctx.ip,
          ms: Math.round((performance.now() - started) * 10) / 10,
        })
      );
    }
  }

  const server = createServer((req, res) => {
    void handle(req, res);
  });

  let timer: Timer | null = null;
  function cleanup(): number {
    const n = store.cleanup(now());
    if (n > 0) log(JSON.stringify({ t: new Date(now()).toISOString(), event: "cleanup", removed: n }));
    return n;
  }

  return {
    server,
    store,
    cleanup,
    startCleanup() {
      if (timer) return;
      cleanup();
      timer = schedule(() => {
        cleanup();
      }, CLEANUP_INTERVAL_MS);
      timer.unref();
    },
    async close() {
      timer?.stop?.();
      timer = null;
      opts.apns?.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      store.close();
    },
  };
}
