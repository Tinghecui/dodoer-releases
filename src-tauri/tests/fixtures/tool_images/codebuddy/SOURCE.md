# CodeBuddy 工具结果带图样本

- 来源：逼真的合成样本。本机 `~/.codebuddy` 只有 `skills/`，没有任何会话记录，无法取真实记录。
- 依据：记录外形（`message` / `function_call` / `function_call_result`、毫秒时间戳、`callId`、`output:{type,...}`）照搬解析器自带测试（`parsers/codebuddy.rs` 约 1485-1500 行）与其文档注释；CodeBuddy 记录是 OpenAI Agents SDK 的 items 形状。带图那条的 `output` 写成 `{"type":"image","data":<base64>,"mediaType":"image/png"}`，这是按 Agents SDK 的 image 工具输出形状推断的，未见 CodeBuddy 自身源码或真实记录证实，所以“记录里是否真带图”未核实。
- 脱敏/替换：图片数据换成 1x1 PNG；路径统一为 `/Users/user/demo`；无用户名、邮箱、令牌。
- 目录：`base/projects/Users-user-demo/audit-codebuddy-001.jsonl`。解析器用 `CodeBuddyParser::with_base_dir(<T>/projects)`（把 `base/` 拷到 T）。blob 库在 `<T>/blobs`，本样本不需要。
- 会话 id：`audit-codebuddy-001`
- 有图的工具调用：id `call_img_1`，工具名 `Read`（`output.type == "image"`）。反例（纯文本）：`call_txt_1`，工具名 `Read`。
- 解析器现状：`function_call_result` 一律构造 `ContentBlock::ToolResult { images: Vec::new(), .. }`（`parsers/codebuddy.rs:382`）；`tool_output_preview`（约 912 行）只认 `output.text` 与 `providerData.toolResult.content`，图片输出不会被读出（预览为 None）。只有用户提示里的 `image_blob_ref` 会读图（`prompt_images`，约 80 行）。
- 预计 `get_conversation` 后：`call_img_1` 的 ToolResult.images = 0；`call_txt_1` = 0。
- 历史一列结论：未核实（记录格式未经真实数据证实；解析器现状不读工具图）
