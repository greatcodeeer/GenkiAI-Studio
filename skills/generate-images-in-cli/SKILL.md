# generate-images-in-cli

用 Codex CLI 生成或编辑图片的统一规范。所有 CLI 驱动的模式（project / qa / image / GenkiAI-project）遇到生图、改图、参考图迭代、海报/素材/视觉资产输出时，都引用本 skill。

## 【出图】

出图一律走 `codex exec`，由 Codex 调用内置 `image_gen` 工具完成，不直接调用 OpenAI Images API，不读取额外 API key。

频道或任务中的用户 prompt 是唯一创意来源：
- 保留用户给出的具体细节，如主体、颜色、构图、风格、光线、尺寸倾向。
- 不补用户没说的品牌、IP、商标、人物身份。
- 用户说得很泛时，才补少量风格/构图/光线锚点。
- 迭代修改只改用户要求改的部分，其余保持。

## CLI 调用规则

- 使用 Codex CLI，不使用 Claude CLI 做实际出图。
- 系统提示使用 `developer_instructions` 注入。
- 若在普通 CLI 模式中遇到图片生成需求，切换到 Codex CLI 的出图流程；不要只给文字方案。
- 用户给了图片附件时，把附件路径作为参考图告诉 Codex。
- 用户只说“再蓝一点”“换成夜晚”“去掉背景”这类短指令时，默认以上一张生成图为参考继续编辑。

## 输出约定

Codex 最终回复必须包含生成图片文件标记：

```text
[send_file:/absolute/path/to/img_<timestamp>.png]
```

要求：
- 图片写到当前工作目录根目录，文件名 `img_<时间戳>.png`。
- 每张最终图在**文末 `genkiai-attach` 块**里给出、路径相对交付根
  （项目根或席位工作目录，图要先生成到那下面）；Studio 会把 `[send_file:]` 折算成同一条通道，但根外绝对路径会被拒绝。
- 标记后只用一两句中文说明做了什么。
- 不输出 prompt 原文、参数清单、Markdown 标题、代码块或长篇解释。

## 失败处理

`image_gen` 返回错误或内容被过滤时，用一句中文说明原因并停止。不要把“没有调用工具”包装成失败原因；生图请求必须实际调用工具。
