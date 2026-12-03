import DOMPurify, { type DOMPurify as Purifier } from "dompurify"

// Mermaid 画出来的 SVG 要用 dangerouslySetInnerHTML 插进主页面（和工作台同源），
// 图定义又常常来自智能体或文档，所以除了让 Mermaid 自己用 strict 安全级别，
// 插入之前再用 DOMPurify 的 SVG profile 清理一遍：Mermaid 换了默认设置或出了
// 漏洞时，<script>、on* 事件属性、javascript: 链接也进不了页面。
//
// Mermaid 默认用 foreignObject 装 HTML 节点标签（流程图方框里的文字）。DOMPurify
// 默认不认 foreignObject 里的 HTML，会把里面清空，图上的字就没了。所以把
// foreignObject 认作 HTML 嵌入点，但里面只留几个装文字、排版的 HTML 标签，
// 别的（style、a、img、表单……）一律删掉；脚本和事件属性照样清掉。

const XHTML_NAMESPACE = "http://www.w3.org/1999/xhtml"

/** foreignObject 里允许的 HTML 标签：只装文字，没有链接、样式表、媒体。 */
const LABEL_HTML_TAGS = new Set([
  "div",
  "span",
  "p",
  "br",
  "b",
  "strong",
  "i",
  "em",
  "code",
])

function insideForeignObject(node: Node): boolean {
  for (let p = node.parentNode; p; p = p.parentNode) {
    if ((p as Element).localName === "foreignObject") return true
  }
  return false
}

// 单独的实例：Mermaid、Monaco 自己也用 DOMPurify 的默认实例，钩子加在那上面
// 会改掉它们的清理规则。
let purifier: Purifier | null = null

function getPurifier(): Purifier {
  if (purifier) return purifier
  const instance = DOMPurify(window)
  instance.addHook("uponSanitizeElement", (node, data) => {
    if (
      (node as Element).namespaceURI === XHTML_NAMESPACE &&
      !LABEL_HTML_TAGS.has(data.tagName) &&
      insideForeignObject(node)
    ) {
      node.parentNode?.removeChild(node)
    }
  })
  purifier = instance
  return instance
}

/** 清理 Mermaid 输出的 SVG 标记，返回可以安全插进页面的字符串。 */
export function sanitizeMermaidSvg(svg: string): string {
  if (typeof window === "undefined" || !DOMPurify.isSupported) {
    // 没有 DOM（服务端预渲染）就不插任何东西，宁可空着也不放没清理的标记。
    throw new Error("SVG sanitizer is not available")
  }
  return getPurifier().sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ["foreignObject", ...LABEL_HTML_TAGS],
    HTML_INTEGRATION_POINTS: { "annotation-xml": true, foreignobject: true },
  })
}
