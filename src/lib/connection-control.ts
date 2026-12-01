/**
 * #2101：一个会话界面能不能控制它的连接：出错后的恢复按钮、停后台任务、目标
 * 控制、关远程控制。
 *
 * 权限按人不按标签页：每个员工是一个独立的服务实例，到这里的窗口都是本人，
 * 所以刷新后、另一个标签页、手机、同一窗口里的画布卡片，和起进程的那个界面
 * 一样能用（`isViewer` 只说明这个界面没起进程，不是限制）。只有委托子会话不行：
 * 它的生命由代理管，用户没起过它。
 */
export function canControlConnection(conn: {
  connectionId: string | null
  isViewer: boolean
  isDelegationChild: boolean
}): boolean {
  return conn.connectionId !== null && !conn.isDelegationChild
}
