// 和 CoTeam 服务端返回一样形状的 `cowork_team` 样例（#1230 契约）：
// 组、留言、进组提示的编号都是 JSON 数字，会话号 `id`、`owner` 是文字。
// 测试把它们读进来，再原样传回发请求的包装函数，确认发出去的还是同一个数字。
// 账户都是编的：alice（爱丽丝）、bob（鲍勃），组「预发测试组」编号 1。
// `waiting` 的会话分两种：真在等人的带 `awaiting`，做完等人看的不带。`awaiting` 照本仓库
// 对话列表行上发的形状（`reason`、`since`、`via_child`，见 `acp/awaiting.rs` 的
// `ConversationAwaiting` 和 COWORK.md「对话列表行上的『在等你』」），没有 `title`。

export const TEAM_CONTRACT_FIXTURE = {
  status: {
    applicable: true,
    enabled: true,
    me: { name: "bob", label: "鲍勃" },
    leaderOf: [{ id: 1, name: "预发测试组" }],
    portalUrl: "https://portal.example.com",
    capabilities: ["ai_accounts", "project_invites"],
  },
  summary: {
    sharedNew: 1,
    commentUnread: {
      total: 2,
      sessions: [
        {
          owner: "alice",
          ownerLabel: "爱丽丝",
          id: "75",
          title: "修登录",
          mine: false,
          count: 2,
        },
      ],
    },
    groupNotices: [{ id: 3, groupName: "预发测试组", leaders: ["鲍勃"] }],
    // 抢先版 G：分享总开关现在开没开（开着关着都带）。
    sharingEnabled: true,
    // 抢先版 G：邀请我加入的项目，`project` 是项目名（文字），接受、拒绝原样发回。
    projectInvites: [
      {
        project: "web-app",
        owner: "alice",
        ownerLabel: "爱丽丝",
        by: "alice",
        byLabel: "爱丽丝",
        at: "2026-12-15T08:00:00.000Z",
      },
    ],
  },
  // 抢先版 G：「交给我的」，交接文档只给文件名。
  handoffs: [
    {
      project: "web-app",
      owner: "alice",
      ownerLabel: "爱丽丝",
      at: "2026-12-15T09:00:00.000Z",
      sharedBy: null,
      sharedByLabel: null,
      sharedAt: null,
      handoffs: [
        {
          from: "alice",
          fromLabel: "爱丽丝",
          at: "2026-12-15T09:00:00.000Z",
          branch: "main",
          doc: "handoff-alice-bob.md",
          timeline: null,
          forked: 2,
        },
      ],
    },
  ],
  targets: {
    users: [{ name: "bob", label: "鲍勃" }],
    groups: [{ id: 1, name: "预发测试组" }],
  },
  shares: {
    id: "75",
    shares: [
      {
        type: "user",
        name: "bob",
        label: "鲍勃",
        note: "",
        createdAt: "2026-11-23T08:00:00Z",
      },
      {
        type: "group",
        id: 1,
        name: "预发测试组",
        note: "看看",
        createdAt: "2026-11-23T08:01:00Z",
      },
    ],
  },
  comments: {
    isOwner: false,
    ids: [9, 10],
    comments: [
      {
        id: 9,
        seq: 4,
        parentId: null,
        author: "bob",
        authorLabel: "鲍勃",
        former: false,
        body: "这里要再查一下",
        createdAt: "2026-11-23T08:02:00Z",
        mine: false,
        canDelete: false,
        anchor: null,
      },
      {
        id: 10,
        seq: null,
        parentId: 9,
        author: "alice",
        authorLabel: "爱丽丝",
        former: false,
        body: "好的",
        createdAt: "2026-11-23T08:03:00Z",
        mine: true,
        canDelete: true,
        anchor: null,
      },
    ],
  },
  // 会话主人 alice 看自己会话的留言：服务器给每条带上 forwardedAt
  // （转过给智能体的是转交时间，没转过的是 null）。
  ownerComments: {
    isOwner: true,
    ids: [9, 12],
    comments: [
      {
        id: 9,
        seq: 4,
        parentId: null,
        author: "bob",
        authorLabel: "鲍勃",
        former: false,
        body: "这里要再查一下",
        createdAt: "2026-11-23T08:02:00Z",
        mine: false,
        canDelete: true,
        anchor: null,
        forwardedAt: "2026-11-23T08:05:00Z",
      },
      {
        id: 12,
        seq: 5,
        parentId: null,
        author: "bob",
        authorLabel: "鲍勃",
        former: false,
        body: "还有一处",
        createdAt: "2026-11-23T08:06:00Z",
        mine: false,
        canDelete: true,
        anchor: null,
        forwardedAt: null,
      },
    ],
  },
  shared: [
    {
      owner: "alice",
      ownerLabel: "爱丽丝",
      id: "75",
      title: "修登录",
      state: "waiting",
      awaiting: {
        reason: "permission",
        since: "2026-11-23T08:03:30Z",
        via_child: false,
      },
      updatedAt: "2026-11-23T08:04:00Z",
      note: "看看",
      sharedAt: "2026-11-23T08:01:00Z",
      isNew: true,
      summary: null,
      via: [{ type: "user" }, { type: "group", id: 1, name: "预发测试组" }],
    },
    {
      owner: "alice",
      ownerLabel: "爱丽丝",
      id: "76",
      title: "改注册页",
      state: "waiting",
      updatedAt: "2026-11-23T08:05:00Z",
      note: "",
      sharedAt: "2026-11-23T08:01:30Z",
      isNew: false,
      summary: null,
      via: [{ type: "user" }],
    },
  ],
  team: {
    id: 1,
    name: "预发测试组",
    since: "2026-11-23T00:00:00+08:00",
    members: [
      {
        name: "alice",
        label: "爱丽丝",
        running: 0,
        waiting: 2,
        sessions: [
          {
            owner: "alice",
            id: "75",
            title: "修登录",
            state: "waiting",
            awaiting: {
              reason: "permission",
              since: "2026-11-23T08:03:30Z",
              via_child: false,
            },
            updatedAt: "2026-11-23T08:04:00Z",
            summary: null,
          },
          {
            owner: "alice",
            id: "76",
            title: "改注册页",
            state: "waiting",
            updatedAt: "2026-11-23T08:05:00Z",
            summary: null,
          },
        ],
      },
    ],
  },
  // 只读视图 `entries` 的两页：一页真在等批准，一页做完等人看。
  entries: {
    awaiting: {
      agent: {
        owner: "alice",
        ownerLabel: "爱丽丝",
        id: "75",
        title: "修登录",
        state: "waiting",
        awaiting: {
          reason: "permission",
          since: "2026-11-23T08:03:30Z",
          via_child: false,
        },
        updatedAt: "2026-11-23T08:04:00Z",
      },
      entries: [
        {
          seq: 1,
          kind: "user",
          text: "修一下登录",
          ts: "2026-11-23T08:00:00Z",
        },
      ],
      total: 1,
      reason: null,
    },
    review: {
      agent: {
        owner: "alice",
        ownerLabel: "爱丽丝",
        id: "76",
        title: "改注册页",
        state: "waiting",
        updatedAt: "2026-11-23T08:05:00Z",
      },
      entries: [
        {
          seq: 1,
          kind: "user",
          text: "改一下注册页",
          ts: "2026-11-23T08:01:00Z",
        },
      ],
      total: 1,
      reason: null,
    },
  },
} as const
