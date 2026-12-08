# OpenAI Secure MCP Tunnel

一个 Turborepo monorepo：`mcp-tunnel` 将本地 stdio MCP 服务通过 OpenAI Tunnel Client 暴露给工作区。核心工具与可选扩展均以 workspace package 提供，未来可新增独立的 `apps/mcp-*` 组合应用。

ChatGPT plugin 通过 MCP `tools/list` 获取返回契约：`read`、`write`、`edit`、`bash`、`read_many`、`edit_many`、`read_image` 和 `notify` 声明各自业务对象的 `outputSchema`，成功结果在 `structuredContent` 中提供匹配的字段。图片 schema 描述元数据，图片本身通过 `content` 传输。`carry_step` 直接通过 `content` 返回对应的认知阶段指引。失败使用 `isError: true` 和错误文本，无需伪造成功对象。

## 架构

```text
apps/mcp-tunnel                   当前 Tunnel 专用 MCP 应用和运行脚本
packages/mcp-tool-runtime         通用 tool 注册、配置与结果协议
packages/mcp-tools-core           read / write / edit / bash
packages/mcp-tools-extra          read_image / read_many / edit_many / notify
packages/mcp-image-adapter        图片读取和 sharp 转码（按需加载）
packages/pi-adapter               工作区文件、编辑、命令和路径安全适配
```

开发环境通过 `pnpm stub`（也在 `postinstall` 中执行）使用 `unbuild --stub`，不需要在每次修改 package 后手动 build。

## 当前 Tunnel 应用配置

所有运行时文件位于 `apps/mcp-tunnel/`：`.env.local`、Tunnel Client 二进制、日志和 `dist-tunnel-client/`。创建该 app 的 `.env.local`：

```dotenv
CONTROL_PLANE_TUNNEL_ID=tunnel_...
CONTROL_PLANE_API_KEY=sk-...
# 可选；相对路径以 apps/mcp-tunnel 为基准
TUNNEL_CLIENT_PATH=./tunnel-client.exe
MCP_WORKSPACE_ROOT=.
# 可选；逗号分隔的动态目录/glob 授权规则，主 root 自动包含
MCP_WORKSPACE_ALLOWED=../shared/*,D:/Workspace/game-dev/*
# 未配置时只启用 core；配置时仅启用列出的工具
TOOLS_ENABLED=read,write,edit,bash,read_image,read_many,edit_many,notify
# 可选；启用 Carry 分步认知与共用记忆入口
CARRY_ENABLED=true
# 本地开发时可指定 ai-toolkit 仓库根目录
# CARRY_SOURCE_ROOT=D:/Workspace/ai-projects/ai-toolkit
```

https://platform.openai.com/settings/organization/tunnels
这里创建tunnel -> CONTROL_PLANE_TUNNEL_ID

https://platform.openai.com/settings/organization/api-keys
这里创建 api-key -> CONTROL_PLANE_API_KEY

https://chatgpt.com/plugins
本地启动后在这里添加plugins

`TOOLS_ENABLED` 未配置时只启用 `read`、`write`、`edit`、`bash`。配置为空时不暴露 tool；配置非空时仅暴露列出的 tool。扩展代码通过动态 import 加载，`read_image` 及其 `sharp` 依赖仅在显式启用时加载。

`CARRY_ENABLED=true` 启用 Carry 分步认知。默认关闭；启用时须保留 `bash`，以运行本机已安装的 `carry-memory` CLI 和读取记忆文件。旧版 `BRAIN_ENABLED=true` 应改为 `CARRY_ENABLED=true`，移除旧 `BRAIN_ACCESS` 和 `BRAIN_SOURCE_ROOT`。新服务不注册 Brain 工具，也不打开旧 Brain 记忆库。

MCP 初始化时发送 Tunnel 宿主引导和 ai-toolkit 原版 C1、memory-read 正文。模型依次通过 `carry_step` 的 `stage: "c2"`、`"c3"`、`"c4"` 取得后续指引；不提交思考正文，不需要 turn ID，服务不保存认知阶段状态。当前宿主按同一对话完成四轮，并按共享提示词规定的自行检视方式处理无法委派的情况。初始化指引是否持续提供给模型取决于 MCP 客户端；更新后应刷新 ChatGPT 工具定义并开启新会话。

