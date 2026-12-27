/** 一串名字连起来：中文、日文用顿号，阿拉伯文用它自己的逗号 */
export function joinNames(names: readonly string[], locale: string): string {
  if (/^(zh|ja)\b/.test(locale)) return names.join("、")
  return names.join(locale.startsWith("ar") ? "، " : ", ")
}
