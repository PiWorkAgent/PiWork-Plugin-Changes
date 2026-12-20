# PiWork 插件：变更（`com.pi.changes`）

PiWork 的首方变更插件，顶部下拉切换两种范围：

- **Git 变更**（默认）：工作区里所有未提交的改动，包括未跟踪的新文件。
  本次对话里 AI 改过、尚未处理的文件带「AI」标记，悬停可保留或撤销；
- **AI 变更**：只看智能体在本次对话里尚未保留或撤销的改动（Cursor 式 keep/undo），
  可逐个或全部保留、撤销。不是 Git 仓库的工作区默认落在这里。

顶部是范围、当前分支（可搜索、切换或新建分支）和侧边栏开关。侧边栏和 VS Code 的源代码管理一样：
上面是多行提交信息框（⌘/Ctrl+Enter 执行）和分体按钮——主按钮执行当前选中的操作，▾ 在「提交 / 提交并推送 /
推送 / 拉取 / 同步」之间切换（会记住）；下面是变更文件树，点文件跳到它的差异。提交会暂存全部变更（含未跟踪文件，
遵守 `.gitignore`），并视为保留了 AI 的待审阅改动；推送从不强制，新分支会发布到 `origin` 并建立跟踪；
拉取只做快进（本地和远端各有新提交时拒绝，不会自动合并），同步是先拉取再推送。

提交信息框右上角的 ✨ 用设置里的默认模型生成提交信息：根据当前差异（锁文件、构建产物只列文件名），
并模仿最近 10 次提交的写法（前缀格式、中英文）。生成的内容可以 ⌘Z 撤回。

差异默认展开（较大的文件折叠），带语法高亮（按文件类型懒加载语言）、新旧两栏行号和行内改动词高亮，重命名显示为 R 并注明原文件名；
摘要行可以全部收起/展开。点击文件交给宿主按常规路由打开（编辑器插件会内联显示 AI 改动，逐块保留/撤销），
双击差异中的一行跳到该行；文件行可以用键盘操作（Enter 打开，空格或 ←/→ 折叠）。

界面跟随右栏宽度：窄于 600px 时文件树变成盖在差异上的抽屉，行号合并成一栏；颜色跟随应用主题而不是系统主题。
它也出现在右栏的 `+` 菜单里。

通过协议 15 的宿主契约工作（权限 `workspace.changes`、`workspace.git`、`ai`，插件看不到对话全文）：

- `changes.git` 读取待提交的差异（含未跟踪文件）；
- `changes.pending / keepFile / undoFile` 读取并处理 AI 的待审阅改动；
- `git.status / git.branches / git.log` 读取分支、领先/落后、分支列表与最近的提交标题；
  `git.commit / git.push / git.pull / git.switch`（权限 `workspace.git`）提交、推送、快进拉取与切换分支；
- `ai.complete`（权限 `ai`）生成提交信息；
- `workspace.file.open` 把“打开这个文件”交给宿主，不依赖任何具体的编辑器插件；
- `file.changed` 与 `changes.reviewChanged` 事件让面板自动刷新。

在协议 15 之前，这个面板是代码编辑器插件（`com.pi.editor`）里的一个隐藏面板。
两者的界面和生命周期完全不同，所以拆成了两个插件，可以单独启用、停用和更新。

## 构建

```bash
npm install
npm run build          # dist/backend.mjs + ui/index.html
npm run typecheck
npm test               # 差异解析的单元测试（node --test）
```

## 本地开发（在 PiWork 仓库里）

```bash
git clone https://github.com/PiWorkAgent/PiWork-Plugin-Changes
PI_DEV_PLUGINS=/path/to/PiWork-Plugin-Changes pnpm dev:desktop:plugins
```

dev 根会覆盖用户插件目录里已安装的同 id 插件，改完源码重新 `npm run build` 即可。

## 发布

```bash
# 1. 改 manifest.json 的 version
# 2. 提交并推送 tag v<version>，Actions 自动构建并发布 Release：
git tag v0.1.0 && git push origin v0.1.0
```

Release 资产包含 `<id>-<version>.zip` 与 `index.json`：zip 里只有运行时内容
（manifest、`dist/`、`ui/`），`index.json` 里的 sha256/绝对 URL 供
[PiWork-Registry](https://github.com/PiWorkAgent/PiWork-Registry) 聚合进插件市场。
PiWork 安装包也会内置最新 Release，首次启动时安装到用户插件目录。
