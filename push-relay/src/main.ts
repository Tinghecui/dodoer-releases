#!/usr/bin/env node
// 中转站的入口：node src/main.ts。配置全部来自环境变量（src/config.ts、README.md）
import { loadConfig } from "./config.ts";
import { createRelay } from "./server.ts";

const config = loadConfig(process.env);
const relay = createRelay({ dbPath: config.dbPath, bundle: config.bundle, trustedProxies: config.trustedProxies });

if (!config.apns) {
  console.error("push-relay：没有配置 Apple 推送密钥（APNS_KEY_FILE、APNS_KEY_ID、APNS_TEAM_ID），POST /v1/push 会回 503");
}

relay.server.listen(config.listen.port, config.listen.host, () => {
  console.error(`push-relay：监听 ${config.listen.host}:${config.listen.port}，数据库 ${config.dbPath}`);
});
relay.startCleanup();

let stopping = false;
function stop(): void {
  if (stopping) return;
  stopping = true;
  relay.close().then(
    () => process.exit(0),
    (err: unknown) => {
      console.error(`push-relay：停机出错：${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  );
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
