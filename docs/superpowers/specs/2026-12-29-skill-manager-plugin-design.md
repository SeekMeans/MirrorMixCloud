# Skill 管理插件

## 目的

在插件市场加一个“Skill 管理”：给 Claude、Codex、Cursor、Antigravity 装 skill，查看和删除已有的，并自带一批挑选过的开源 skill。工作流的 AI 节点能选到的 skill 就是这里装的。

## 界面

- **精选**：随程序带的开源 skill，按用途分组。每个 skill 后面是各工具的按钮：没装（＋）、已装（✓）、同名但内容不同（换成这个版本，先确认）。整组可以一起装。
- **已安装**：按工具列出，分成自己装的、插件带来的、Claude 账号的、工具自带的。只有自己装的能删除、能装到别的工具。
- **从 GitHub 安装**：填仓库或文件夹地址，列出里面的 skill（文件数、大小、有几个程序），勾选后安装。

## 决定

- 精选的 skill 放在仓库的 `skills-library/`，安装时不联网：国内访问 GitHub 经常中断。每个都固定在 `library.json` 写明的提交上，带着许可证。
- 只收 MIT 和 Apache-2.0 的。Anthropic 的 docx、pdf、pptx、xlsx 不是开源许可，不能随程序分发；Claude 账号本来就带这几个。
- 从 GitHub 安装不用 `git clone`：断一次就要从头来。改为先取文件清单，再逐个下载，失败时换 jsDelivr 重试；每个文件都按清单里的 git 哈希校验，镜像给错内容也装不进去。
- 安装时先复制到旁边的临时文件夹再改名，工具不会读到半个 skill。安装过程不运行任何程序。
- 替换和删除都是移到回收站。是链接的只去掉链接。
- 只有这台电脑的主人能用（`/api/skills` 在 `memberRefused` 里）：skill 是所有人共用的 AI 工具的。

## 接口

`GET /api/skills`、`GET /api/skills/content`、`POST /api/skills/find`、`POST /api/skills/install`、`POST /api/skills/remove`。数据结构在 `src/shared/skills.ts`。

## 不做的

- 不自动更新：skill 会改变 AI 的行为，换版本由人决定。
- DeepSeek Harness 没有 skill 文件夹，不列出。
