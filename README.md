# AI-Plugins

用于存放自用 AI 工具插件的仓库。每个插件在 `plugins/` 下有独立的同级目录，源码、配置和资源放在各自的目录里。

## Agent 额度看板

[Agent 额度看板 0.1.3](plugins/agent-quota-dashboard) 可作为本地 Mini App 安装，使用 [MIT 许可证](plugins/agent-quota-dashboard/LICENSE)。

- 看板默认展示 MiniMax、Codex、OpenCode 和 OpenDesign 的订阅额度。可选择其他供应商并拖动排序，刷新时各卡片原地更新。
- 单家额度查询每次最多等待 6 秒。查询超时或临时失败时自动重试一次，期间其他供应商可以先更新。
- Windows 悬浮窗支持调整尺寸、切换浅色或深灰外观、调节透明度，以及缩为一组可拖动的额度圆圈。
- 在悬浮窗的「外观」中可设置最小化时每行显示 1–8 个圆环，默认 4 个，超出的圆环会自动换行。
- 完整看板的「调用明细」逐笔显示 MiniMax Code 本机记录的模型请求，包括会话、输入上下文、窗口上限、缓存命中、输出 Token 和耗时。可按时间、会话和模型筛选，明细数据只在本机读取。
- 精简视图和圆圈显示每个订阅周期最短的一档额度。单击圆圈可恢复看板。

插件运行时读取本机已有的账户配置。MiniMax Code 会在本地预览时生成开发所需的编辑器类型。
OpenCode 的额度接口返回实际用量和重置时间，套餐名称可在 OpenCode Console 查看。

## MiniMax Pet · 潮音

[plugins/minimax-pet](plugins/minimax-pet) 是可直接安装到 MiniMax Code 的完整 Mini App。当前版本 **0.10.1**，内置「潮音 · MiniMax 老师」的 9 种动作和 16 个注视方向。

- [安装说明](plugins/minimax-pet/README.zh-CN.md)
- [PNG 图集](plugins/minimax-pet/miniapp/client/pets/octopus-chao-yin/spritesheet.png)和[完整 pet.json](plugins/minimax-pet/miniapp/client/pets/octopus-chao-yin/pet.json)
