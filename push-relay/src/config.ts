// 配置全部来自环境变量（README 的「环境变量」一节列全了）。
// Apple 密钥三个变量少一个就当没配：服务照常启动，POST /v1/push 回 503 apns_unconfigured
export type ApnsConfig = { keyFile: string; keyId: string; teamId: string };

export type Config = {
  listen: { host: string; port: number };
  dbPath: string;
  trustedProxies: string[];
  apns: ApnsConfig | null;
  bundle: string;
};

export const DEFAULT_LISTEN = "127.0.0.1:8787";
export const DEFAULT_DB = "push-relay.db";
export const DEFAULT_BUNDLE = "ai.coteam.app";

function parseListen(value: string): { host: string; port: number } {
  // 「主机:端口」，IPv6 写成「[::1]:8787」
  const m = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(value.trim());
  const port = m ? Number(m[3]) : NaN;
  if (!m || !(port >= 0 && port <= 65535)) throw new Error(`PUSH_RELAY_LISTEN 写错了：${value}（要「主机:端口」，例如 127.0.0.1:8787）`);
  return { host: m[1] ?? m[2], port };
}

function nonEmpty(value: string | undefined): string | undefined {
  const v = value?.trim();
  return v ? v : undefined;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const keyFile = nonEmpty(env.APNS_KEY_FILE);
  const keyId = nonEmpty(env.APNS_KEY_ID);
  const teamId = nonEmpty(env.APNS_TEAM_ID);
  return {
    listen: parseListen(nonEmpty(env.PUSH_RELAY_LISTEN) ?? DEFAULT_LISTEN),
    dbPath: nonEmpty(env.PUSH_RELAY_DB) ?? DEFAULT_DB,
    trustedProxies: (env.PUSH_RELAY_TRUSTED_PROXIES ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    apns: keyFile && keyId && teamId ? { keyFile, keyId, teamId } : null,
    bundle: nonEmpty(env.APNS_BUNDLE) ?? DEFAULT_BUNDLE,
  };
}
