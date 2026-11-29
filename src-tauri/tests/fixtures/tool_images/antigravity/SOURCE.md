# Antigravity 工具结果带图样本

- 来源：逼真的合成样本，结构照本机真实记录（`~/.gemini/antigravity-cli/conversations/<id>.db` 里 `steps.step_payload` 的 protobuf）复刻，用脚本手工编码。
- 依据：本机有 7 条 `view_file` 看 PNG/JPEG 的真实步骤（另有多条 mp4）。这类步骤的顶层只有 Step 第 140 号字段，没有 `view_file`（14）等专用分支；140 内：`2/1` 文字说明，`2/4` 是 `{1: mime, 2: 空, 5: 本地文件路径}`，`2/6` 是 `Any(gemini_coder.Step)` 里再复述一遍。
- 关键事实：真实记录里图片字节没有内嵌，字段 2（数据）为空，只留 mime 和指向 `~/.gemini/antigravity-cli/brain/<会话>/.tempmediaStorage/` 下临时文件的路径（本机核实该文件存在）。用户输入里的图片（Step 19 号字段）才内嵌 PNG 字节，但那不是工具结果。
- 脱敏：会话 id、调用 id、路径、时间、文字全部换成中性值；路径写 `/Users/user/demo`；因为字节不在记录里，样本中没有图片数据，也没有用到 1x1 PNG（路径指向的文件不随样本提供）。
- 文件：`audit-agy-001.sql` 建表 `steps(idx, step_payload)` 并插入 5 步（用 `X'hex'` 写 protobuf）；`base/audit-agy-001.meta` 是 cwd 边车。
- 用法：把 `base/` 复制到临时目录 T，在 T 下新建 `audit-agy-001.db` 并对它 `execute_batch(audit-agy-001.sql)`；再 `AntigravityParser::with_base_dir(T)`（T 即 `conversations/` 目录，对应 `tests/antigravity_trajectory.rs` 的用法），`get_conversation("audit-agy-001")`。
- 会话 id：`audit-agy-001`。
- 步骤：0 用户提问；1 助手宣布两个调用；2 `view_file`（`call_img_001`）看图，只有 140 号分支；3 `run_command`（`call_run_001`）纯文本输出 `hello`（对照）；4 助手收尾。
- 记录是否带图：`call_img_001` 的记录里有图片引用（mime `image/png` + 本地路径），没有图片字节。
- 解析器现状：`Step` 子集没有 140 号字段（`parsers/antigravity.rs:488` 起的 `Step` 定义）；没有识别主体的工具步骤走“结算空结果”分支，写出 `output_preview: None`、`images: Vec::new()`（`parsers/antigravity.rs:1308-1314`）；识别主体的分支同样写死 `images: Vec::new()`（`:1325-1331`）。
- 预计现状：`call_img_001` 的 ToolResult 为空结果、`images` 0 个；`call_run_001` 的 ToolResult 输出含 `hello`、`images` 0 个。
- 历史一列结论：不能（真实记录只留图片文件路径引用，字节不在库里，且文件在 `.tempmediaStorage` 临时目录可能被清理；解析器把这一步整个丢弃）
