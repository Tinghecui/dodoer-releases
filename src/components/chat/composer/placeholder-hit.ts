/** 量占位文字用的探针元素上的标记，测试靠它认出探针。 */
export const PLACEHOLDER_PROBE_ATTR = "data-composer-placeholder-probe"

/** 从段落的样式里抄到探针上的排版属性：决定字怎么折行、每行多高。 */
const TYPOGRAPHY_PROPS = [
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-variant",
  "font-stretch",
  "line-height",
  "letter-spacing",
  "word-spacing",
  "text-transform",
  "text-indent",
  "white-space",
  "word-break",
  "overflow-wrap",
  "tab-size",
  "direction",
] as const

/**
 * 编辑器的占位文字是空段落的 `::before` 伪元素，量不到也点不到（点击的目标是
 * 段落本身，而空段落占满整个输入框的宽度）。这里在段落同一位置、同样宽度和字体
 * 摆一个看不见的探针，把占位文字放进去，取它每一行的方框，看点击的坐标落没
 * 落在某一行字上。只看字画出来的地方：行尾、字下面的空白都不算。
 */
export function isPointOnPlaceholder(
  paragraph: HTMLElement,
  text: string,
  clientX: number,
  clientY: number
): boolean {
  if (!text) return false
  const rect = paragraph.getBoundingClientRect()
  const view = paragraph.ownerDocument.defaultView
  if (!view) return false
  const own = view.getComputedStyle(paragraph)

  const probe = paragraph.ownerDocument.createElement("div")
  probe.setAttribute("aria-hidden", "true")
  probe.style.position = "fixed"
  probe.style.left = `${rect.left + (parseFloat(own.paddingLeft) || 0)}px`
  probe.style.top = `${rect.top + (parseFloat(own.paddingTop) || 0)}px`
  const width =
    paragraph.clientWidth -
    (parseFloat(own.paddingLeft) || 0) -
    (parseFloat(own.paddingRight) || 0)
  probe.style.width = `${Math.max(width, 0)}px`
  probe.style.margin = "0"
  probe.style.padding = "0"
  probe.style.border = "0"
  probe.style.visibility = "hidden"
  probe.style.pointerEvents = "none"
  for (const prop of TYPOGRAPHY_PROPS) {
    // 伪元素只改了颜色和浮动，字体、行高都继承段落
    const value = own.getPropertyValue(prop)
    if (value) probe.style.setProperty(prop, value)
  }
  const span = paragraph.ownerDocument.createElement("span")
  span.setAttribute(PLACEHOLDER_PROBE_ATTR, "")
  span.textContent = text
  probe.appendChild(span)
  paragraph.ownerDocument.body.appendChild(probe)
  try {
    return Array.from(span.getClientRects()).some(
      (line) =>
        line.width > 0 &&
        clientX >= line.left &&
        clientX <= line.right &&
        clientY >= line.top &&
        clientY <= line.bottom
    )
  } finally {
    probe.remove()
  }
}
