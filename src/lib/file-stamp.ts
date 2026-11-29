/**
 * `YYYY-MM-DD-HH-MM-SS` in this computer's own time, for default file names
 * (backups, history exports). `toISOString()` is UTC: an export at 01:00 in
 * UTC+8 was named after the previous day (#1634).
 */
export function localFileStamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("-")
}
