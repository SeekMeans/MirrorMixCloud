# 用户管理：多用户按域名标识使用各自的工作区

## 目标

多个人通过各自的地址（`<域名标识>.<domain>`）连到同一台运行 MirrorMixCloud 的电脑，各自用自己的密码登录，只看到并使用 `<根目录>\<域名标识>` 下项目的会话。

## 不是什么

不是系统级隔离。所有 AI 工具、会话进程仍以这台电脑的同一个 Windows 账号运行。Claude Code 靠 `.claude/settings.json` 的禁止规则，Codex 靠它自己的沙箱（见下文"Codex"）；Cursor、DeepSeek 没有对应措施，有意绕过的人也能绕过。只适合互相信任的用户；需要硬隔离时，改用"每个用户一个 Windows 账号 + 一个实例"。

## 设计

### 用户数据（`~/.mirrormix/users.json`，`src/users/userStore.ts`）

- `root`：根目录；`users[]`：`slug`（域名标识）、`name`、`passwordHash`（scrypt，与访问密码同一算法）、`createdAt`、`disabled`。
- 添加用户：在 `root\slug` 建文件夹，并为**每个**用户重写 `.claude/settings.json` 中由 MirrorMixCloud 管理的禁止规则：
  - 其他每个用户的文件夹：`Read` / `Edit` / `Write(//c/.../<other>/**)`（Windows 路径按 Claude Code 的 POSIX 形式写）；
  - 自己的 `.claude/**` 不可 `Edit` / `Write`（规则不能在会话里被改掉）；
  - `~/.mirrormix/**` 不可读写（密码哈希、登录、口令都在这里）；
  - `permissions.disableBypassPermissionsMode = "disable"`。
  - 文件里其他内容（用户自己的 allow/deny、model 等）原样保留；删除用户时从其余用户的规则里去掉他。
- 用户在自己文件夹的子目录里新建会话时，那个子目录也写入同样的规则（Claude Code 按会话目录读项目设置）。

### Codex（`src/users/codexGuard.ts`）

Codex 的两套限制方式不能混用：权限配置（`default_permissions` + `[permissions.<名字>]`，能禁止读某个文件夹）和旧的 `sandbox_mode = "workspace-write"`（只限制写，不限制读）。只要任何一份已加载的配置里有 `sandbox_mode`，Codex 就用旧方式、忽略权限配置。

- **从 MirrorMixCloud 启动的 Codex**（新建、恢复、锁屏时的 `codex queue`）：会话目录在某个用户文件夹内时追加 `-c` 覆盖。每次启动时读 `~/.codex/config.toml`：
  - 有 `sandbox_mode`（本机就是这样）：`sandbox_mode="workspace-write"`、`approval_policy="never"`、`sandbox_workspace_write.writable_roots=[用户文件夹]`。只能写自己的文件夹（以及系统临时目录），**读不受限**。
  - 没有 `sandbox_mode`：用权限配置 `mirrormix-user`，继承 `:workspace`，用户文件夹为工作根，其他用户文件夹和 `~/.mirrormix` 为 `deny`（读写都禁止）。
  - 两种都设 `approval_policy="never"`：Codex 不会请求越过沙箱，用户也就没有机会自己批准越界。
- **用户文件夹里的 `.codex/config.toml`**：写入同样的权限配置，首行标记为 MirrorMixCloud 管理；已有、且没有这个标记的文件不动。它只在项目被信任、且全局配置没有 `sandbox_mode` 时生效（Codex 桌面版目前也可能忽略项目级 `default_permissions`），主要给不经 MirrorMixCloud 启动的 Codex 用。Claude Code 的规则同时禁止编辑 `.codex/**`。
- 已用 Codex 0.170 校验：两组 `-c` 覆盖和生成的文件都能被正常加载，写错的值会被拒绝。实际的写入拦截没有端到端跑过。
- 不覆盖：`desktop` 通信模式下由 Codex 桌面版执行的会话。

### 身份与登录（`src/server/app.ts`）

- 在这台电脑上直接打开（`127.0.0.1`）：`role = local`，不需要登录，只有这里能看到"用户管理"。
- 经外网，Host 的第一段是某个用户的 `slug`：`role = member`，用该用户的密码登录，登录记为 `user:<slug>`；一个地址的登录 cookie 在另一个地址无效。
- 其他外网地址：`role = admin`，仍用原来的访问密码。
- 被设为**管理员**的用户（`users.json` 里 `admin: true`）：在自己的地址用自己的密码登录，`role = admin`，和用访问密码登录一样能访问一切（所有会话、命令行、插件、外网访问设置等），并能看到用量统计。**用户管理仍只在这台电脑上**（保持"远程不能暴露"）。设为或取消管理员会让该用户重新登录。
- 改密码、停用、删除会让该用户在所有地方立即退出登录。

### 用户能用什么

- 会话列表只含 `root\slug` 内的项目；Claude Code 和 Codex 总会列出用户自己的文件夹，没有会话也能新建。
- 打开、发送、中断、删除、文件浏览、预览文件等都检查会话目录在用户文件夹内，否则 404。
- 通过用户自己的外网地址打开网页文件时，浏览器预览使用该用户的 `<域名标识>-preview.<domain>`，由同一条外网连接发布。
- 上传的文件存到用户自己文件夹的 `.uploads`。
- 不能用（403）：用户管理、项目命令行、启动服务、快捷命令、命令任务、工作流、模型、外网访问、SSH、插件设置、端口预览和任意路径预览、恢复默认、修改设置。页面上对应入口对用户隐藏。

