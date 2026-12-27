// 用键盘操作时焦点不能丢：弹窗、菜单、列表里的行收起来以后，焦点要回到原来的
// 按钮上；按钮也跟着没了的，放到指定的地方。

/** 焦点没地方待了：原来的按钮已经不在，或者在正收起来的弹窗里 */
export function focusLost(): boolean {
  const active = document.activeElement
  return (
    !active ||
    active === document.body ||
    active.closest('[role$="dialog"][data-state="closed"]') !== null
  )
}

/** 下一拍看一眼，焦点丢了才放过去；人已经点到别处的不抢 */
export function restoreFocus(find: () => HTMLElement | null | undefined): void {
  window.setTimeout(() => {
    if (focusLost()) find()?.focus({ preventScroll: true })
  })
}