记忆根遵循 `CARRY_BRAIN_ROOT`（默认 `~/.carry-brain`）。按实际委托选择项目：`carry-memory paths --workspace "<实际项目绝对路径>"`，无明确项目时用 `carry-memory paths --no-project`。提交长期记忆按共享 `carry-remember` Skill 使用 `carry-memory explicit` 或 `note`，附对应项目范围及 `--host chatgpt`。CLI 接收回执仅代表已入队；`carry-memory status <submission-id> --json` 可查询实际维护状态。记忆维护由独立 [carry-memory-service](.carry-source/code/carry-memory-service/README.md) 承担，Tunnel 不启动模型、不持有维护队列。启用前确认同一记忆根只有一个维护服务拥有者。没有运行维护服务时，CLI 提交仍可持久排队，但不能视为已保存。

`MCP_WORKSPACE_ROOT` 是单一主工作区，决定相对路径和 bash 的初始目录。`MCP_WORKSPACE_ALLOWED` 是逗号分隔的动态目录/glob 授权规则，例如 `D:/Workspace/ai-projects/*,C:/Users/Maple/.codex-cc`；规则在每次请求时重新匹配，新建目录无需重启 Tunnel。主工作区自动包含在授权范围内。

`read_image` 支持 PNG、JPEG、GIF、WebP；相对路径受 workspace 边界约束，绝对路径保留读取本机图片的兼容行为。大图会自动缩放/转 WebP。`edit_many` 按顺序执行，非原子操作。

## 启动与部署

```powershell
pnpm start:mcp-tunnel
pnpm start:mcp-tunnel:pm2
pnpm stop:mcp-tunnel:pm2
pnpm build:mcp-tunnel
```

第一条命令前台启动 Tunnel。第二条命令使用全局安装的 PM2 托管该 app；第三条命令停止并移除其 PM2 记录；请先执行 `npm install --global pm2`。PM2 不属于项目依赖，也不被打入独立包。在 Windows 上，PM2 托管的 Tunnel Client 会隐藏其常驻控制台窗口；前台启动仍保留可见输出。

PM2 启动脚本会自动安装并配置 `pm2-logrotate`：日志每天轮转，单文件超过 10 MB 时轮转，保留最近 7 个轮转文件并压缩旧文件。因此日志最多保留约一周；首次使用 PM2 启动需要能访问 npm registry。

独立包生成在 `apps/mcp-tunnel/dist-tunnel-client/`，其中不包含 `.env.local`、Tunnel Client 二进制或 `node_modules`。将凭据和二进制放入该目录后，运行 `node start-cli.js`；若要运行 `node start-pm2.js`，宿主机同样需要全局 PM2。

使用独立包且在 `TOOLS_ENABLED` 中启用了 `read_image` 时，在目标机器的 `dist-tunnel-client` 父目录安装 sharp。当前锁定版本为 0.35.3，可在该父目录运行 `npm install --save-exact --include=optional sharp@0.35.3`。安装后再启动独立包。sharp 随目标平台选择原生依赖。

macOS launchd 是可选兼容层：

```bash
pnpm --filter @workspace/mcp-tunnel install:macos-launchd
```

它只在登录时调用 PM2 驱动脚本，实际常驻与重启由 PM2 管理。

## 开发与验证

首次使用先初始化 Carry。脚本读取 `apps/mcp-tunnel/.env.local` 或环境变量中的 `CARRY_SOURCE_ROOT`。未配置时使用 `vendor/ai-toolkit` 子模块，跟进其配置分支；本地联调可选择已有 Carry 资源的 ai-toolkit 仓库根目录：

```powershell
# 默认使用 submodule
pnpm init:carry

# 本地联调时先在 apps/mcp-tunnel/.env.local 中配置：
# CARRY_SOURCE_ROOT=D:/Workspace/ai-projects/ai-toolkit
pnpm init:carry
```

初始化验证共享提示词文件，建立本机 `.carry-source` 链接并安装 Tunnel workspace 依赖；不会修改 ai-toolkit 的代码或提示词。独立部署包将这些共享文件原样复制到 `assets/carry/`。开发或部署运行需要另行安装当前版 `carry-memory` CLI，并确保 `bash` 工具能在 PATH 找到它。共用记忆服务的配置及启动见上述服务 README。需要覆盖资源目录时可设置 `CARRY_SKILLS_ROOT` 为含 `carry-cognition` 与 `carry-remember` 的绝对目录。

```powershell
pnpm stub
pnpm check
pnpm build
pnpm test
```

请勿提交 app 内的 `.env.local`、Tunnel 凭据或二进制文件。
