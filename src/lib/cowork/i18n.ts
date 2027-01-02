// Strings for the Cowork-only UI. Kept out of the upstream message catalogs on
// purpose: those are type-checked against en.json and must keep key parity
// across all ten locales, and every upstream release rewrites them. Locales
// without an entry here fall back to English.

import { useCallback } from "react"
import { useLocale } from "next-intl"

const en = {
  account: "Account",
  statusItems: "Status",
  runCommand: "Run a command",
  statusAlerts: "{count} alerts",
  statusUpdate: "update available",
  statusBusy: "working",
  notServedHere: "Not on this server — only in a workspace on your computer.",
  // A settings page the nav hides here, opened by its address
  // (`settings-page-unavailable.tsx`).
  settingsPageUnavailable: "This settings page isn't available here.",
  settingsPageManaged: "This server is managed by your administrator.",
  myAccount: "My account",
  openInDesktop: "Open in desktop app",
  openInDesktopFailed: "Couldn't open the desktop app: {message}",
  openInDesktopVersionHint: "Needs desktop app {version} or later.",
  openInDesktopVersionDetail:
    "An older app will say the link has expired; download the new version first.",
  downloadDesktop: "Download new version",
  signOut: "Sign out / switch account",
  switchServer: "Switch server",
  newProject: "New project",
  newProjectHint: "Creates a folder under {root}",
  projectNamePlaceholder: "Project name",
  create: "Create",
  orOpenExisting: "Or open an existing folder",
  nameEmpty: "Enter a project name",
  nameInvalid: "A project name can't contain / or \\, or start with .",
  createFailed: "Couldn't create the project",
  // `next` is the label of the dialog's button that opens the selected folder.
  projectExists:
    'There is already a project named {name}. Pick another name; to open the existing one, select it in the list below and click "{next}".',
  portalSignIn: "Sign in through the CoTeam portal",
  // 登录页（/login）亮出令牌表单时的副标题和帮助文字，替换上游说桌面端的那两句
  loginSubtitle: "Sign in with your team account, or enter a device token",
  loginHelpText:
    'Create a device token on your team\'s account page, under "My devices"',
  linkTokenIgnored: "Already signed in; the token in the link was not used.",
  upgradeAvailable: "CoTeam {version} is available — upgrade in the portal",
  desktopTooOld: "This desktop app is too old for the server",
  desktopTooOldHint:
    "The server needs CoTeam {required} or newer; this is {version}. Update the app.",
  serverTooOld: "The server is too old for this desktop app",
  serverTooOldHint:
    "Ask an administrator to upgrade CoTeam in the portal. Some features may not work until then.",
  checkForUpdate: "Check for update",
  // #3444：远端窗口横幅里「检查更新」之后的结果，直接写在横幅上。
  checkingForUpdate: "Checking…",
  updateDownloading: "Downloading {version}…",
  updateDownloadingPercent: "Downloading {version}… {percent}%",
  updateDownloadingUnknown: "Downloading the update…",
  updateDownloadingUnknownPercent: "Downloading the update… {percent}%",
  updateRestarting: "Restarting to update…",
  updateInstallFailed: "Couldn't install the update. Try again.",
  restartToUpdate: "Restart to update",
  noNewerVersion: "No newer version found.",
  updateCheckFailed: "Couldn't check for updates.",
  dismissCompatNotice: "Dismiss",
  // The main window's start page (`start-home.tsx`).
  startTitle: "Where do you want to work?",
  startIntro:
    "Work on this computer, or on a server — each server opens in its own window, and the local workspace can stay open next to them.",
  startLocalTitle: "Work on this computer",
  startLocalHint:
    "Folders, conversations and agents on this computer, run by {product} itself.",
  startLocalOpen: "Open local workspace",
  startSaved: "Servers",
  startEmpty: "No server added yet.",
  startOpen: "Open",
  startManage: "Add or manage servers",
  startPortalHint:
    'With CoTeam: in the portal, open My account → Desktop → "Open in desktop app". This app asks once, then connects.',
  startNoLocal:
    "This app was started without a local daemon (CODEG_DESKTOP_DAEMON=client), so only servers can be opened.",
  // Quick actions in the local workspace: back to the start page.
  backToStart: "Back to start page",
  // The resource meter (`resource-meter.tsx`).
  resources: "System resources",
  resourcesThisComputer: "This computer",
  resourcesServer: "Server",
  resourcesSummary: "CPU {cpu} · Memory {memory}",
  resourcesCpu: "CPU",
  resourcesCores: "{count} cores",
  resourcesLoad: "{count} cores · load {load}",
  resourcesMemory: "Memory",
  resourcesAvailable: "{value} available",
  resourcesSwap: "Swap",
  resourcesDisk: "Disk",
  resourcesFree: "{value} free",
  resourcesWorkspace: "This workspace",
  resourcesWorkspaceHint: "Its own processes: agents, terminals, builds",
  resourcesLimit: "Memory limit",
  resourcesPressureNormal: "Normal",
  resourcesPressureWarning: "Tight",
  resourcesPressureCritical: "Almost full",
  resourcesWarningHint:
    "Memory is getting tight. A big job (a build, a full test run) may not fit.",
  resourcesCriticalHint:
    "Memory is almost full, and the system may start killing processes. Stop what you don't need before starting anything big.",
  resourcesCriticalTitle: "Memory is almost full",
  resourcesCriticalDetail: "{where}: {available} left of {total}.",
  // A request that got no response at all (`toErrorMessage`, #71).
  // #2466：也可能是这个网络地址请求太频繁、被暂时封禁了，只能等或找管理员。
  networkUnreachable:
    "Can't reach the server. Check your network connection; it reconnects on its own once the network is back. This network address may also be temporarily blocked for sending too many requests; that lifts on its own after a while. If it stays unreachable, contact your team admin.",
  // The portal throttled us: too many requests in a short time (#336).
  rateLimited: "Too many requests. Retrying automatically in a moment.",
  // #3452：侧栏会话列表被限流时，替代「加载中」。
  conversationsRateLimited:
    "Too many requests. Retrying automatically in about {seconds} s.",
  // #3358：服务器起不了新进程（fork 回 EAGAIN，os error 11），多半是这个员工的
  // 进程/线程数用满了。终端起不来时接在原始报错后面。
  terminalProcessLimit:
    "The server has run out of processes for this account (too many sessions or programs running at once). Close idle sessions or terminals and try again; if it keeps happening, ask your team admin to restart your service.",
  // #2466：服务器回 403 又没写原因（nginx 的 HTML 页、空的）时的兜底。403 也用在
  // 请求来源不对上，所以只说「可能」。
  accessForbidden:
    "The server refused this request. This network address may be temporarily blocked for sending too many requests; that lifts on its own after a while. If it keeps happening, contact your team admin.",
  // The agent list has not come back yet (or failed once and is retrying), so
  // "no enabled agents" would be a guess (`agent-selector.tsx`, #336).
  agentListLoading: "Loading agents…",
  // Loading the agent list failed for a reason other than throttling (#539).
  agentListLoadFailed: "Couldn't load the agent list.",
  agentListRetry: "Retry",
  // First steps on an empty workspace (`getting-started-card.tsx`), and the
  // sidebar's button for the same first step.
  newOrOpenProject: "New or open project",
  gettingStartedTitle: "Get started",
  // Behind the portal the agents run on the employee's AI accounts, so a new
  // employee sets one up first (#2862).
  gettingStartedAccount: "Set up an AI account in the portal first",
  gettingStartedAccountHint:
    "Agents run on your AI account. Add one in the portal under My account → AI accounts, then come back here.",
  gettingStartedProject: "Create or open a project",
  gettingStartedProjectHint:
    "Give it a name and it is created under {root}, or open a folder that is already there.",
  gettingStartedProjectHintOpen:
    "A project is a folder: open the one you want to work in.",
  gettingStartedAgent: "Pick an agent",
  gettingStartedAgentHint:
    "Start a new conversation in the project and choose an agent in the list above the message box.",
  gettingStartedMessage: "Send your first message",
  gettingStartedMessageHint:
    "Write what you want done and press {key} to send it.",
  // Behind the portal, "Sign in" for an agent whose credentials the portal
  // manages opens its AI accounts (`sign-in.ts`, #158).
  signInViaPortal: "Set up AI accounts in the portal",
  // Top of Settings → Agents behind the portal (`agent-accounts-portal-notice.tsx`,
  // #2993): the credentials below are read-only copies of the portal's.
  agentAccountsManaged:
    "The AI accounts of Claude Code, Codex and Grok are managed by CoTeam. Their keys below come from the portal; change them there. New conversations pick up the change.",
  agentAccountsManagedOpen: "Set up in the portal:",
  // An agent that is installed but not completely, so it exits on launch
  // (`agent-install.ts`, #1111). Behind the portal agents are installed by an
  // administrator, so the employee cannot fix it in settings.
  agentInstallBroken:
    "{agent} is not fully installed (the package for this machine's platform is missing). Reinstall it in the agent's settings.",
  agentInstallBrokenPortal:
    "{agent} is not fully installed (the package for this machine's platform is missing). Ask an administrator to reinstall it on the portal's Agents page.",
  // 门户模式下没装、装坏时「复制给管理员」那个按钮和复制的说明（#2985）。
  agentNotInstalledPortal:
    "{agent} is not installed on this server. Ask an administrator to install it · click to copy a note for them",
  agentInstallCopyForAdmin: "Copy for administrator",
  agentInstallAdminNote:
    "{agent} needs to be installed or reinstalled on the server {server} (both the command-line tool and its adapter). Please install it from the portal's Agents page.",
  agentInstallAdminNoteThisServer: "this server",
  agentInstallAdminNoteCopied: "Copied. Send it to your administrator.",
  agentInstallAdminNoteCopyFailed: "Couldn't copy to the clipboard.",
  turnFailedAuthRequiredPortal:
    "{agent} has no AI account it can use yet (or its sign-in has expired). Set one up in the portal under My account → AI accounts, then come back and send this message again.",
  // A turn whose agent process died under the adapter (#1120): what the line
  // says instead of the adapter's English, and its retry (reconnect, then send
  // the turn's message again).
  turnFailedConnectionLost:
    "The connection to {agent} was lost and this turn did not finish.",
  turnFailedTheAgent: "the agent",
  // An agent error with no code (#1393): the agent's process was killed under
  // the adapter, or its message is a log dump. The toast says one sentence; the
  // raw text is kept behind the alert's disclosure.
  agentConnectionLost: "The connection to {agent} was lost.",
  agentErrorGeneric: "{agent} reported an error.",
  // #3536：起智能体时服务器起不了新进程（EAGAIN / SIGABRT），多半是这个员工的
  // 进程/线程数用满了。当弹窗标题、排队区和对话里的失败说明，原文收进「详情」。
  agentProcessLimit:
    "{agent} couldn't start: the server has run out of processes for this account (too many sessions open at once). Close some sessions you aren't using and try again; if it keeps happening, ask your team admin to restart your service.",
  turnFailedRetry: "Retry",
  // A sent message whose turn failed before the agent answered (#424).
  queueTurnFailedReason:
    "This message was sent, but the turn failed partway. Retrying sends it again.",
  // A queued message that waited too long for the agent to be ready (#1539).
  queueNotReadyReason:
    "{agent} took too long to get ready, so it is reconnecting. Once it is ready this message is sent again by itself.",
  // Still not ready a while after that (#2764): this conversation's agent
  // will not start. Not resent by itself any more.
  queueAgentStuckReason:
    "{agent} in this conversation will not start, so this message was not sent.",
  queueAgentStuckReconnect: "Reconnect",
  queueAgentStuckSendInNew: "Send it in a new conversation",
  // A message sent while the page could not reach the server (#1962): the
  // send-failed notice, and the reason above the failed queue row.
  sendOfflineWillResend:
    "Message not sent: can't reach the server. It goes out by itself once the connection is back.",
  queueOfflineReason: "It goes out by itself once you are back online.",
  // Lending this computer's shell to a remote workspace
  // (`status-bar-host-ssh.tsx`, `docs/host-ssh.md`).
  hostSshTitle: "Lend this computer to agents",
  hostSshTooltipOn: "This computer is lent to this workspace's agents",
  hostSshTooltipOff: "This computer is not lent to this workspace",
  hostSshLent: "Lent",
  hostSshNotLent: "Not lent",
  hostSshHintOff:
    "Once lent, the agents of {server} can run any command on this computer as you, and read and change your files. Lend it only to a server you trust.",
  hostSshHintOn:
    "The agents of {server} can run commands on this computer as you (they use `ssh` and this computer's name in the devices list), while this window is open.",
  hostSshAwake:
    "While lent, this computer does not go to sleep (when on power).",
  hostSshStopped:
    "Lending to {server} was stopped from another device: the command line, the browser and Chrome are not lent to it. Only this computer can lend them again.",
  hostSshLendAgainHint:
    "“Lend again” gives back the browser and Chrome as their own switches say; the command line takes “Lend this computer” below.",
  hostSshLendAgain: "Lend again",
  hostSshStoppedToast: "Lending to {server} was stopped from another device.",
  hostSshTooltipStopped: "Lending was stopped from another device",
  hostSshServerNotReady:
    "This server cannot reach a lent computer yet — it needs a newer CoTeam. For now lending only readies this computer, and the self-test is all that logs in.",
  hostSshNotRunning: "The SSH service did not start: {detail}",
  hostSshLend: "Lend this computer",
  hostSshStop: "Stop lending",
  hostSshWorking: "Working…",
  hostSshSelfTest: "Self-test",
  hostSshTesting: "Testing…",
  hostSshSelfTestOk:
    "Self-test passed: it logged in and ran a command. Tools it finds: {tools}",
  hostSshSelfTestNoTools: "none",
  hostSshSelfTestFailed: "Self-test failed: {detail}",
  hostSshConfirmTitle: "Lend this computer to {server}?",
  hostSshConfirmBody:
    "Its agents will be able to run any command here as you: read, change and delete your files, start apps, and use the accounts you are signed in to. It cannot be limited to a folder. You can stop lending from this icon at any time.",
  hostSshConfirm: "Lend",
  hostSshCancel: "Cancel",
  hostSshPermissions: "macOS permissions",
  hostSshPermScreenRecording: "Screen Recording",
  hostSshPermAccessibility: "Accessibility",
  hostSshPermGranted: "Granted",
  hostSshPermMissing: "Not granted or stale",
  hostSshPermFix: "Fix",
  hostSshPermHint:
    "Commands agents run over SSH use CoTeam's permissions. After CoTeam updates, the switch in System Settings can stay on while the grant no longer works. Fix clears the old grant and brings up the system's request: allow CoTeam (shown there as dodoer), and macOS asks to reopen it. Granted, these permissions also reach the agents of workspaces on this computer.",
  hostSshPermNotSelf:
    "CoTeam was started from another app (a terminal?), so these are that app's permissions and can't be fixed here. Open CoTeam from Applications (shown there as dodoer) to see its own.",
  hostSshPermAsked:
    "Asked. Turn CoTeam (shown there as dodoer) on in System Settings, then reopen CoTeam when macOS asks; the status updates after that.",
  hostSshPermFixFailed: "Couldn't fix: {detail}",
  // "Report a problem" in the account menu (`feedback-dialog.tsx`).
  feedback: "Report a problem",
  feedbackHint:
    "Say what happened. Sent with it: the number of the conversation that is open, the versions and the state of the connection — never what the conversation says. Paths and tokens are taken out of your text.",
  feedbackPlaceholder:
    "For example: after I sent a message it kept showing it as in progress",
  feedbackSend: "Send",
  feedbackCancel: "Cancel",
  feedbackSent: "Sent. Thank you!",
  feedbackNotSent: "Not sent: this server does not collect diagnostics.",
  // The person's devices (`status-bar-devices.tsx`, `docs/devices.md`).
  devicesTitle: "Devices",
  devicesIntro:
    "Every computer that connected CoTeam to this workspace, under the name you and the agents call it by.",
  devicesEmpty: "No computer has connected yet.",
  devicesThis: "This computer",
  devicesOnline: "Online",
  devicesLastSeen: "Last online {when}",
  devicesLendsShell: "Command line",
  devicesLendsBrowser: "Browser",
  devicesLendsChrome: "Chrome",
  devicesLendsNothing: "Lends nothing",
  devicesRename: "Rename",
  devicesSave: "Save",
  devicesCancel: "Cancel",
  devicesForget: "Remove",
  devicesForgetConfirm: "Remove {name} from the list?",
  devicesNameLabel: "Name",
  devicesNameRule:
    "Use lowercase letters, digits and dashes, starting and ending with a letter or a digit, at most 32.",
  devicesNameTaken: "Another device is called {name} already.",
  devicesFailed: "Could not change it: {message}",
  devicesUnnamedHosts:
    "{count} older CoTeam connected as well. Update it there to see it in this list.",
  devicesNameTitle: "Name this computer",
  devicesNameBody:
    "You and the agents will call this computer by this name. You can change it later from the devices icon at the foot of the sidebar.",
  devicesNameConfirm: "Use this name",
  devicesNameSkip: "Skip",
  devicesStop: "Stop lending",
  devicesStopConfirm:
    "Stop everything {name} lends? What agents are running there is cut off, and only that computer can lend it again.",
  devicesStopped:
    "Lending stopped from elsewhere. Lend it again on that computer (an older CoTeam there needs updating first).",
  devicesInUse: "In use by: {titles}",
  devicesUntitled: "Untitled",
  // The mark beside a conversation's composer (`conversation-device-badge.tsx`).
  conversationDeviceWorksOn:
    "The agent of this conversation works on {name}. To switch, tell it which device to use.",
  conversationDeviceOffline:
    "{name} is offline (last online {when}). Open this workspace in CoTeam on it for the agent to go on.",
  conversationDeviceLendsNothing:
    "{name} lends neither its command line nor its browser now. Turn lending on there for the agent to go on.",
  // The button's menu: the person picks the conversation's computer
  // (`docs/devices.md` 6.7).
  conversationDeviceWorksOnPick:
    "The agent of this conversation works on {name}. Click to pick another computer.",
  conversationDevicePick: "Pick a computer",
  conversationDevicePickHint:
    "Pick which of your computers the agent of this conversation uses.",
  conversationDeviceNeedsPick:
    "The agent is waiting for you to pick a computer for this conversation.",
  conversationDevicePickTitle: "Computer for this conversation",
  conversationDevicePickIntro:
    "The agent runs commands and opens pages on the one you pick, and only there, until you pick another here or ask it to switch.",
  conversationDevicePickNone: "Use no computer",
  conversationDevicePickLoading: "Loading…",
  conversationDevicePickFailed: "Could not pick it: {message}",
  // 命令行和浏览器分开选（服务器有 `conversation_device_split` 时）。
  conversationDeviceSplitIntro:
    "The command line and the browser can be on different computers.",
  conversationDeviceNotPicked: "Not picked",
  conversationDeviceNotLent: "Not lent",
  conversationDeviceOfflineShort: "Offline",
  conversationDeviceStoppedShort: "Stopped",
  conversationDeviceBuiltInBrowser: "Built-in browser",
  conversationDevicePartOn: "{part} on {name}",
  conversationDevicePartIs: "{part}: {name}",
  conversationDevicePartInUse: "{part}: {name}, in use by the agent now",
  conversationDevicePartNotPicked: "{part}: no computer picked",
  conversationDeviceShellWaiting:
    "The agent is waiting for you to pick a computer for the command line.",
  conversationDeviceBrowserWaiting:
    "The agent is waiting for you to pick a computer for the browser.",
  conversationDeviceShellNotLent:
    "{name} does not lend its command line now. Turn lending on there for the agent to go on.",
  conversationDeviceBrowserNotLent:
    "{name} does not lend its browser now. Turn lending on there for the agent to go on.",
  conversationDevicePartOffline:
    "{part}: {name} is offline (last online {when}). Open this workspace in CoTeam on it for the agent to go on.",
  conversationDevicePartStopped:
    "{part}: lending on {name} was stopped from elsewhere. Lend it again on that computer for the agent to go on.",
  conversationDeviceSplitPickHint:
    "Click to pick computers for the command line and the browser.",
  // The mark on a conversation's row and tab while its agent uses one of
  // the person's computers (`session-usage-mark.tsx`).
  usageChromeOn: "Using Chrome on {name}",
  usageChromeHere: "Using the Chrome on your computer",
  usageBrowserOn: "Using the browser on {name}",
  usageBrowserHere: "Using the browser on your computer",
  usageShellOn:
    "Using the command line of {name} (an idle connection stays open up to 10 minutes)",
  usageShellHere:
    "Using the command line of your computer (an idle connection stays open up to 10 minutes)",
  // A model switch (`model-switch.ts`): the composer's picker while it is
  // under way, then a line in the conversation and, if it failed, a toast.
  modelSwitchPending: "Switching to {to}…",
  modelSwitchAfterTurn: "This reply {from} · next {to}",
  modelSwitchAfterTurnHint:
    "This reply keeps using {from}; {to} takes over from your next message.",
  modelSwitchApplied: "Model switched: {from} → {to} (from the next message)",
  modelSwitchFailed: "Couldn't switch to {to}: {reason}. Still using {current}",
  modelSwitchNoAnswer: "the agent didn't answer within 10 seconds",
  modelSwitchAgentError: "the agent reported an error ({detail})",
  modelSwitchNotAdopted: "the agent didn't take it",
  // The picker's mark on the row of the model a switch under way goes to.
  modelSwitchNextMark: "From next message",
  modelSwitchPendingMark: "Switching",
  // Settings → Account (`account-settings.tsx`, #1986): the account menu's
  // entries, and in the iOS app the servers saved on this phone.
  accountDescription: "Your CoTeam account on this server.",
  // #2461: who is signed in and to which server (account menu, Settings → Account).
  accountAdmin: "Admin",
  accountTriggerTitle: "{name} · {host}",
  servers: "Servers",
  serversDescription: "Servers saved in this app. Tap one to switch to it.",
  serversCurrent: "In use",
  serversEmpty: "No server saved yet.",
  serversAdd: "Add server",
  serversEdit: "Edit {name}",
  serversRemove: "Delete {name}",
  serversSwitchTo: "Switch to {name}",
  serversUrl: "Address",
  serversName: "Name",
  serversNamePlaceholder: "Optional",
  serversSave: "Save",
  serversCancel: "Cancel",
  serversRemoveConfirm:
    'Delete "{name}"? It is only removed from this phone; the server itself is not affected.',
  serversRemoveAction: "Delete",
  serversErrorInvalid: "That address isn't valid.",
  serversErrorDuplicate: "That server is already saved.",
  serversErrorCurrent: "The server in use can't be deleted.",
  serversErrorNotFound: "That server can't be found.",
  serversErrorFailed: "Couldn't do that: {message}",
  // #2064: per-server sign-in remembered on the phone (iOS app).
  serversSignedIn: "Signed in · {account}",
  serversSignedInNoName: "Signed in",
  serversSignedOut: "Not signed in",
  serversRemembering: "Remembering sign-in…",
  serversRememberFailed: "Sign-in not remembered: {message}",
  serversRememberRetry: "Retry",
  serversForget: "Forget sign-in",
  serversForgetLabel: "Forget sign-in for {name}",
  serversToken: "Access token",
  serversTokenPlaceholder: "Optional, for a server without the portal",
  // #2462：桌面远程窗口令牌失效、令牌读不到时的死路页（`remote-connection-context.tsx`）：
  // 「重新登录」在浏览器里打开团队登录页，登录后点「在桌面 app 里打开」，窗口自己恢复。
  remoteRelogin: "Sign in again",
  remoteReloginExpired:
    'This device\'s sign-in to "{name}" is no longer valid on the server. "Sign in again" opens your team\'s sign-in page in the browser; after signing in, click "Open in desktop app" there and this window recovers by itself.',
  remoteReloginTokenUnreadable:
    'Couldn\'t read this device\'s sign-in to "{name}" from the system keychain (the keychain prompt may have been denied). "Sign in again" opens your team\'s sign-in page in the browser; after signing in, click "Open in desktop app" there and this window recovers by itself.',
  remoteReloginFailed: "Couldn't open the browser: {message}",
  // #2493：分叉失败而错误只有后端内部原文（数据库报错这类）时的提示，原文只进控制台
  // （`conversation-detail-panel.tsx`，`fork-failure.ts`）。
  forkFailedUnexplained:
    "The fork didn't go through; the original conversation is unchanged. Try again later, or fork from another reply.",
  // #2493：分叉没存上的连接拒绝发送，消息回到排队区（`use-connection-lifecycle.ts`）。
  sendForkUnsaved:
    "The fork wasn't saved, so this message was not sent; the conversation is reconnecting. The message is back in the queue.",
}

