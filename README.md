# Tianji for Dopame OS

将开源一体化可观测性平台 [Tianji](https://github.com/msgbyte/tianji)（网站访问统计、HTTP 监控、自定义脚本监控、状态页、告警通知）完整迁移并打包为 Dopame OS 1.2.3 独立桌面应用。随包内置 PostgreSQL 16.4.0，使用 Bun 兼容沙箱替代 `isolated-vm`，并在应用内提供可控 HTTP 测试接口、网站访问测试页与本地 Webhook 告警接收器，开箱即用。

## 原项目
- 地址：https://github.com/msgbyte/tianji
- 版本：`v2.2.0`（commit `c59b1e9993763521f9b0e2b9fa3a8117dbd466e9`，通过 `upstream/` git submodule 固定）
- 许可证：Apache-2.0（完整许可证见仓库根目录 `LICENSE` 与 `NOTICE`）

## 改了什么
所有对上游源码的修改均以单职责补丁形式存放在 `patches/`，构建时自动应用到 `upstream/` 副本中，不直接修改 `upstream/` 源码树：

1. **用 Bun 兼容的 `node:vm` 沙箱替代 `isolated-vm` 并移除 `@swc/core`**（对应 `patches/0001-bun-compatible-vm-sandbox.patch`）
   - 原项目自定义脚本监控（`provider/custom.ts`、`monitor.testCustomScript`）与 Function Worker 依赖基于 V8 C++ 接口的原生模块 `isolated-vm`，在 Bun 运行时下无法加载；`devDependencies` 中亦残留已注释未使用的 `@swc/core`。
   - 补丁从 `src/server/package.json` 移除 `isolated-vm` 与 `@swc/core`，在 `src/server/utils/vm/{index,sandbox,module}.ts` 中改用 Bun 原生支持的 `node:vm` 独立 Realm（`codeGeneration: { strings: false, wasm: false }`）实现沙箱隔离，保留同步与异步超时控制、受控 `request()` HTTP 桥接（含 SSRF 校验）、`console.{log,warn,error}` 安全序列化采集、原型链访问屏蔽以及 Worker 模块加载能力。
   - 注：原项目 `v2.2.0` 源码中已不含 `zeromq` 依赖。
2. **Dopame OS 后端运行兼容修复**（对应 `patches/0002-dopame-server-runtime-compat.patch`）
   - `src/server/model/monitor/provider/http.ts`：HTTP 探测耗时使用 `Math.max(1, Math.round(res.timings.total))`，避免探测本地高速测试接口（`< 0.5ms`）返回 `0` 而被 `MonitorRunner`（将 `0` 视为跳过）静默丢弃。
   - `src/server/main.ts`：支持 `DISABLE_UDP_SERVER=1` 跳过 UDP 端口绑定，避免 Dopame OS 沙箱禁止 UDP 监听产生 `EACCES` 日志干扰。
   - `src/server/utils/detect.ts`：在未携带 `GeoLite2-City.mmdb` 时安全跳过 GeoIP 查询，避免访问统计请求抛出 `ENOENT`。
   - `src/server/app.ts`：通过 `TIANJI_PUBLIC_DIR` 显式定位前端静态资源目录，不依赖 `process.cwd()`。
3. **Dopame OS 网页兼容性与无障碍语义增强**（对应 `patches/0003-dopame-web-compat-and-a11y.patch`）
   - 移除状态页预览按钮的 `target="_blank"`，确保在 Dopame OS 窗口内直接跳转打开 `/status/<slug>`；将退出登录（`src/client/api/authjs/useAuth.ts`）与会话过期跳转（`src/client/api/request.ts`）的 `window.location.href = '/login'` 改为 SPA 软路由（`useNavigate` / `history.pushState`），避免触发 Dopame OS 顶层整页跳转异常。
   - 为登录页、注册页、主布局导航/工具栏/资源列表/主内容区及状态页操作按钮补充 `role`、`aria-label` 与 `<main>` 语义标签，方便系统总管识别与操作。
4. **Dopame 适配层与随包服务编排**（`server.ts`、`adapter/*`、`public/acde-actions-bridge.js`、`scripts/*`）
   - 构建期自动下载并打包 PostgreSQL 16.4.0 Linux x86_64 二进制及 15 个非 glibc 共享库，编译 Tianji `@tianji/shared`、`tracker.js`、Vite React 前端、TypeScript 后端及含 `debian-openssl-3.0.x`/`debian-openssl-1.1.x` 引擎的 `@prisma/client`，并将前端 ES 模块静态资源同步至 `public/`（供 `.acde/web/` 本地加载，满足 `libacde` 要求）。
   - 启动期自动解压运行包至 `$XDG_CACHE_HOME/runtime/`、初始化 PostgreSQL 数据目录、离线执行 104 项 Prisma 数据库迁移、启动 Tianji 服务与内置本地 HTTP 测试接口/Webhook 告警接收器，就绪后以软挂载方式进入 Tianji SPA 并注入 `acde:actions` 桥接脚本与底部可折叠 Dopame 本地实验工具栏。

## 服务
- **随包带的**：
  - **PostgreSQL 16.4.0**（Linux x86_64 二进制，来自 `theseus-rs/postgresql-binaries`，Maven `embedded-postgres` 为自动回退源；构建期自动通过 `ldd` 收集并打包 `libssl.so.3`、`libcrypto.so.3`、`libxml2.so.2`、`libicu*.so`、`krb5`、`zstd`/`lz4`/`lzma` 等 15 个非 glibc 共享库，适配 Dopame OS OpenSSL 4 / ICU 78 环境）：纯 `AF_UNIX` 模式运行（`listen_addresses=`，零宿主 TCP 端口监听），套接字目录为 `/run/acde/tj-<hash>`（若路径超长则自动回退 `/tmp/tj-<hash>`），数据持久化在 `~/.local/share/acde/storage/app-tianji/data/postgres`（或 `$ACDE_APP_DATA/data/postgres`）。
  - **Tianji 2.2.0 后端服务**：直接运行于 Dopame OS 自带的 Bun 运行时（无需额外打包 Node.js），启动时自动分配 `127.0.0.1` 空闲回环端口并由 `server.ts`（经 `acde-listen.js` 映射至 `$ACDE_APP_SOCKETS/3000.sock`）统一反代 HTTP 与 Socket.IO WebSocket。
  - **内置可控 HTTP 测试接口与本地 Webhook 告警接收器**：运行于 `127.0.0.1` 动态分配的回环端口（`/health` 供 HTTP/自定义脚本监控探测，`/webhook` 接收 Tianji Webhook 告警），由 `server.ts` 统一管理生命周期并在应用关闭时有序退出。
- **现场安装的**：无。

## 安装与使用 / 差异与已知问题

### 安装与启动（干净 Dopame OS 1.2.3）
- 安装后直接打开应用，**无需手动安装依赖、配置数据库或执行任何命令**。
- 首次启动会自动解压内置运行包至持久化缓存目录（`$XDG_CACHE_HOME/runtime/`）、初始化 PostgreSQL 16 数据库、自动离线执行 Prisma 全部表结构迁移并启动 Tianji；期间窗口显示实时启动进度页，就绪后自动软挂载进入登录页。
- 关闭应用后所有用户账号、网站、访问统计记录、监控配置、探测历史、状态页及随机生成的密钥（`config/secrets.json`）均持久保存在 Dopame OS 绑定持久化目录 `~/.local/share/acde/storage/app-tianji`（非 Dopame 环境回退至 `$ACDE_APP_DATA`），重新打开后数据完好保留。

### 本地构建与验证命令
```sh
bun install          # 自动拉取 PostgreSQL 二进制、打补丁并构建 Tianji 运行包
acdev check --platform linux
acdev build
bun scripts/e2e-verify.mjs   # 在临时干净目录模拟 acde-listen.js 跑通两轮核心流程与重启持久化验证
```

### 与原项目的差异
- 默认开启 `ALLOW_REGISTER=true`（允许直接在界面注册账号）与 `ALLOW_PRIVATE_NETWORK_REQUESTS=1`（允许 HTTP 监控、自定义脚本监控与 Webhook 告警访问本机 `127.0.0.1` 测试接口）。
- 默认开启 `CACHE_MEMORY_ONLY=1`，单机桌面场景下使用内存 Keyv 缓存，无需额外部署 Redis 或 ClickHouse。
- 自定义脚本监控运行在 Bun `node:vm` 沙箱中而非 `isolated-vm`（不提供 V8 独立堆精确字节限额，但保留同步/异步超时终止、全局隔离和 SSRF 校验）。
- 窗口底部正中提供可一键折叠的 **Tianji Dopame Toolkit** 快捷条，一键切换核心模块或打开内置网站统计测试弹窗、HTTP 测试靶场、Bun 沙箱调试器（支持一键复制脚本）、本地 Webhook 告警查看器与诊断报告导出。

### 已知问题与限制
- 为控制应用包体积，未随包内置约 65 MB 的 `GeoLite2-City.mmdb` 离线 IP 地理库；本地 `127.0.0.1` / `acde.local` 上报本身不依赖地理库，公网访客地理位置字段将显示为空，不影响 PV/UV/事件统计。
- 邮件（SMTP）、GitHub/Google OAuth 登录、ClickHouse 分析仓库与 Apprise Python 通知通道未随包配置，默认使用账号密码注册登录与 Webhook 告警通道。
- 应用仅在运行期间执行监控探测与统计上报；关闭最后一个窗口后后台服务与 PostgreSQL 会自动优雅退出。

## 核心功能怎么验

1. **注册登录**
   - 操作步骤：启动应用等待就绪后自动进入 `/login`，点击「Register」进入 `/register`，输入用户名与密码提交注册；注册后自动登录进入工作区；也可退出登录后在 `/login` 重新登录（或重启应用后登录）。
   - 应该看到：注册成功后自动创建个人工作区并跳转至 `/website` 控制台，页面顶部/侧栏正常显示当前账号，刷新或关闭重启应用后登录状态与数据保持一致。
2. **添加网站，测试页上报访问**
   - 操作步骤：在左侧导航进入「Websites」→ 点击添加网站（例如名称填 `Dopame Demo`，域名填 `acde.local`）→ 点击底部工具条中的 **Track Test** 打开页内网站统计测试弹窗 → 选中刚创建的网站 → 点击 **Load /tracker.js & Auto-Report** 或 **Report Pageview** / **Simulate 3-Page Journey** → 等待约 2–3 秒批量落库后点击 **Open Analytics** 返回网站统计页。
   - 应该看到：测试弹窗日志显示 `POST /api/website/send` 返回 `200 OK` 与会话 token；网站统计面板出现对应的 Pageviews、Visitors 及路径/事件数据。
3. **新建对测试接口的 HTTP 监控（及自定义脚本监控与告警）**
   - 操作步骤：点击底部工具条 **Lab & Health** 打开本地实验抽屉，复制「1. Built-in HTTP Test Endpoint」中的 `http://127.0.0.1:<port>/health` 地址 → 进入左侧「Monitors」→ 新建 `HTTP` 类型监控，填入该 URL（探测周期可设为 `20` 秒）并保存；可选在「Settings → Notifications」添加 Webhook 通知指向抽屉中显示的 `http://127.0.0.1:<port>/webhook` 并关联到该监控，随后在抽屉点击 **500 Error** 触发故障再点 **200 OK** 恢复；亦可在抽屉第 2 节点击 **Run in Sandbox** 或 **Copy Script** 到「Custom Script」监控中运行自定义 JS 脚本验证 Bun 沙箱。
   - 应该看到：HTTP 监控详情页实时显示绿色 UP 状态与毫秒级响应曲线（`>= 1ms`）；切至 `500 Error` 后状态变为 DOWN 并在抽屉「3. Local Webhook Alert Sink」捕获到真实告警 JSON；自定义脚本在 Bun 沙箱中执行成功并返回状态值与 `console.log` 日志。
4. **建状态页并显示监控结果**
   - 操作步骤：进入左侧「Pages」→ 新建「Status Page」，填写标题与 `slug`（如 `local-status`），勾选前面创建的 HTTP 监控并保存 → 点击详情页的「Preview」按钮。
   - 应该看到：窗口内直接打开 `/status/local-status` 状态页，清晰展示所关联 HTTP 监控的当前健康状态、在线率条形图与响应时间。

## 新功能
1. **内置可控 HTTP 测试靶场与故障模拟器**
   - 用途：在无外部网络或无第三方测试服务的情况下，随时提供真实 `127.0.0.1` HTTP 接口并一键模拟 `200 OK`、`500 Error` 及 `300ms` 慢响应，用于验证监控探测、延迟曲线和故障恢复。
   - 验证步骤：点击底部工具条 **Lab & Health** → 查看内置测试地址与命中计数 → 点击 **Quick Probe** 返回 HTTP 200 → 切换 **500 Error** 后再次 **Quick Probe** 或等待监控探测，确认返回 HTTP 500 且命中计数递增。
2. **内置网站访问统计测试沙盒（页内弹窗 + `/__acde/website-test`）**
   - 用途：自动读取当前工作区网站列表，加载真实的 `/tracker.js` 脚本，并提供一键上报页面访问（PV）、自定义事件（`demo_click`）与 3 页连续访问路径的交互面板，降低本地验证网站统计的门槛。
   - 验证步骤：先在 Tianji 添加任意网站 → 点击底部工具条 **Track Test** → 选择该网站并点击 **Simulate 3-Page Journey** → 约 3 秒后点击 **Open Analytics** 查看实时入库的访问统计图表。
3. **内置本地 Webhook 告警接收器与 Bun VM 沙箱实时调试器**
   - 用途：在本地无外网通知渠道时，提供 `http://127.0.0.1:<port>/webhook` 接收并展示 Tianji 发出的真实 UP/DOWN Webhook 告警；同时在抽屉内直接调试并一键复制自定义监控脚本，直观验证替代 `isolated-vm` 的 Bun `node:vm` 沙箱。
   - 验证步骤：在 **Lab & Health** 抽屉第 2 节点击 **Run in Sandbox**，查看返回的 `result: 1`、`sandboxEngine: "bun-node-vm"` 及日志；在 Tianji 配置 Webhook 通知指向第 3 节地址并触发监控故障后，点击 **Refresh Alerts** 查看捕获的告警详情。
4. **运行态一键诊断与可观测性报告导出**
   - 用途：实时检查内置 PostgreSQL（AF_UNIX）、数据库迁移、Tianji 服务与测试接口状态，并支持将当前工作区的网站、监控、状态页及捕获告警一键导出为 JSON 或 Markdown 报告。
   - 验证步骤：在 **Lab & Health** 抽屉第 4 节点击 **Check Diagnostics** 查看各组件健康状态，点击 **Export JSON** 或 **Export MD** 下载完整报告文件。

## 总管

### 总管能操作
以下页面与组件已补充语义标签（`<main>`、`role`、`aria-label`、`aria-expanded`、`aria-controls`、`aria-live`、`autoComplete` 等），支持系统总管定位和交互：
- 登录页（`upstream/src/client/routes/login.tsx`，经 `patches/0003`）：`<main role="main" aria-label="Tianji Login">`、用户名与密码输入框 `aria-label`。
- 注册页（`upstream/src/client/routes/register.tsx`，经 `patches/0003`）：`<main role="main" aria-label="Tianji Register">`、用户名与密码输入框 `aria-label`。
- 主工作区布局（`upstream/src/client/components/layout/DesktopLayout.tsx`，经 `patches/0003`）：侧栏导航 `role="navigation" aria-label="Primary navigation"`、顶部栏 `role="banner" aria-label="Workspace toolbar"`、资源列表 `aria-label="Resource list"`、主内容区 `role="main" aria-label="Workspace content"`。
- 状态页管理详情（`upstream/src/client/routes/page/$slug/index.tsx`，经 `patches/0003`）：编辑、删除、预览按钮补充 `aria-label` 并改为窗口内导航。
- 启动页（`adapter/proxy.ts`）、内置网站测试页（`adapter/website-test-page.ts`）及底部可折叠本地实验工具栏与抽屉（`adapter/desktop-bar.ts`）：完整提供 `<main>`、`<nav>`、`<section>`、`role="dialog"`、`role="log"` 及每个输入框和按钮的 `<label>` / `aria-label`。

### 总管能调用
在 `acde.config.jsonc` 声明并通过 `public/acde-actions-bridge.js`（`acde:actions`）注册了以下 **6 个 action**，覆盖全部核心功能与测试工具：

| Action 名称 | 用途 | 自然语言调用示例 |
|---|---|---|
| `register_or_login` | 注册新用户或登录已有账号，自动写入会话 Cookie 并可跳转工作区 | “帮我在 Tianji 注册并登录账号 demo，密码 DemoPass123” |
| `add_website_and_report_visit` | 在当前工作区添加网站（同名同域名自动复用）并上报真实页面访问/自定义事件 | “在 Tianji 添加网站 acde.local 并上报 3 次访问” |
| `create_http_monitor` | 新建 HTTP 监控（默认指向内置测试接口）并立即触发首次健康探测 | “在 Tianji 给内置测试接口建一个 HTTP 监控” |
| `create_status_page` | 创建公开状态页并关联监控项（默认关联全部监控），可自动打开 `/status/<slug>` | “帮我建一个叫系统状态的 Tianji 状态页并展示监控结果” |
| `run_custom_script_monitor_test` | 在 Bun `node:vm` 沙箱中执行自定义监控脚本并返回日志与结果 | “在 Tianji 沙箱里跑一段自定义监控脚本测试内置接口” |
| `control_test_endpoint` | 查看或调整内置 HTTP 测试接口状态码（如 200/500）、延迟毫秒数或重置命中数 | “把 Tianji 的内置测试接口切成 500 故障状态” |

## AI 工具
- 开发、迁移排障与真机验证过程中使用了 **Claude Code** 与 **Antigravity**。
