# Block Annotations

在编辑器里为**选中的代码行范围**添加块级注释：左侧装订线色条、小地图标记，并支持行内预览与管理。
**要求：** VS Code / Cursor **≥ 1.85**。
------------------------------------

## 安装

1. **扩展市场**（若已上架）：搜索 **Block Annotations** 安装。
2. **VSIX**：在 [Releases](https://github.com/luccheerse/colorful-block-annotations/releases) 下载 `.vsix`，在扩展视图里选择 **Install from VSIX…**。
3. **源码调试**：克隆仓库后执行 `npm install`、`npm run compile`，用 **F5** 启动扩展开发宿主。

---

## 快速使用

1. 在编辑器中**选中一段代码**。
2. 使用快捷键 **添加注释**（见下表），或右键菜单 **Block Annotations: Add for Selection**。
3. 光标放在某条注释范围内时，可用 **显示 / 切换行内预览** 等命令查看或编辑说明。

---

## 快捷键

| 操作                     | Windows / Linux | macOS         |
| ---------------------- | --------------- | ------------- |
| 为当前选中范围添加块注释           | `Ctrl+Shift+;`  | `Cmd+Shift+;` |
| 在光标处显示注释               | `Ctrl+Shift+'`  | `Cmd+Shift+'` |
| （需在编辑器聚焦且「添加」时已有选中内容。） |                 |               |

---

## 常用命令（命令面板 `Ctrl+Shift+P` / `Cmd+Shift+P`）

- **Block Annotations: Add for Selection** — 为选中范围添加注释
- **Block Annotations: Remove at Cursor** — 在光标处移除
- **Block Annotations: Show at Cursor** — 在光标处显示
- **Block Annotations: List for Active File** — 列出当前文件全部注释
- **Block Annotations: Clear Active File** — 清空当前文件注释
- **Block Annotations: Toggle Inline Preview at Cursor** — 切换行内预览
- **Block Annotations: Edit Block Annotation** — 编辑
- **Block Annotations: Delete Block Annotation** — 删除
- **Block Annotations: Restore Inline Preview for Annotation** — 按 id 恢复行内预览

---

## 行内批注字号（CodeLens）

行里可点的「📝 预览」由编辑器的 **CodeLens** 渲染，字号与普通代码不是同一套 API，只能跟全局的 **Code Lens 字号**走。

1. **本扩展的默认**：在 `package.json` 的 `configurationDefaults` 里将 `editor.codeLensFontSize` 设为 **15**（像素）。若你从未在设置里改过该项，安装本扩展后会比 VS Code 默认（约等于正文字号的 85%）略大。
2. **自己改大小**：打开设置，搜索 **Code Lens Font Size**，或直接在 `settings.json` 里设置 `editor.codeLensFontSize`（数字，单位像素）。你在这里写的值会覆盖扩展提供的默认。
3. **注意**：同一窗口里其它扩展提供的 CodeLens（例如引用次数、测试按钮等）也会共用 `editor.codeLensFontSize`，无法只放大块批注、不动其它 CodeLens。

---

## 开发

```bash
npm install
npm run compile      # 编译
npm run watch        # 监听编译
npm run package      # 打 VSIX（需 Node 18+；本机 Node 较旧时可用 package.json 中的 Docker 脚本）
```

---

## 仓库

<https://github.com/luccheerse/colorful-block-annotations>