export type CoworkTextKey = keyof typeof en

const zhCN: Record<CoworkTextKey, string> = {
  account: "账户",
  statusItems: "状态",
  runCommand: "运行命令",
  statusAlerts: "{count} 条提醒",
  statusUpdate: "有新版本",
  statusBusy: "后台任务进行中",
  notServedHere: "这台服务器上不可用，只能在本机工作区里用。",
  settingsPageUnavailable: "这个设置页在这里不可用。",
  settingsPageManaged: "这台服务器由管理员管理。",
  myAccount: "我的账户",
  openInDesktop: "在桌面 app 里打开",
  openInDesktopFailed: "没能打开桌面 app：{message}",
  openInDesktopVersionHint: "需要桌面版 {version} 以上。",
  openInDesktopVersionDetail: "旧版点了会提示「链接已失效」，请先下载新版。",
  downloadDesktop: "下载新版",
  signOut: "退出 / 切换账户",
  switchServer: "切换服务器",
  newProject: "新建项目",
  newProjectHint: "在 {root} 下创建文件夹",
  projectNamePlaceholder: "项目名称",
  create: "创建",
  orOpenExisting: "或打开已有文件夹",
  nameEmpty: "请输入项目名称",
  nameInvalid: "项目名称不能包含 / 或 \\，也不能以 . 开头",
  createFailed: "创建项目失败",
  projectExists:
    "已经有一个叫 {name} 的项目了，换个名称；要打开已有的项目，在下面的列表里选中它，再点「{next}」。",
  portalSignIn: "通过 CoTeam 门户登录",
  loginSubtitle: "用团队账户登录，或输入设备令牌",
  loginHelpText: "设备令牌在团队的账户页「我的设备」里新建",
  linkTokenIgnored: "已经登录，链接里的令牌没有使用",
  upgradeAvailable: "CoTeam {version} 可以升级，去门户升级",
  desktopTooOld: "桌面 app 版本太旧，和服务器不匹配",
  desktopTooOldHint:
    "服务器需要 CoTeam {required} 或更新的版本，当前是 {version}。请更新 app。",
  serverTooOld: "服务器版本太旧，和这个桌面 app 不匹配",
  serverTooOldHint: "请管理员在门户里升级 CoTeam。升级之前有些功能可能用不了。",
  checkForUpdate: "检查更新",
  checkingForUpdate: "正在检查…",
  updateDownloading: "正在下载 {version}…",
  updateDownloadingPercent: "正在下载 {version}… {percent}%",
  updateDownloadingUnknown: "正在下载更新…",
  updateDownloadingUnknownPercent: "正在下载更新… {percent}%",
  updateRestarting: "正在重启并更新…",
  updateInstallFailed: "更新没装上，请再试一次。",
  restartToUpdate: "重启并更新",
  noNewerVersion: "没查到新版本。",
  updateCheckFailed: "检查更新失败。",
  dismissCompatNotice: "关闭",
  startTitle: "在哪里工作？",
  startIntro:
    "在这台电脑上，或者在服务器上。每台服务器在自己的窗口里打开，本机工作区可以和它们同时开着。",
  startLocalTitle: "在这台电脑上工作",
  startLocalHint: "这台电脑上的文件夹、对话和智能体，由 {product} 自己运行。",
  startLocalOpen: "打开本机工作区",
  startSaved: "服务器",
  startEmpty: "还没有添加服务器。",
  startOpen: "打开",
  startManage: "添加或管理服务器",
  startPortalHint:
    "用 CoTeam：在门户「我的账户」的「桌面版」里点「在桌面 app 里打开」，这个 app 会问一句，然后自动连上。",
  startNoLocal:
    "这次启动没有本机 daemon（CODEG_DESKTOP_DAEMON=client），只能打开服务器。",
  backToStart: "回到开始页",
  resources: "资源占用",
  resourcesThisComputer: "这台电脑",
  resourcesServer: "服务器",
  resourcesSummary: "CPU {cpu} · 内存 {memory}",
  resourcesCpu: "CPU",
  resourcesCores: "{count} 核",
  resourcesLoad: "{count} 核 · 负载 {load}",
  resourcesMemory: "内存",
  resourcesAvailable: "可用 {value}",
  resourcesSwap: "交换区",
  resourcesDisk: "磁盘",
  resourcesFree: "剩余 {value}",
  resourcesWorkspace: "本工作区",
  resourcesWorkspaceHint: "它自己的进程：智能体、终端、编译",
  resourcesLimit: "内存上限",
  resourcesPressureNormal: "正常",
  resourcesPressureWarning: "偏紧",
  resourcesPressureCritical: "快满了",
  resourcesWarningHint: "内存偏紧。再起大任务（编译、全量测试）可能放不下。",
  resourcesCriticalHint:
    "内存快用完了，系统可能开始杀进程。先停掉不用的任务，再起大任务。",
  resourcesCriticalTitle: "内存快用完了",
  resourcesCriticalDetail: "{where}只剩 {available}（共 {total}）。",
  networkUnreachable:
    "连不上服务器，请检查网络。网络恢复后会自动重连。也可能是这个网络地址因为请求太频繁被暂时封禁，到时间会自动解除；一直连不上请联系团队管理员。",
  rateLimited: "请求太频繁，稍后自动重试。",
  conversationsRateLimited: "请求太频繁，约 {seconds} 秒后自动重试。",
  terminalProcessLimit:
    "服务器上这个账户能开的进程已经用满了（同时开的会话或程序太多）。关掉不用的会话或终端再试；一直这样请找团队管理员重启你的服务。",
  accessForbidden:
    "服务器拒绝了这个请求。可能是这个网络地址因为请求太频繁被暂时封禁，到时间会自动解除；一直这样请联系团队管理员。",
  agentListLoading: "正在加载智能体列表…",
  agentListLoadFailed: "读取智能体列表失败。",
  agentListRetry: "重试",
  newOrOpenProject: "新建或打开项目",
  gettingStartedTitle: "从这里开始",
  gettingStartedAccount: "先在门户配好 AI 账户",
  gettingStartedAccountHint:
    "智能体要用你的 AI 账户才能干活。到门户「我的账户 → AI 账户」添加一个，再回到这里。",
  gettingStartedProject: "新建或打开一个项目",
  gettingStartedProjectHint:
    "起个名字，就在 {root} 下建好；也可以打开那里已有的文件夹。",
  gettingStartedProjectHintOpen: "一个项目就是一个文件夹，打开你要干活的那个。",
  gettingStartedAgent: "选一个智能体",
  gettingStartedAgentHint:
    "在项目里开一个新对话，从输入框上方的列表里选一个智能体。",
  gettingStartedMessage: "发出第一条消息",
  gettingStartedMessageHint: "写下要它做的事，按 {key} 发送。",
  signInViaPortal: "去门户配置 AI 账户",
  agentAccountsManaged:
    "Claude Code、Codex、Grok 的 AI 账户由 CoTeam 管理。下面这几家的密钥来自门户，要改请到门户改，新会话生效。",
  agentAccountsManagedOpen: "去门户配置：",
  agentInstallBroken:
    "{agent} 没装完整（缺少本机平台的程序包），请到智能体设置里重装。",
  agentInstallBrokenPortal:
    "{agent} 没装完整（缺少本机平台的程序包），请管理员在门户智能体页重装。",
  agentNotInstalledPortal:
    "这台服务器上还没装 {agent}，请管理员安装 · 点击复制说明发给管理员",
  agentInstallCopyForAdmin: "复制给管理员",
  agentInstallAdminNote:
    "服务器 {server} 上的 {agent} 要安装或重装（命令行和适配器都要装完整），请在门户的智能体页处理。",
  agentInstallAdminNoteThisServer: "这台服务器",
  agentInstallAdminNoteCopied: "已复制，发给管理员就行。",
  agentInstallAdminNoteCopyFailed: "没能复制到剪贴板。",
  turnFailedAuthRequiredPortal:
    "{agent} 还没有可用的 AI 账户（或登录已失效）。请到门户「我的账户 → AI 账户」配好，再回来重新发送这条消息。",
  turnFailedConnectionLost: "与 {agent} 的连接断了，这一轮没有完成。",
  turnFailedTheAgent: "智能体",
  agentConnectionLost: "和 {agent} 的连接断开了。",
  agentErrorGeneric: "{agent} 报错了。",
  agentProcessLimit:
    "{agent} 起不来：服务器上这个账户能开的进程已经用满了（同时开的会话太多）。先关掉一些不用的会话再重试；一直这样请找团队管理员重启你的服务。",
  turnFailedRetry: "重试",
  queueTurnFailedReason: "这条已经发出，本轮中途失败；重试会再发一次。",
  queueNotReadyReason:
    "{agent} 迟迟没有就绪，已经重新连接；就绪后会自动再发一次。",
  queueAgentStuckReason: "这个会话的 {agent} 起不来，这条没有发出去。",
  queueAgentStuckReconnect: "再连一次",
  queueAgentStuckSendInNew: "在新会话里发出这条",
  sendOfflineWillResend: "消息还没发出：连不上服务器。连接恢复后会自动发出。",
  queueOfflineReason: "联网后自动发出。",
  hostSshTitle: "把这台电脑借给智能体",
  hostSshTooltipOn: "这台电脑已借给这个工作区的智能体",
  hostSshTooltipOff: "这台电脑没有借给这个工作区",
  hostSshLent: "已借出",
  hostSshNotLent: "未借出",
  hostSshHintOff:
    "借出后，「{server}」的智能体能以你的身份在这台电脑上执行任何命令、读写你的文件。只借给你信任的服务器。",
  hostSshHintOn:
    "「{server}」的智能体可以以你的身份在这台电脑上执行命令（它们用 `ssh` 加这台电脑在设备列表里的名字），只在这个窗口开着时有效。",
  hostSshAwake: "借出期间这台电脑不会睡眠（接着电源时）。",
  hostSshStopped:
    "已从别的设备停止借出：命令行、浏览器和 Chrome 都不再借给「{server}」，只能在这台电脑上重新借出。",
  hostSshLendAgainHint:
    "「重新借出」按浏览器和 Chrome 各自的开关恢复；命令行要再点下面的「借出这台电脑」。",
  hostSshLendAgain: "重新借出",
  hostSshStoppedToast: "已从别的设备停止借给「{server}」。",
  hostSshTooltipStopped: "已从别的设备停止借出",
  hostSshServerNotReady:
    "这台服务器现在还连不到借出的电脑，要等 CoTeam 升级。目前借出只是把这台电脑这一侧准备好，只有自检会登录进来。",
  hostSshNotRunning: "SSH 服务没有启动：{detail}",
  hostSshLend: "借出这台电脑",
  hostSshStop: "停止借出",
  hostSshWorking: "处理中…",
  hostSshSelfTest: "自检",
  hostSshTesting: "自检中…",
  hostSshSelfTestOk: "自检通过：能登录、能执行命令。找得到的工具：{tools}",
  hostSshSelfTestNoTools: "没有",
  hostSshSelfTestFailed: "自检没通过：{detail}",
  hostSshConfirmTitle: "把这台电脑借给「{server}」？",
  hostSshConfirmBody:
    "它的智能体将能以你的身份在这台电脑上执行任何命令：读、改、删你的文件，启动软件，使用你已登录的账号。没法只限定某个文件夹。随时可以点这个图标停止借出。",
  hostSshConfirm: "借出",
  hostSshCancel: "取消",
  hostSshPermissions: "macOS 权限",
  hostSshPermScreenRecording: "屏幕录制",
  hostSshPermAccessibility: "辅助功能",
  hostSshPermGranted: "已授权",
  hostSshPermMissing: "未授权或已失效",
  hostSshPermFix: "修复",
  hostSshPermHint:
    "智能体经 SSH 执行的命令，用的是 CoTeam 的权限。CoTeam 更新后，系统设置里的开关可能还亮着，实际已经失效。点「修复」会清掉旧授权，并弹出系统的授权框：在那里允许 CoTeam（系统里显示为 dodoer），macOS 会要求重开 CoTeam。注意：授权后，这台电脑上本机工作区的智能体也能用这些权限。",
  hostSshPermNotSelf:
    "CoTeam 是从别的程序（比如终端）里启动的，这里显示的是那个程序的权限，在这里修复不了。从「应用程序」打开 CoTeam（那里显示为 dodoer）再看。",
  hostSshPermAsked:
    "已发出授权请求。在系统设置里打开 CoTeam（系统里显示为 dodoer）的开关，按提示重开 CoTeam，之后这里会更新。",
  hostSshPermFixFailed: "修复失败：{detail}",
  feedback: "反馈问题",
  feedbackHint:
    "写下遇到了什么。会一起发出：当前打开的对话的编号、版本号、连接状态；不会带上对话内容。你写的文字里的路径和令牌会被去掉。",
  feedbackPlaceholder: "比如：发出消息后一直显示进行中",
  feedbackSend: "发送",
  feedbackCancel: "取消",
  feedbackSent: "已发送，谢谢！",
  feedbackNotSent: "没发出去：这台服务器没有开诊断数据上报。",
  devicesTitle: "设备",
  devicesIntro: "连过这个工作区的电脑都在这里。名字是你和智能体称呼它的方式。",
  devicesEmpty: "还没有电脑连过。",
  devicesThis: "这台",
  devicesOnline: "在线",
  devicesLastSeen: "上次在线：{when}",
  devicesLendsShell: "命令行",
  devicesLendsBrowser: "浏览器",
  devicesLendsChrome: "Chrome",
  devicesLendsNothing: "没有借出",
  devicesRename: "改名",
  devicesSave: "保存",
  devicesCancel: "取消",
  devicesForget: "删除",
  devicesForgetConfirm: "从列表里删除 {name}？",
  devicesNameLabel: "名字",
  devicesNameRule:
    "只能用小写字母、数字和短横线，开头和结尾是字母或数字，最多 32 个字符。",
  devicesNameTaken: "已经有设备叫 {name}。",
  devicesFailed: "没改成：{message}",
  devicesUnnamedHosts:
    "还有 {count} 个旧版 CoTeam 连着，那台更新后才会出现在这里。",
  devicesNameTitle: "给这台电脑起个名字",
  devicesNameBody:
    "你和智能体会用这个名字称呼这台电脑。以后可以在侧栏底部的设备图标里改。",
  devicesNameConfirm: "就用这个",
  devicesNameSkip: "跳过",
  devicesStop: "停止借出",
  devicesStopConfirm:
    "停止 {name} 的所有借出？智能体在那台电脑上正在跑的会断开，之后只能在那台电脑上重新借出。",
  devicesStopped:
    "已从别处停止借出。要在那台电脑上重新借出（那台的 CoTeam 是老版本的话要先更新）。",
  devicesInUse: "正在用它的对话：{titles}",
  devicesUntitled: "未命名",
  conversationDeviceWorksOn:
    "这个对话的智能体在 {name} 上操作。要换，跟它说用哪台。",
  conversationDeviceOffline:
    "{name} 不在线（上次在线：{when}）。在那台电脑的 CoTeam 里打开这个工作区，智能体才能接着用。",
  conversationDeviceLendsNothing:
    "{name} 现在命令行和浏览器都没借出。在那台电脑上打开借出，智能体才能接着用。",
  conversationDeviceWorksOnPick:
    "这个对话的智能体在 {name} 上操作。点一下换一台电脑。",
  conversationDevicePick: "选电脑",
  conversationDevicePickHint: "选这个对话的智能体用你的哪台电脑。",
  conversationDeviceNeedsPick: "智能体在等你给这个对话选一台电脑。",
  conversationDevicePickTitle: "这个对话用的电脑",
  conversationDevicePickIntro:
    "智能体只在你选的这台上跑命令、开网页，直到你在这里换一台，或者在对话里让它换。",
  conversationDevicePickNone: "不用电脑",
  conversationDevicePickLoading: "正在读取…",
  conversationDevicePickFailed: "没选上：{message}",
  conversationDeviceSplitIntro: "命令行和浏览器可以选不同的电脑。",
  conversationDeviceNotPicked: "没选",
  conversationDeviceNotLent: "没借出",
  conversationDeviceOfflineShort: "不在线",
  conversationDeviceStoppedShort: "已停止",
  conversationDeviceBuiltInBrowser: "内置浏览器",
  conversationDevicePartOn: "{name} 的{part}",
  conversationDevicePartIs: "{part}：{name}",
  conversationDevicePartInUse: "{part}：{name}，智能体正在用",
  conversationDevicePartNotPicked: "{part}：没选电脑",
  conversationDeviceShellWaiting: "智能体在等你给命令行选一台电脑。",
  conversationDeviceBrowserWaiting: "智能体在等你给浏览器选一台电脑。",
  conversationDeviceShellNotLent:
    "{name} 现在没借出命令行。在那台电脑上打开借出，智能体才能接着用。",
  conversationDeviceBrowserNotLent:
    "{name} 现在没借出浏览器。在那台电脑上打开借出，智能体才能接着用。",
  conversationDevicePartOffline:
    "{part}：{name} 不在线（上次在线：{when}）。在那台电脑的 CoTeam 里打开这个工作区，智能体才能接着用。",
  conversationDevicePartStopped:
    "{part}：{name} 的借出已从别处停止。在那台电脑上重新借出，智能体才能接着用。",
  conversationDeviceSplitPickHint: "点一下给命令行和浏览器选电脑。",
  usageChromeOn: "正在用 {name} 上的 Chrome",
  usageChromeHere: "正在用你电脑上的 Chrome",
  usageBrowserOn: "正在用 {name} 上的浏览器",
  usageBrowserHere: "正在用你电脑上的浏览器",
  usageShellOn: "正在用 {name} 的命令行（空闲的连接最多留 10 分钟）",
  usageShellHere: "正在用你电脑的命令行（空闲的连接最多留 10 分钟）",
  modelSwitchPending: "正在切换到 {to}…",
  modelSwitchAfterTurn: "本轮 {from} · 下一条 {to}",
  modelSwitchAfterTurnHint: "这轮回复继续用 {from}，下一条消息起用 {to}",
  modelSwitchApplied: "已切换模型：{from} → {to}（从下一条消息起）",
  modelSwitchFailed: "切换到 {to} 失败：{reason}，仍在用 {current}",
  modelSwitchNoAnswer: "智能体 10 秒内没有回应",
  modelSwitchAgentError: "智能体报错（{detail}）",
  modelSwitchNotAdopted: "智能体没有采用",
  modelSwitchNextMark: "下一条起用",
  modelSwitchPendingMark: "正在切换",
  accountDescription: "你在这台服务器上的 CoTeam 账户。",
  accountAdmin: "管理员",
  accountTriggerTitle: "{name} · {host}",
  servers: "服务器",
  serversDescription: "这个应用里保存的服务器，点一台就切过去。",
  serversCurrent: "正在用",
  serversEmpty: "还没有保存服务器。",
  serversAdd: "添加服务器",
  serversEdit: "编辑 {name}",
  serversRemove: "删除 {name}",
  serversSwitchTo: "切换到 {name}",
  serversUrl: "地址",
  serversName: "名字",
  serversNamePlaceholder: "可不填",
  serversSave: "保存",
  serversCancel: "取消",
  serversRemoveConfirm:
    "删除「{name}」？只是从这台手机上去掉，服务器本身不受影响。",
  serversRemoveAction: "删除",
  serversErrorInvalid: "地址不对",
  serversErrorDuplicate: "这台服务器已经有了",
  serversErrorCurrent: "正在用的服务器不能删",
  serversErrorNotFound: "找不到这台服务器",
  serversErrorFailed: "没做成：{message}",
  serversSignedIn: "已登录 · {account}",
  serversSignedInNoName: "已登录",
  serversSignedOut: "未登录",
  serversRemembering: "正在记住登录…",
  serversRememberFailed: "没记住登录：{message}",
  serversRememberRetry: "重试",
  serversForget: "忘记登录",
  serversForgetLabel: "忘记 {name} 的登录",
  serversToken: "访问令牌",
  serversTokenPlaceholder: "可不填，没有门户的服务器用",
  remoteRelogin: "重新登录",
  remoteReloginExpired:
    "这台设备在服务器「{name}」上的登录已失效。点「重新登录」会在浏览器里打开团队的登录页，登录后点「在桌面 app 里打开」，这个窗口会自己恢复。",
  remoteReloginTokenUnreadable:
    "读不到这台设备保存在系统钥匙串里的「{name}」登录信息（钥匙串弹框可能被拒绝了）。点「重新登录」会在浏览器里打开团队的登录页，登录后点「在桌面 app 里打开」，这个窗口会自己恢复。",
  remoteReloginFailed: "没能打开浏览器：{message}",
  forkFailedUnexplained:
    "分叉没有成功，原对话没有改动。可以稍后重试，或从别的回复分叉。",
  sendForkUnsaved:
    "分叉没有保存，这条消息没有发出，对话正在重新连接。消息已放回排队区。",
}

