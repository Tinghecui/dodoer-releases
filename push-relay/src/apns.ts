// 连 Apple 推送服务（APNs）。对外只是一个 ApnsClient 接口，测试里换成假的。
// 真的实现：HTTP/2 POST /3/device/<推送编号>，按 env 选正式或沙盒的主机；
// 认证用 ES256 签的 JWT（头 alg、kid，载荷 iss、iat），同一个最多用 50 分钟。
// 推送编号只出现在请求路径里，这里不写日志
import { sign, type KeyObject } from "node:crypto";
import { connect, constants, type ClientHttp2Session } from "node:http2";
import type { ApnsEnv } from "./db.ts";

export type ApnsMessage = { token: string; env: ApnsEnv; payload: unknown };
// status 是 Apple 回的 HTTP 状态码，reason 是 Apple 回的原因（出错时才有）
export type ApnsResult = { status: number; reason?: string };

export interface ApnsClient {
  // 发一条。Apple 回了什么都 resolve；连不上、超时才 reject。不重试
  send(msg: ApnsMessage): Promise<ApnsResult>;
  close(): void;
}

export const APNS_ORIGINS: Record<ApnsEnv, string> = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};

// Apple 要求 JWT 20 分钟到 60 分钟之间换一次
export const JWT_TTL_MS = 50 * 60_000;
export const SEND_TIMEOUT_MS = 10_000;
// 发不到时 Apple 最多替我们存一小时
const EXPIRATION_S = 3600;

export class JwtSigner {
  private readonly key: KeyObject;
  private readonly keyId: string;
  private readonly teamId: string;
  private readonly now: () => number;
  private cached: { jwt: string; at: number } | null = null;

  constructor(opts: { key: KeyObject; keyId: string; teamId: string; now?: () => number }) {
    this.key = opts.key;
    this.keyId = opts.keyId;
    this.teamId = opts.teamId;
    this.now = opts.now ?? Date.now;
  }

  token(): string {
    const now = this.now();
    if (this.cached && now - this.cached.at < JWT_TTL_MS) return this.cached.jwt;
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const input = `${enc({ alg: "ES256", kid: this.keyId })}.${enc({ iss: this.teamId, iat: Math.floor(now / 1000) })}`;
    // Apple 要的是 64 字节的原始签名（r‖s），Node 默认给 DER
    const sig = sign("sha256", Buffer.from(input), { key: this.key, dsaEncoding: "ieee-p1363" });
    const jwt = `${input}.${sig.toString("base64url")}`;
    this.cached = { jwt, at: now };
    return jwt;
  }

  // Apple 说 JWT 过期或不认时丢掉，下一次重新签
  reset(): void {
    this.cached = null;
  }
}

export type ApnsClientOptions = {
  signer: JwtSigner;
  // apns-topic，就是 APNS_BUNDLE
  topic: string;
  now?: () => number;
  // 测试里换成本机的假服务
  origins?: Record<ApnsEnv, string>;
  timeoutMs?: number;
};

export function createApnsClient(opts: ApnsClientOptions): ApnsClient {
  const now = opts.now ?? Date.now;
  const origins = opts.origins ?? APNS_ORIGINS;
  const timeoutMs = opts.timeoutMs ?? SEND_TIMEOUT_MS;
  // 一个主机一条连接，复用；Apple 断开（GOAWAY、出错、关闭）后丢掉，下次发送时重连
  const sessions = new Map<string, ClientHttp2Session>();

  function session(origin: string): ClientHttp2Session {
    const existing = sessions.get(origin);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const s = connect(origin);
    const drop = () => {
      if (sessions.get(origin) === s) sessions.delete(origin);
    };
    s.on("goaway", drop);
    s.on("close", drop);
    s.on("error", drop);
    // 空闲时不占着进程，停机不用等它
    s.unref();
    sessions.set(origin, s);
    return s;
  }

  return {
    send(msg) {
      return new Promise<ApnsResult>((resolve, reject) => {
        let s: ClientHttp2Session;
        try {
          s = session(origins[msg.env]);
        } catch (err) {
          reject(err);
          return;
        }
        const body = Buffer.from(JSON.stringify(msg.payload));
        const req = s.request({
          ":method": "POST",
          ":path": `/3/device/${msg.token}`,
          "apns-topic": opts.topic,
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-expiration": String(Math.floor(now() / 1000) + EXPIRATION_S),
          authorization: `bearer ${opts.signer.token()}`,
          "content-type": "application/json",
          "content-length": String(body.length),
        });
        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        req.setTimeout(timeoutMs, () => {
          fail(new Error("Apple 推送服务超时没有回应"));
          req.close(constants.NGHTTP2_CANCEL);
        });
        req.on("error", fail);
        // 流被对方重置、连接断了：没等到 end 就关了
        req.on("close", () => fail(new Error("Apple 推送服务断开了连接")));
        let status = 0;
        req.on("response", (headers) => {
          status = Number(headers[":status"]);
        });
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          if (settled) return;
          if (!status) {
            fail(new Error("Apple 推送服务没有回状态码"));
            return;
          }
          settled = true;
          const result: ApnsResult = { status };
          if (status !== 200) {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { reason?: unknown };
              if (typeof parsed.reason === "string") result.reason = parsed.reason;
            } catch {
              // 没有正文或不是 JSON，就只回状态码
            }
            if (status === 403 && (result.reason === "ExpiredProviderToken" || result.reason === "InvalidProviderToken")) opts.signer.reset();
          }
          resolve(result);
        });
        req.end(body);
      });
    },
    close() {
      for (const s of sessions.values()) s.close();
      sessions.clear();
    },
  };
}
