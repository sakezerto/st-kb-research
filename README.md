# ST KB Research（知识库优先 · 无楼层纯净联网）

专为 SillyTavern（酒馆）角色扮演与长篇写作设计的极简联网检索扩展：
**知识库优先 → 未命中才联网 → 自动沉淀复用 → 彻底洗掉网址 → 无楼层低 Token 注入。**

## 核心特性

1. **知识库优先（同内容不再重复搜索）**
   - 内置轻量本地知识库（开箱即用，支持查看/手动添加/删除），也支持直接对接 **Hindsight**（`recall` / `retain`）作为语义知识库后端。
   - 搜过的设定、人物、作品资料会自动沉淀入库，下次再聊到直接 **0 额外费用、0 延迟** 秒命中。
2. **极低 Token 消耗**
   - 默认策略为 **「知识库每轮自动查（0 token），联网仅在点亮输入框旁 🔍 或输入 `查：xxx` 时触发」**，日常对话零浪费。
   - 调用原生联网模型代查时，**绝不喂角色卡、世界书或历史楼层**，仅发送当前查询词，单次搜索仅消耗几百 tokens。
   - 注入给主模型的参考资料严格限制在设定字数内（默认 `600` 字，约 350~450 tokens）。
3. **彻底不让网址暴露在正文里**
   - 注入前自动剥离全部 `http(s)://` 链接、域名、Markdown 链接 URL、`[1]` 角标以及末尾「参考来源」段落，并要求主模型当作背景常识自然化用。
4. **隐藏无楼层 + 保护前缀缓存**
   - 通过 SillyTavern `generate_interceptor` + 临时 `IN_CHAT depth 0 (USER, scan=false)` 注入，**不写聊天楼层、不生成工具楼层、不触发世界书绿灯、不破坏前缀 Prompt Cache**，生成完立刻清除；`regenerate` / `swipe` 自动复用内存缓存。

## 安装方式

在 SillyTavern 右上角 **扩展（Extensions）→ 安装扩展（Install extension）** 中填入：

```text
https://github.com/sakezerto/st-kb-research
```

## 快速用法

1. **省心推荐配置**：在扩展设置里选「原生联网模型代查」，填一个支持联网的便宜模型（如中转站的 Gemini Flash 联网版 / Perplexity `sonar` / OpenRouter `:online`）。
2. **或者 0 规划 Token 直连**：选 `Tavily` / `DeepSeek Search` / `Serper`，只填 1 个 API Key。
3. **对接 Hindsight（可选）**：如果你跑了 Hindsight 服务，填上地址（如 `http://127.0.0.1:8888`）和 Bank ID 即可自动优先走 Hindsight 召回与沉淀；留空则自动使用内置本地知识库。
4. **日常使用**：想查某个设定时，点亮输入框旁的 **🔍** 再发送，或者直接发 `查：红魔之里的起源` 即可。
