// 来源地址（限速按它算、日志里记它）。
// 连接的对端是可信的反向代理时，取 X-Forwarded-For 的最后一个值（代理自己追加的那个，前面的客户端随便写）；
// 不是时一律用对端地址，忽略这个头：不然谁都能伪造一个头躲开限速
function normalize(addr: string): string {
  // 双栈监听时 IPv4 的对端长这样：::ffff:127.0.0.1
  return addr.startsWith("::ffff:") && addr.includes(".") ? addr.slice(7) : addr;
}

export function clientIp(peer: string, forwardedFor: string | undefined, trustedProxies: readonly string[]): string {
  const p = normalize(peer);
  if (!forwardedFor || !trustedProxies.some((t) => normalize(t) === p)) return p;
  const parts = forwardedFor.split(",");
  const last = parts[parts.length - 1].trim();
  return last ? normalize(last) : p;
}
