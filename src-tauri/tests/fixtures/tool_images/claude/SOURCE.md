# Claude 工具结果带图样本

- 来源：真实记录脱敏。结构取自本机 `~/.claude/projects/<项目>/<会话>.jsonl` 里一次 `Read` 读取 PNG 的真实记录（user 记录 `message.content[].tool_result.content[]` 内含 `{"type":"image","source":{"type":"base64","media_type":"image/png","data":…}}`，外层 `toolUseResult` 为 `{"type":"image","file":{base64,…}}`）。文本负例按同一信封手写（Bash，`toolUseResult.stdout`）。
- 脱敏：图片数据全部换成 1x1 PNG；路径改为 `/Users/user/demo`；会话、消息、工具 id 改为中性值；去掉 requestId 等无关字段，文本改成短句。
- 会话 id：`audit-claude-001`
- 有图的工具调用：id `toolu_audit_img`，工具 `Read`。记录里该结果带图：是（tool_result 内 image 块）。
- 负例：id `toolu_audit_txt`，工具 `Bash`，结果是纯文本字符串，无图。
- 构造器：`ClaudeParser::with_base_dir(T)`，T 为 `base/` 复制出的临时目录（`base/-Users-user-demo/audit-claude-001.jsonl`）；`get_conversation("audit-claude-001")`。
- 解析器现状：`parsers/claude.rs:3152` 调用 `extract_tool_result_images`（定义在 `claude.rs:4234`），把 tool_result 内的 image 块填入 `ToolResult.images`。同文件另有 `Vec::new()` 的位置（645、1080、2836、2849、3570）是合成的结果块（中断补全、子代理等），不是读取真实结果。
- 预计 `get_conversation` 后：`toolu_audit_img` 的 ToolResult 的 images 个数 = 1（mime image/png，uri 无）；`toolu_audit_txt` 的 images 个数 = 0。
- 历史一列结论：能