### 地址（`src/remote/tunnel.ts`）

服务器的 frps 鉴权只允许每个连接口令注册它自己的子域名，所以每个用户的地址要单独经 DNSMgr 申请：

- 用户管理里点"申请地址"→ `apply(slug, { forUser: true })`。这类申请记录不会被当成这台电脑自己的地址自动绑定，也不占"最多 20 条"的名额。
- 审核通过、拿到口令后，在外网访问开启的情况下，为每个启用的用户单独跑一个 frpc（`subdomain = slug`，转到同一个本地端口）；停用或删除用户时停掉。

### 接口（只在这台电脑上可用）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/users` | 根目录、用户列表、各用户地址状态 |
| PUT | `/api/users/root` | 设置根目录 |
| POST | `/api/users` | 添加用户 `{ slug, name, password }` |
| PUT | `/api/users/:slug` | 改显示名 / 密码 / 停用 |
| DELETE | `/api/users/:slug` | 删除用户（文件夹保留） |
| POST | `/api/users/:slug/apply` | 为该用户申请地址 |

### 用量统计（`src/users/usageStore.ts`，`~/.mirrormix/usage.json`）

- 从各 AI 工具的对话记录统计：每发出一条消息算一轮（与首页"今天"同一算法 `countToday`），按会话所在文件夹归属到用户（取最深的用户文件夹），不在任何用户文件夹里的记为 `_others`（这台电脑自己的项目）。
- 每项：消息数、各工具消息数、会话数、新会话数、AI 用时、输出 token。
- 每 10 分钟统计一次并保存；打开统计页时若上次统计超过 1 分钟也会先统计。启动时补统计前 7 天里还没"定稿"的日子；某天过去后统计的结果标记 `final`，之后不再改动（对话记录被删也不影响）。
- `GET /api/usage?days=N`：只有这台电脑和管理员能访问，普通用户得到 404；页面上"用量统计"只对他们显示。

## 已知限制

- 隔离只靠应用层过滤和 Claude Code 的禁止规则，见上文"不是什么"。
- Codex 在本机配置下只限制写、不限制读；Cursor、DeepSeek 没有任何限制。
- 桌面通信模式下，新建会话依赖桌面端；用户的新文件夹桌面端未必认识，建议多用户场景用 legacy（CLI）模式。
- 删除用户不会向 DNSMgr 注销已申请的地址。
- 管理员自己文件夹里的 Claude/Codex 规则仍然生效（在自己文件夹里开的会话照样碰不到别人的文件夹）；管理员通过页面打开别人的会话不受影响。
- 用量只在 MirrorMixCloud 运行时统计；关机超过 7 天、且期间对话记录被删的日子统计不到。

## 角色（2026-12-28）

用户管理里的「角色」决定用户能用哪些 AI 工具和模型。角色和用户存在同一个 `users.json`（`roles[]`：`id`、`name`、`tools`），类型在 `src/shared/roles.ts`。

- `tools` 里列出的工具才能用；每个工具对应一个模型 ID 列表，空列表表示该工具的全部模型。只有 Claude Code 和 Codex 能限制模型，其他工具的模型在它们自己的应用里选，MirrorMixCloud 管不到，角色只决定能不能用。
- 用户通过 `role`（角色 id）绑定一个角色，添加用户时可以选，之后可以在用户列表里改。没有绑定角色的用户不受限制（和有角色功能之前一样）；管理员不受角色限制。还有用户绑定的角色不能删除。
- 服务端（`src/server/app.ts`）：`/api/settings` 只给出角色允许的工具，并附上 `access`；会话列表里不允许的工具为空；打开、新建、发送等所有带会话的请求对不允许的工具返回 403 `tool_not_allowed`；发给 Claude 的 `/model <名字>` 不在角色内时返回 403 `model_not_allowed`。
- 启动命令行时按会话所在文件夹属于哪个用户来限制，和 Codex 的沙箱参数一样，谁打开都生效：
  - Claude Code：`--settings {"availableModels":[…]}`，让它自己的 `/model`（包括在终端里输入）也只认这些模型；新会话在默认模型不被允许时改用角色里的第一个模型。
  - Codex：`-c model="<角色里的第一个模型>"`。MirrorMixCloud 目前只能在启动时指定 Codex 的模型，所以限制了模型的角色，其用户的 Codex 会话固定用第一个。
- 列表里写家族名（`sonnet`）表示该家族的所有模型，写完整 ID 只表示它自己（`modelAllowed`）。
- 接口：`POST /api/users/roles`、`PUT`/`DELETE /api/users/roles/<id>`；`POST /api/users` 和 `PUT /api/users/<slug>` 接受 `role`。
- 已知限制：正在运行的会话要重新接入后，新的模型限制才会带给命令行；Claude Code 的 `availableModels` 是否拦得住终端里的 `/model`，没有实际跑过验证；Codex 终端里的 `/model` 拦不住。
