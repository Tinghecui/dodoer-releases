# Cline 工具结果图片样本

- 来源：逼真的合成样本。本机没有 Cline（无 `~/.cline`、无 VS Code globalStorage 下的 Cline 目录，也没有安装包源码），所以没有真实记录。依据只有两处：
  1. `parsers/cline.rs` 的注释与现有测试：3.x 会话库的消息是 Anthropic 形状（`text`、`thinking`、`tool_use`、`tool_result`），工具结果放在 `role:"user"` 消息里；`a_tool_result_is_split_off_from_the_message_carrying_it` 给出 tool_result 的形状。
  2. 工具结果里的图片块采用 Anthropic 标准写法 `{type:"image",source:{type:"base64",media_type,data}}`。这一点没有 Cline 3.x 的真实记录或源码佐证，属于推断；旧版（pre-3.x）Cline 的 `api_conversation_history.json` 把工具结果图片作为紧跟 `[tool for …] Result:` 文本块之后的独立 `image` 块，这是依据 Cline 旧版源码的记忆，同样本机未能核实。
- 脱敏：不涉及真实数据；图片为 1x1 PNG（image/png）；路径 `/Users/user/demo`。
- 构造方式：`ClineParser::with_base_dir(T)`，T 为 `base/` 的拷贝（`base/` 即 data 目录，里面有 `sessions/`、`tasks/`、`state/`）。
- 会话一（3.x 会话库）：id `audit-cline-001`，文件 `base/sessions/audit-cline-001/audit-cline-001.json` 与 `.messages.json`。
  - 有图的工具调用：`call_img`（`read_files`），tool_result 的 content 里有 `image` 块。
  - 负例：`call_txt`（`read_files`，纯文本）。
  - 解析器现状：`parse_session_user_parts` 里 ToolResult（cline.rs 约 1319 行）`images: Vec::new()`，`tool_result_output`（约 1199 行）只取 `text` 字段。预计 `call_img` 的 images 为 0 个，output_preview 为 `Image file: logo.png`；`call_txt` 为 0 个。
- 会话二（pre-3.x 旧版任务库）：id `audit-cline-legacy-001`，文件 `base/tasks/audit-cline-legacy-001/api_conversation_history.json`、`base/state/taskHistory.json`。
  - 有图的结果：第三条消息（`[read_file for 'logo.png'] Result:` 文本加独立 `image` 块）。该路径下 ToolResult 的 `tool_use_id` 为 None（`parse_user_message_parts`，约 955 行，`images: Vec::new()`），独立 `image` 块被 `collect_text_parts` 忽略。预计 images 为 0 个；`parse_tool_result_text` 得到空输出，仍生成 ToolResult（output_preview 为 `Some("")`，由代码推断，未跑测试）。
  - 负例：第四条消息（`notes.txt`，output_preview 为 `hello notes`）。
- `parse_content_blocks` 里的 tool_result（约 1170 行，assistant 消息内）同样 `images: Vec::new()`；格式上 assistant 消息不会带工具结果，本样本不覆盖。
- 历史一列结论：未核实（解析器三处构造点都写死空数组、不读 image 块；但 Cline 记录里工具结果带图的形状是推断，没有真实记录）
