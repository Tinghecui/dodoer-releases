// 测试用的小工具：临时目录里的数据库、可拨的时钟、收集日志、起一个监听 127.0.0.1 随机端口的中转站
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRelay, type Relay, type RelayOptions } from "../src/server.ts";

export const BUNDLE = "ai.example.testapp";
export const TOKEN_A = "a".repeat(64);
export const TOKEN_B = "b1".repeat(40);

export type Env = {
  relay: Relay;
  base: string;
  dbPath: string;
  logs: string[];
  clock: { now: number; advance(ms: number): void };
  close(): Promise<void>;
};

export async function start(opts: Partial<RelayOptions> = {}): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), "push-relay-test-"));
  const dbPath = join(dir, "relay.db");
  const logs: string[] = [];
  const clock = {
    now: Date.UTC(2026, 0, 1),
    advance(ms: number) {
      clock.now += ms;
    },
  };
  const relay = createRelay({
    dbPath,
    bundle: BUNDLE,
    trustedProxies: [],
    now: () => clock.now,
    log: (line) => logs.push(line),
    ...opts,
  });
  await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
  const { port } = relay.server.address() as AddressInfo;
  return {
    relay,
    base: `http://127.0.0.1:${port}`,
    dbPath,
    logs,
    clock,
    async close() {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export type Res = { status: number; body: any; headers: Headers };

export async function call(
  env: Env,
  method: string,
  path: string,
  opts: { body?: unknown; raw?: string; handle?: string; headers?: Record<string, string> } = {}
): Promise<Res> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.handle !== undefined) headers.authorization = `Bearer ${opts.handle}`;
  let body: string | undefined = opts.raw;
  if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["content-type"] = "application/json";
  }
  const res = await fetch(env.base + path, { method, headers, body });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 留原文，断言时会对不上
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

export async function register(env: Env, apnsToken = TOKEN_A, headers?: Record<string, string>): Promise<{ id: string; handle: string }> {
  const res = await call(env, "POST", "/v1/handles", { body: { apnsToken, env: "production", bundle: BUNDLE }, headers });
  if (res.status !== 200) throw new Error(`登记失败：${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}
