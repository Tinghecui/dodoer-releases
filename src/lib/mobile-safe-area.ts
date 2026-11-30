/**
 * 手机布局竖屏时，左右安全区只让顶栏（FolderTitleBar）和会话标题行避开。
 *
 * 折叠屏小屏竖着时右边报了一整列安全区，真正挡住屏幕的只有右上角的摄像头孔，
 * 在顶上那一两行的高度。根容器竖屏不再整列让出（见 WorkspaceViewportRoot），
 * 消息列表、输入框、底部状态栏铺满宽度，只让带按钮的这两行自己留白。
 * 横屏时刘海在侧边中间，仍由根容器整列让出，这两行不再重复加。
 */
export const MOBILE_PORTRAIT_SIDE_SAFE_AREA_CLASS =
  "portrait:pl-[env(safe-area-inset-left)] portrait:pr-[env(safe-area-inset-right)]"