const zhTW: Record<CoworkTextKey, string> = {
  account: "帳戶",
  statusItems: "狀態",
  runCommand: "執行命令",
  statusAlerts: "{count} 則提醒",
  statusUpdate: "有新版本",
  statusBusy: "背景工作進行中",
  notServedHere: "這台伺服器上不可用，只能在本機工作區裡用。",
  settingsPageUnavailable: "這個設定頁在這裡無法使用。",
  settingsPageManaged: "這台伺服器由管理員管理。",
  myAccount: "我的帳戶",
  openInDesktop: "在桌面 app 中開啟",
  openInDesktopFailed: "無法開啟桌面 app：{message}",
  openInDesktopVersionHint: "需要桌面版 {version} 以上。",
  openInDesktopVersionDetail: "舊版會提示「連結已失效」，請先下載新版。",
  downloadDesktop: "下載新版",
  signOut: "登出 / 切換帳戶",
  switchServer: "切換伺服器",
  newProject: "新增專案",
  newProjectHint: "在 {root} 下建立資料夾",
  projectNamePlaceholder: "專案名稱",
  create: "建立",
  orOpenExisting: "或開啟現有資料夾",
  nameEmpty: "請輸入專案名稱",
  nameInvalid: "專案名稱不能包含 / 或 \\，也不能以 . 開頭",
  createFailed: "建立專案失敗",
  projectExists:
    "已經有一個叫 {name} 的專案了，換個名稱；要開啟現有的專案，在下面的清單裡選取它，再按「{next}」。",
  portalSignIn: "透過 CoTeam 入口網站登入",
  loginSubtitle: "用團隊帳戶登入，或輸入裝置權杖",
  loginHelpText: "裝置權杖在團隊的帳戶頁「我的裝置」裡新增",
  linkTokenIgnored: "已經登入，連結裡的權杖沒有使用",
  upgradeAvailable: "CoTeam {version} 可以升級，到入口網站升級",
  desktopTooOld: "桌面 app 版本太舊，和伺服器不相容",
  desktopTooOldHint:
    "伺服器需要 CoTeam {required} 或更新的版本，目前是 {version}。請更新 app。",
  serverTooOld: "伺服器版本太舊，和這個桌面 app 不相容",
  serverTooOldHint:
    "請管理員在入口網站升級 CoTeam。升級之前有些功能可能無法使用。",
  checkForUpdate: "檢查更新",
  checkingForUpdate: "正在檢查…",
  updateDownloading: "正在下載 {version}…",
  updateDownloadingPercent: "正在下載 {version}… {percent}%",
  updateDownloadingUnknown: "正在下載更新…",
  updateDownloadingUnknownPercent: "正在下載更新… {percent}%",
  updateRestarting: "正在重新啟動並更新…",
  updateInstallFailed: "更新沒有裝上，請再試一次。",
  restartToUpdate: "重新啟動並更新",
  noNewerVersion: "沒有查到新版本。",
  updateCheckFailed: "檢查更新失敗。",
  dismissCompatNotice: "關閉",
  startTitle: "在哪裡工作？",
  startIntro:
    "在這台電腦上，或者在伺服器上。每台伺服器在自己的視窗裡開啟，本機工作區可以和它們同時開著。",
  startLocalTitle: "在這台電腦上工作",
  startLocalHint: "這台電腦上的資料夾、對話和智慧體，由 {product} 自己執行。",
  startLocalOpen: "開啟本機工作區",
  startSaved: "伺服器",
  startEmpty: "還沒有新增伺服器。",
  startOpen: "開啟",
  startManage: "新增或管理伺服器",
  startPortalHint:
    "用 CoTeam：在入口網站「我的帳戶」的「桌面版」裡點「在桌面 app 中開啟」，這個 app 會問一句，然後自動連上。",
  startNoLocal:
    "這次啟動沒有本機 daemon（CODEG_DESKTOP_DAEMON=client），只能開啟伺服器。",
  backToStart: "回到開始頁",
  resources: "資源用量",
  resourcesThisComputer: "這台電腦",
  resourcesServer: "伺服器",
  resourcesSummary: "CPU {cpu} · 記憶體 {memory}",
  resourcesCpu: "CPU",
  resourcesCores: "{count} 核心",
  resourcesLoad: "{count} 核心 · 負載 {load}",
  resourcesMemory: "記憶體",
  resourcesAvailable: "可用 {value}",
  resourcesSwap: "交換空間",
  resourcesDisk: "磁碟",
  resourcesFree: "剩餘 {value}",
  resourcesWorkspace: "本工作區",
  resourcesWorkspaceHint: "它自己的行程：智慧體、終端機、編譯",
  resourcesLimit: "記憶體上限",
  resourcesPressureNormal: "正常",
  resourcesPressureWarning: "偏緊",
  resourcesPressureCritical: "快滿了",
  resourcesWarningHint:
    "記憶體偏緊。再啟動大型工作（編譯、完整測試）可能放不下。",
  resourcesCriticalHint:
    "記憶體快用完了，系統可能開始終止行程。先停掉不用的工作，再啟動大型工作。",
  resourcesCriticalTitle: "記憶體快用完了",
  resourcesCriticalDetail: "{where}只剩 {available}（共 {total}）。",
  networkUnreachable:
    "連不上伺服器，請檢查網路。網路恢復後會自動重新連線。也可能是這個網路位址因為請求太頻繁被暫時封鎖，時間到了會自動解除；一直連不上請聯絡團隊管理員。",
  rateLimited: "請求太頻繁，稍後自動重試。",
  conversationsRateLimited: "請求太頻繁，約 {seconds} 秒後自動重試。",
  terminalProcessLimit:
    "伺服器上這個帳戶能開的行程已經用滿了（同時開的工作階段或程式太多）。關掉不用的工作階段或終端機再試；一直這樣請找團隊管理員重新啟動你的服務。",
  accessForbidden:
    "伺服器拒絕了這個請求。可能是這個網路位址因為請求太頻繁被暫時封鎖，時間到了會自動解除；一直這樣請聯絡團隊管理員。",
  agentListLoading: "正在載入智慧體列表…",
  agentListLoadFailed: "讀取智慧體列表失敗。",
  agentListRetry: "重試",
  newOrOpenProject: "新增或開啟專案",
  gettingStartedTitle: "從這裡開始",
  gettingStartedAccount: "先在入口網站設定好 AI 帳戶",
  gettingStartedAccountHint:
    "智慧體要用你的 AI 帳戶才能工作。到入口網站「我的帳戶 → AI 帳戶」新增一個，再回到這裡。",
  gettingStartedProject: "新增或開啟一個專案",
  gettingStartedProjectHint:
    "取個名字，就在 {root} 下建立；也可以開啟那裡現有的資料夾。",
  gettingStartedProjectHintOpen: "一個專案就是一個資料夾，開啟你要工作的那個。",
  gettingStartedAgent: "選一個智慧體",
  gettingStartedAgentHint:
    "在專案裡開一個新對話，從輸入框上方的清單裡選一個智慧體。",
  gettingStartedMessage: "送出第一則訊息",
  gettingStartedMessageHint: "寫下要它做的事，按 {key} 送出。",
  signInViaPortal: "到入口網站設定 AI 帳戶",
  agentAccountsManaged:
    "Claude Code、Codex、Grok 的 AI 帳戶由 CoTeam 管理。下面這幾家的金鑰來自入口網站，要改請到入口網站改，新對話生效。",
  agentAccountsManagedOpen: "到入口網站設定：",
  agentInstallBroken:
    "{agent} 沒裝完整（缺少本機平台的程式包），請到智慧體設定裡重新安裝。",
  agentInstallBrokenPortal:
    "{agent} 沒裝完整（缺少本機平台的程式包），請管理員在入口網站智慧體頁重新安裝。",
  agentNotInstalledPortal:
    "這台伺服器上還沒裝 {agent}，請管理員安裝 · 點擊複製說明傳給管理員",
  agentInstallCopyForAdmin: "複製給管理員",
  agentInstallAdminNote:
    "伺服器 {server} 上的 {agent} 要安裝或重新安裝（命令列和轉接器都要裝完整），請在入口網站的智慧體頁處理。",
  agentInstallAdminNoteThisServer: "這台伺服器",
  agentInstallAdminNoteCopied: "已複製，傳給管理員就行。",
  agentInstallAdminNoteCopyFailed: "沒能複製到剪貼簿。",
  turnFailedAuthRequiredPortal:
    "{agent} 還沒有可用的 AI 帳戶（或登入已失效）。請到入口網站「我的帳戶 → AI 帳戶」設定好，再回來重新傳送這則訊息。",
  turnFailedConnectionLost: "與 {agent} 的連線斷了，這一輪沒有完成。",
  turnFailedTheAgent: "智慧體",
  agentConnectionLost: "和 {agent} 的連線斷開了。",
  agentErrorGeneric: "{agent} 回報了錯誤。",
  agentProcessLimit:
    "{agent} 起不來：伺服器上這個帳戶能開的行程已經用滿了（同時開的工作階段太多）。先關掉一些不用的工作階段再重試；一直這樣請找團隊管理員重新啟動你的服務。",
  turnFailedRetry: "重試",
  queueTurnFailedReason: "這則已經送出，本輪中途失敗；重試會再送一次。",
  queueNotReadyReason:
    "{agent} 遲遲沒有就緒，已經重新連線；就緒後會自動再送一次。",
  queueAgentStuckReason: "這個對話的 {agent} 起不來，這則沒有送出。",
  queueAgentStuckReconnect: "再連一次",
  queueAgentStuckSendInNew: "在新對話裡送出這則",
  sendOfflineWillResend: "訊息還沒送出：連不上伺服器。連線恢復後會自動送出。",
  queueOfflineReason: "連線後自動送出。",
  hostSshTitle: "把這台電腦借給智慧體",
  hostSshTooltipOn: "這台電腦已借給這個工作區的智慧體",
  hostSshTooltipOff: "這台電腦沒有借給這個工作區",
  hostSshLent: "已借出",
  hostSshNotLent: "未借出",
  hostSshHintOff:
    "借出後，「{server}」的智慧體能以你的身分在這台電腦上執行任何命令、讀寫你的檔案。只借給你信任的伺服器。",
  hostSshHintOn:
    "「{server}」的智慧體可以以你的身分在這台電腦上執行命令（它們用 `ssh` 加這台電腦在裝置列表裡的名字），只在這個視窗開著時有效。",
  hostSshAwake: "借出期間這台電腦不會睡眠（接著電源時）。",
  hostSshStopped:
    "已從別的裝置停止借出：命令列、瀏覽器和 Chrome 都不再借給「{server}」，只能在這台電腦上重新借出。",
  hostSshLendAgainHint:
    "「重新借出」依瀏覽器和 Chrome 各自的開關恢復；命令列要再點下面的「借出這台電腦」。",
  hostSshLendAgain: "重新借出",
  hostSshStoppedToast: "已從別的裝置停止借給「{server}」。",
  hostSshTooltipStopped: "已從別的裝置停止借出",
  hostSshServerNotReady:
    "這台伺服器現在還連不到借出的電腦，要等 CoTeam 升級。目前借出只是把這台電腦這一側準備好，只有自我檢查會登入進來。",
  hostSshNotRunning: "SSH 服務沒有啟動：{detail}",
  hostSshLend: "借出這台電腦",
  hostSshStop: "停止借出",
  hostSshWorking: "處理中…",
  hostSshSelfTest: "自我檢查",
  hostSshTesting: "檢查中…",
  hostSshSelfTestOk: "自我檢查通過：能登入、能執行命令。找得到的工具：{tools}",
  hostSshSelfTestNoTools: "沒有",
  hostSshSelfTestFailed: "自我檢查沒通過：{detail}",
  hostSshConfirmTitle: "把這台電腦借給「{server}」？",
  hostSshConfirmBody:
    "它的智慧體將能以你的身分在這台電腦上執行任何命令：讀、改、刪你的檔案，啟動軟體，使用你已登入的帳號。無法只限定某個資料夾。隨時可以點這個圖示停止借出。",
  hostSshConfirm: "借出",
  hostSshCancel: "取消",
  hostSshPermissions: "macOS 權限",
  hostSshPermScreenRecording: "螢幕錄製",
  hostSshPermAccessibility: "輔助使用",
  hostSshPermGranted: "已授權",
  hostSshPermMissing: "未授權或已失效",
  hostSshPermFix: "修復",
  hostSshPermHint:
    "智慧體經 SSH 執行的命令，用的是 CoTeam 的權限。CoTeam 更新後，系統設定裡的開關可能還亮著，實際已經失效。點「修復」會清掉舊授權，並跳出系統的授權視窗：在那裡允許 CoTeam（系統裡顯示為 dodoer），macOS 會要求重開 CoTeam。注意：授權後，這台電腦上本機工作區的智慧體也能用這些權限。",
  hostSshPermNotSelf:
    "CoTeam 是從別的程式（例如終端機）裡啟動的，這裡顯示的是那個程式的權限，在這裡修復不了。從「應用程式」打開 CoTeam（那裡顯示為 dodoer）再看。",
  hostSshPermAsked:
    "已送出授權請求。在系統設定裡打開 CoTeam（系統裡顯示為 dodoer）的開關，依提示重開 CoTeam，之後這裡會更新。",
  hostSshPermFixFailed: "修復失敗：{detail}",
  feedback: "回報問題",
  feedbackHint:
    "寫下遇到了什麼。會一起送出：目前開啟的對話的編號、版本號、連線狀態；不會帶上對話內容。你寫的文字裡的路徑和權杖會被移除。",
  feedbackPlaceholder: "例如：送出訊息後一直顯示進行中",
  feedbackSend: "送出",
  feedbackCancel: "取消",
  feedbackSent: "已送出，謝謝！",
  feedbackNotSent: "沒有送出：這台伺服器沒有開啟診斷資料回報。",
  devicesTitle: "裝置",
  devicesIntro: "連過這個工作區的電腦都在這裡。名字是你和智慧體稱呼它的方式。",
  devicesEmpty: "還沒有電腦連過。",
  devicesThis: "這台",
  devicesOnline: "在線",
  devicesLastSeen: "上次在線：{when}",
  devicesLendsShell: "命令列",
  devicesLendsBrowser: "瀏覽器",
  devicesLendsChrome: "Chrome",
  devicesLendsNothing: "沒有借出",
  devicesRename: "改名",
  devicesSave: "儲存",
  devicesCancel: "取消",
  devicesForget: "刪除",
  devicesForgetConfirm: "從列表裡刪除 {name}？",
  devicesNameLabel: "名字",
  devicesNameRule:
    "只能用小寫字母、數字和短橫線，開頭和結尾是字母或數字，最多 32 個字元。",
  devicesNameTaken: "已經有裝置叫 {name}。",
  devicesFailed: "沒改成：{message}",
  devicesUnnamedHosts:
    "還有 {count} 個舊版 CoTeam 連著，那台更新後才會出現在這裡。",
  devicesNameTitle: "幫這台電腦取個名字",
  devicesNameBody:
    "你和智慧體會用這個名字稱呼這台電腦。之後可以在側欄底部的裝置圖示裡改。",
  devicesNameConfirm: "就用這個",
  devicesNameSkip: "跳過",
  devicesStop: "停止借出",
  devicesStopConfirm:
    "停止 {name} 的所有借出？智慧體在那台電腦上正在跑的會斷開，之後只能在那台電腦上重新借出。",
  devicesStopped:
    "已從別處停止借出。要在那台電腦上重新借出（那台的 CoTeam 是舊版的話要先更新）。",
  devicesInUse: "正在用它的對話：{titles}",
  devicesUntitled: "未命名",
  conversationDeviceWorksOn:
    "這個對話的智慧體在 {name} 上操作。要換，跟它說用哪台。",
  conversationDeviceOffline:
    "{name} 不在線（上次在線：{when}）。在那台電腦的 CoTeam 裡開啟這個工作區，智慧體才能接著用。",
  conversationDeviceLendsNothing:
    "{name} 現在命令列和瀏覽器都沒借出。在那台電腦上開啟借出，智慧體才能接著用。",
  conversationDeviceWorksOnPick:
    "這個對話的智慧體在 {name} 上操作。點一下換一台電腦。",
  conversationDevicePick: "選電腦",
  conversationDevicePickHint: "選這個對話的智慧體用你的哪台電腦。",
  conversationDeviceNeedsPick: "智慧體在等你給這個對話選一台電腦。",
  conversationDevicePickTitle: "這個對話用的電腦",
  conversationDevicePickIntro:
    "智慧體只在你選的這台上跑命令、開網頁，直到你在這裡換一台，或者在對話裡讓它換。",
  conversationDevicePickNone: "不用電腦",
  conversationDevicePickLoading: "正在讀取…",
  conversationDevicePickFailed: "沒選上：{message}",
  conversationDeviceSplitIntro: "命令列和瀏覽器可以選不同的電腦。",
  conversationDeviceNotPicked: "沒選",
  conversationDeviceNotLent: "沒借出",
  conversationDeviceOfflineShort: "不在線",
  conversationDeviceStoppedShort: "已停止",
  conversationDeviceBuiltInBrowser: "內建瀏覽器",
  conversationDevicePartOn: "{name} 的{part}",
  conversationDevicePartIs: "{part}：{name}",
  conversationDevicePartInUse: "{part}：{name}，智能體正在用",
  conversationDevicePartNotPicked: "{part}：沒選電腦",
  conversationDeviceShellWaiting: "智慧體在等你給命令列選一台電腦。",
  conversationDeviceBrowserWaiting: "智慧體在等你給瀏覽器選一台電腦。",
  conversationDeviceShellNotLent:
    "{name} 現在沒借出命令列。在那台電腦上開啟借出，智慧體才能接著用。",
  conversationDeviceBrowserNotLent:
    "{name} 現在沒借出瀏覽器。在那台電腦上開啟借出，智慧體才能接著用。",
  conversationDevicePartOffline:
    "{part}：{name} 不在線（上次在線：{when}）。在那台電腦的 CoTeam 裡開啟這個工作區，智慧體才能接著用。",
  conversationDevicePartStopped:
    "{part}：{name} 的借出已從別處停止。在那台電腦上重新借出，智慧體才能接著用。",
  conversationDeviceSplitPickHint: "點一下給命令列和瀏覽器選電腦。",
  usageChromeOn: "正在用 {name} 上的 Chrome",
  usageChromeHere: "正在用你電腦上的 Chrome",
  usageBrowserOn: "正在用 {name} 上的瀏覽器",
  usageBrowserHere: "正在用你電腦上的瀏覽器",
  usageShellOn: "正在用 {name} 的命令列（閒置的連線最多留 10 分鐘）",
  usageShellHere: "正在用你電腦的命令列（閒置的連線最多留 10 分鐘）",
  modelSwitchPending: "正在切換到 {to}…",
  modelSwitchAfterTurn: "本輪 {from} · 下一則 {to}",
  modelSwitchAfterTurnHint: "這輪回覆繼續用 {from}，下一則訊息起用 {to}",
  modelSwitchApplied: "已切換模型：{from} → {to}（從下一則訊息起）",
  modelSwitchFailed: "切換到 {to} 失敗：{reason}，仍在用 {current}",
  modelSwitchNoAnswer: "智慧體 10 秒內沒有回應",
  modelSwitchAgentError: "智慧體報錯（{detail}）",
  modelSwitchNotAdopted: "智慧體沒有採用",
  modelSwitchNextMark: "下一則起用",
  modelSwitchPendingMark: "正在切換",
  accountDescription: "你在這台伺服器上的 CoTeam 帳戶。",
  accountAdmin: "管理員",
  accountTriggerTitle: "{name} · {host}",
  servers: "伺服器",
  serversDescription: "這個應用程式裡儲存的伺服器，點一台就切過去。",
  serversCurrent: "使用中",
  serversEmpty: "還沒有儲存伺服器。",
  serversAdd: "新增伺服器",
  serversEdit: "編輯 {name}",
  serversRemove: "刪除 {name}",
  serversSwitchTo: "切換到 {name}",
  serversUrl: "位址",
  serversName: "名稱",
  serversNamePlaceholder: "可不填",
  serversSave: "儲存",
  serversCancel: "取消",
  serversRemoveConfirm:
    "刪除「{name}」？只是從這支手機上移除，伺服器本身不受影響。",
  serversRemoveAction: "刪除",
  serversErrorInvalid: "位址不對",
  serversErrorDuplicate: "這台伺服器已經有了",
  serversErrorCurrent: "使用中的伺服器不能刪",
  serversErrorNotFound: "找不到這台伺服器",
  serversErrorFailed: "沒做成：{message}",
  serversSignedIn: "已登入 · {account}",
  serversSignedInNoName: "已登入",
  serversSignedOut: "未登入",
  serversRemembering: "正在記住登入…",
  serversRememberFailed: "沒記住登入：{message}",
  serversRememberRetry: "重試",
  serversForget: "忘記登入",
  serversForgetLabel: "忘記 {name} 的登入",
  serversToken: "存取權杖",
  serversTokenPlaceholder: "可不填，沒有入口網站的伺服器用",
  remoteRelogin: "重新登入",
  remoteReloginExpired:
    "這台裝置在伺服器「{name}」上的登入已失效。點「重新登入」會在瀏覽器裡開啟團隊的登入頁，登入後點「在桌面 app 中開啟」，這個視窗會自己恢復。",
  remoteReloginTokenUnreadable:
    "讀不到這台裝置儲存在系統鑰匙圈裡的「{name}」登入資訊（鑰匙圈提示可能被拒絕了）。點「重新登入」會在瀏覽器裡開啟團隊的登入頁，登入後點「在桌面 app 中開啟」，這個視窗會自己恢復。",
  remoteReloginFailed: "無法開啟瀏覽器：{message}",
  forkFailedUnexplained:
    "分叉沒有成功，原對話沒有改動。可以稍後重試，或從別的回覆分叉。",
  sendForkUnsaved:
    "分叉沒有儲存，這則訊息沒有送出，對話正在重新連線。訊息已放回排隊區。",
}

const CATALOGS: Record<string, Record<CoworkTextKey, string>> = {
  en,
  "zh-CN": zhCN,
  "zh-TW": zhTW,
}

export function coworkText(
  locale: string,
  key: CoworkTextKey,
  values?: Record<string, string>
): string {
  const template = (CATALOGS[locale] ?? en)[key] ?? en[key]
  if (!values) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in values ? values[name] : match
  )
}

export function useCoworkText() {
  const locale = useLocale()
  return useCallback(
    (key: CoworkTextKey, values?: Record<string, string>) =>
      coworkText(locale, key, values),
    [locale]
  )
}

/** 全部键（测试用来扫一遍所有文字）。 */
export function coworkTextKeys(): CoworkTextKey[] {
  return Object.keys(en) as CoworkTextKey[]
}
