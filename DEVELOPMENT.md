> 架构更新（2026-12-02）：当前项目已拆为 Electron 桌面客户端与独立 Node.js 服务端。账号、设备绑定、店铺归属、采集任务与 PostgreSQL 入库由服务器管理；Chrome Profile 和平台登录态保留在客户端。现行启动及部署方式以 README.md 和 server/README.md 为准。下文的早期单机数据库设计仅保留为历史记录。

# 店铺多开桌面工具 — 开发文档

> 项目目录：F:\店铺多开  
> 应用名称：Shop Multi Open（暂定）  
> 目标平台：Windows 10/11 x64  
> 文档状态：开发基线 v1.0  
> 最近更新：2026-12-01

## 1. 项目目标

开发一款 Windows 桌面端 Chrome 店铺环境管理器。每家店铺拥有独立 Chrome 用户数据目录（user-data-dir），通过 Chrome 原生机制保存 Cookie、Local Storage、IndexedDB、缓存、扩展数据和登录态。

应用不内嵌浏览器，不修改 Chrome 内核，不自行提取或保存淘宝 Cookie，不保存店铺账号密码。用户通过正常 Chrome 窗口手动登录，Chrome 负责持久化登录信息。

### 1.1 核心需求

- 新增店铺时自动生成唯一标识并创建独立 Profile 目录。
- 支持全局默认 Profile 根目录。
- 支持每个店铺单独指定 Profile 存储目录，使用用户指定的绝对路径。
- 默认模式下，Profile 目录自动创建为“默认根目录/店铺名称_UUID”。
- 自定义模式下，用户指定的目录本身就是该店铺的 Chrome user-data-dir 根目录。
- 每个店铺可独立启动、关闭和查看运行状态。
- 使用系统安装的 Google Chrome，兼容 Chrome 扩展。
- 为每个 Chrome 实例启用仅监听本机回环地址的 CDP，并自动发现动态端口。
- 应用重启后，店铺资料、Profile 路径与默认目录设置保持不变。
- 店铺记录删除与 Profile 数据删除分离；默认只删除记录，不删除用户浏览器数据。

### 1.2 非目标（首版不做）

- 不做指纹伪装、反检测或修改浏览器指纹。
- 不做代理 IP / 网络出口管理。
- 不保存或同步账号密码、Cookie。
- 不自动处理淘宝滑块、短信验证或其他账号安全验证。
- 不在 Electron BrowserView / WebContents 中替代 Chrome。
- 不在首版实现云端同步和多设备共享 Profile。

## 2. 技术选型

| 层 | 技术 | 职责 |
|---|---|---|
| 桌面容器 | Electron | 窗口、生命周期、系统集成 |
| UI | React + TypeScript | 店铺管理界面 |
| 构建 | electron-vite + Vite | 主进程、预加载、渲染进程构建 |
| 样式 | CSS（首版轻量实现） | 桌面管理界面 |
| 本地数据库 | SQLite（better-sqlite3） | 店铺资料、设置、启动记录 |
| 浏览器 | 系统 Google Chrome | 实际店铺浏览器环境 |
| 浏览器控制 | Chrome DevTools Protocol | 动态端口发现、状态检测、关闭 |
| 后续自动化 | Playwright Core（后续阶段） | 连接既有 Chrome 做受控自动化 |

### 2.1 为什么选择 Electron

- Node.js 直接管理 Chrome 子进程、文件系统和 SQLite。
- React / TypeScript 适合快速迭代桌面管理界面。
- 后续可通过 CDP 接入 Playwright。
- Windows 打包、更新、日志和系统托盘生态成熟。

### 2.2 Chrome 版本与调试安全

- 使用系统安装的 Chrome，不使用 Electron 内核作为店铺浏览器。
- Chrome 136 及之后版本要求远程调试使用非默认用户数据目录；本项目每个店铺使用独立目录，符合该隔离方式。
- Chrome 启动参数至少包括：
  - --user-data-dir=<店铺 Profile 根目录>
  - --remote-debugging-address=127.0.0.1
  - --remote-debugging-port=0
  - --no-first-run
  - --new-window
- 不绑定 0.0.0.0，不把 CDP 暴露到局域网或公网。
- Chrome 会在 Profile 根目录生成 DevToolsActivePort。应用读取端口和 WebSocket 路径，再请求 http://127.0.0.1:<port>/json/version 校验服务。
- CDP 具有高权限，任何能访问该端口的本机进程都可能控制浏览器，因此只允许回环地址，并避免在 UI 或日志中输出完整敏感调试信息。

## 3. Profile 存储设计

### 3.1 全局默认目录

设置项 defaultProfileRoot，建议初始值：

    %LOCALAPPDATA%\ShopMultiOpen\profiles

用户可在系统设置中改为例如：

    D:\淘宝店铺浏览器数据

默认模式下新增店铺自动创建：

    D:\淘宝店铺浏览器数据\
    ├── 店铺A_2f3a...\
    ├── 店铺B_4c8b...\
    └── 店铺C_7d1e...\

每个店铺目录本身直接作为 Chrome user-data-dir。目录名使用清理后的店铺名称加 UUID，避免重名冲突和路径注入。店铺重命名不自动改变 Profile 目录名或路径。

### 3.2 单店铺自定义目录

新增或编辑店铺时允许选择“自定义目录”。用户选择的目录本身就是该店铺 Chrome user-data-dir 根目录，例如：

    E:\店铺环境\主店铺A

应用负责创建目录（若不存在），并将规范化后的绝对路径写入数据库。

### 3.3 路径校验与冲突规则

- 路径必须是有效绝对路径，规范化后持久化。
- 目录不存在时创建；创建失败时新增店铺整体失败，不留下半成品记录。
- 默认新建目录应由应用生成唯一名称。
- 自定义目录若已存在且非空，首版默认拒绝直接复用，提示用户选择空目录；后续如支持导入旧 Profile，必须单独设计“导入现有环境”流程。
- 不允许两个店铺绑定相同 Profile 路径。
- 也要检查路径包含关系，避免一个 Profile 目录位于另一个 Profile 目录内部。
- 启动时检查目录是否存在、可读写，以及是否已被其他店铺或 Chrome 进程占用。
- 修改存储路径必须在浏览器完全退出后迁移整个 Profile 目录；首版可先提供安全迁移能力或暂时只允许通过“迁移”操作变更，不能直接改数据库路径。
- 删除店铺默认仅删除数据库记录；保留 Profile 目录。删除 Profile 数据必须是单独、二次确认的危险操作。
- 备份、迁移、复制 Profile 前必须确保对应 Chrome 已关闭。

### 3.4 Chrome Profile 目录层级

传给 Chrome 的 --user-data-dir 是店铺 Profile 根目录，不是其中的 Default 子目录。Chrome 自行在根目录下维护 Local State、Default、Cookie 数据库及其他文件。

## 4. 核心使用流程

### 4.1 新增店铺

1. 用户点击“新增店铺”。
2. 输入店铺名称、平台、备注。
3. 选择“使用全局默认目录”或“自定义目录”。
4. 默认模式：应用根据名称与 UUID 生成唯一子目录。
5. 自定义模式：用户通过目录选择器指定该店铺 Profile 根目录。
6. 应用校验路径、冲突和可写性。
7. 创建 Profile 目录。
8. 写入 SQLite 店铺记录。
9. 界面显示“环境已创建 / 未启动”。

### 4.2 启动店铺

1. 检查 Chrome 可执行文件。
2. 检查 Profile 路径、目录权限和占用状态。
3. 确认没有其他 Chrome 实例正在使用该 Profile。
4. 清理过期的调试端口文件（仅在确认旧实例已退出后）。
5. 使用独立 user-data-dir 启动 Chrome，端口设置为 0。
6. 等待 DevToolsActivePort 生成。
7. 读取端口和 WebSocket 路径。
8. 请求本地 CDP /json/version 验证连接。
9. 更新运行状态和启动记录。

### 4.3 关闭店铺

- 优先通过 CDP WebSocket 发送 Browser.close 请求，等待进程退出。
- 超时后提示用户，并提供强制结束该店铺 Chrome 进程的操作。
- 不允许根据进程名直接结束所有 Chrome；只能处理由本应用启动且能确认归属的实例。
- 关闭后确认进程已退出，再释放 Profile 锁状态。

### 4.4 登录态持久化验收

- 第一次启动店铺 A，在 Chrome 中手动登录淘宝。
- 正常关闭 Chrome。
- 再次启动店铺 A，验证登录状态仍有效。
- 启动店铺 B，验证 B 不会继承 A 的 Cookie 或登录状态。
- 重启桌面应用和 Windows 后重复验证。

## 5. 数据模型

### 5.1 stores

| 字段 | 类型 | 说明 |
|---|---|---|
| id | TEXT / UUID | 店铺主键 |
| store_name | TEXT | 店铺名称 |
| platform | TEXT | 平台，首版默认 taobao |
| shop_identifier | TEXT NULL | 可选店铺标识 |
| profile_path | TEXT | Profile 根目录绝对路径 |
| profile_path_mode | TEXT | default / custom |
| start_url | TEXT | 默认打开网址 |
| remark | TEXT | 备注 |
| created_at | TEXT | 创建时间 |
| updated_at | TEXT | 更新时间 |

### 5.2 settings

| 字段 | 类型 | 说明 |
|---|---|---|
| key | TEXT PRIMARY KEY | 设置键 |
| value | TEXT | 设置值 |

首批设置：default_profile_root、chrome_executable_path、default_start_url、launch_concurrency。

### 5.3 launch_history

记录店铺启动、关闭、异常退出、CDP 检测失败等事件。不要记录 Cookie、账号密码或页面敏感内容。

## 6. 模块划分

建议目录：

    src/
    ├── main/
    │   ├── index.ts
    │   ├── services/
    │   │   ├── chrome/
    │   │   │   ├── chrome-discovery.ts
    │   │   │   ├── chrome-process.ts
    │   │   │   └── cdp-manager.ts
    │   │   ├── profiles/
    │   │   │   ├── profile-manager.ts
    │   │   │   └── path-validation.ts
    │   │   ├── stores/
    │   │   │   └── store-service.ts
    │   │   └── settings/
    │   │       └── settings-service.ts
    │   ├── database/
    │   │   ├── database.ts
    │   │   └── migrations/
    │   └── ipc/
    │       └── handlers.ts
    ├── preload/
    │   ├── index.ts
    │   └── index.d.ts
    ├── renderer/
    │   └── src/
    │       ├── components/
    │       ├── pages/
    │       ├── services/
    │       └── styles/
    └── shared/
        ├── types.ts
        └── constants.ts

### 6.1 进程边界

- Main：唯一有权访问文件系统、SQLite、Chrome 进程和 CDP 的层。
- Preload：通过受限、类型化 IPC 暴露明确的方法。
- Renderer：只负责 UI，不直接访问 Node.js、文件系统、数据库或任意 IPC。
- Electron BrowserWindow 必须启用 contextIsolation: true、nodeIntegration: false、sandbox: true（如所用 Electron API 兼容）。

## 7. IPC 接口建议

- stores:list
- stores:create
- stores:update
- stores:delete
- stores:choose-profile-directory
- profiles:get-default-root
- profiles:set-default-root
- profiles:validate-path
- chrome:detect
- chrome:launch
- chrome:close
- chrome:get-runtime-status
- logs:list

所有 IPC 参数都必须在 Main 侧重新校验，不能信任 Renderer 输入。

## 8. 运行状态设计

建议状态枚举：

- not_started：未启动。
- starting：启动中。
- running：Chrome 进程和 CDP 均已确认。
- closing：关闭中。
- error：启动、进程或 CDP 出错。
- unknown：应用重启后发现历史运行记录，但无法确认进程归属。

“Chrome 正在运行”不等于“淘宝已登录”。首版不通过读取 Cookie 判断登录态，登录有效性由用户打开淘宝后确认。

## 9. 异常处理与数据安全

- 一个 Profile 同一时间只允许一个 Chrome 实例使用。
- 不允许应用自动删除或覆盖非空自定义目录。
- 创建目录与数据库插入要有失败回滚：数据库写入失败时清理本次新建的空目录；不得清理用户已有目录。
- Profile 路径迁移应先关闭 Chrome，复制到临时目标目录，校验关键文件存在后再更新数据库；源目录默认保留，迁移成功后由用户决定是否清理。
- 关闭软件时默认不自动关闭用户浏览器，设置中可提供选择。
- 运行日志记录店铺 ID、操作、状态、错误码和时间，不写入账号密码、Cookie、完整页面内容。
- CDP 只监听 127.0.0.1；不对外开放端口。
- 删除记录和删除 Profile 数据必须分离。
- 不自动绕过平台的登录验证或安全验证。

## 10. 开发阶段与验收

### 阶段 0：项目初始化
- Electron + React + TypeScript + electron-vite。
- 基础窗口、路由/页面框架、主题和 IPC。
- SQLite 初始化与迁移机制。
- Windows 开发启动和打包脚本。

验收：应用可以启动、关闭，主进程与 Renderer 安全通信，数据库自动初始化。

### 阶段 1：Profile 核心
- 全局默认 Profile 根目录设置。
- 新增店铺自动创建独立目录。
- 单店铺自定义目录选择和校验。
- 店铺信息持久化。
- 冲突路径和非空目录保护。

验收：新增 2 家店铺生成两个不同目录；自定义目录可用；重启应用后路径不变。

### 阶段 2：Chrome 生命周期
- Chrome 自动检测与路径设置。
- 独立 Profile 启动。
- CDP 动态端口发现与健康检查。
- CDP Browser.close 优雅关闭。
- 进程状态监控和异常处理。

验收：两个店铺可同时启动，端口不同，CDP 均只监听本机；关闭并重启店铺后登录态保留。

### 阶段 3：管理界面
- 店铺列表、搜索、状态。
- 新增、编辑、删除店铺。
- 批量启动/关闭（限流）。
- Profile 路径展示和打开目录。
- 日志页。

验收：核心流程无需手动编辑数据库或文件。

### 阶段 4：备份迁移与发布
- Profile 备份与恢复。
- 安全迁移存储目录。
- 崩溃恢复、版本信息、安装包。
- 长时间稳定性测试。

验收：备份恢复后能使用原 Profile 登录态；安装包可在干净 Windows 环境运行。

## 11. 首版 MVP 范围

本轮优先完成：
1. 桌面应用可运行。
2. SQLite 自动初始化。
3. 店铺新增、列表和删除（删除记录不删除 Profile）。
4. 新增时自动创建 Profile。
5. 全局默认目录和每店自定义目录。
6. Chrome 启动与 CDP 动态端口识别。
7. 基础关闭与状态显示。

若环境或依赖导致某项不能完成，必须在交付说明中明确标注，不得将未实现功能描述为已完成。

## 12. 本机开发环境基线

首次检查（2026-12-01）：
- Windows x64。
- Node.js v24.22.1。
- npm 12.2.1。
- pnpm 10.34.9。
- Chrome：%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe，版本 155.0.8059.85。
- F:\店铺多开 初始为空目录。
- F 盘剩余空间约 272 GiB。

## 13. 重要参考

- Electron 安全指南：https://www.electronjs.org/docs/latest/tutorial/security
- Electron 主进程 / IPC：https://www.electronjs.org/docs/latest/tutorial/ipc
- Chrome Remote Debugging：https://developer.chrome.com/blog/remote-debugging-port
- Chrome DevTools Protocol：https://chromedevtools.github.io/devtools-protocol/
- Playwright CDP 连接：https://playwright.dev/docs/api/class-browsertype#browser-type-connect-over-cdp

---

## 开发记录

### 2026-12-02：生产域名配置 0.3.1
- 新客户端默认服务地址改为 `https://duokai.kejinxi.top`，更新加速源随之使用 `/updates/`；保留 `.env` 和已保存配置的覆盖能力。
- 增加生产环境模板并更新 Nginx 的域名/证书路径。部署时需配置受信任的证书，客户端不跳过 TLS 验证。

### 2026-12-02：GitHub Release 在线更新
- 客户端版本提升至 0.3.0，使用 electron-updater 6.8.11；优先走香港生产服务 `/updates/`，失败回退 GitHub，提供独立更新 IPC 和登录前可用的更新界面。
- 下载线路切换检查版本、大小、SHA-512，禁止降级和预发布更新；不自动下载或退出时安装，采集/业务操作运行时不能安装。支持取消、进度显示、停滞取消和差分下载。
- 服务端增加固定仓库更新缓存，校验安装包、原子发布、合并并发请求、磁盘缓存恢复、版本化地址、HEAD / Range / blockmap；提供缓存预热及故障期间的短期元数据复用。
- 新增标签触发的 Windows Release 工作流，先创建草稿、上传完整资产、再发布，禁止覆盖正式 Release；不包含部署凭据。
- 服务地址和更新地址自动保存在用户数据目录，防止 NSIS 更新替换安装目录后丢失配置。
- 验证入口：`pnpm test:updates`、`pnpm test:server`、`node scripts/update-verify.mjs`（隔离环境中的真实已打包客户端下载，不执行安装程序）。

### 2026-12-02：全站费比模式报表
- 从已登录 Ego 页面实测“场景结案 / 货品全站推广 / 全站费比模式”导出接口。创建任务：`POST https://one.alimama.com/report/createDownLoadTask.json?bizCode=onebpSite`；`rptType=site_cost_ratio`、`unifyType=real_whole_site`、`dataFlowId=10786`、`parentAdcName=report_frame_site_cost_ratio`、`activityType=customActivity`、`queryDomains=[promotion,date]`，分天、15 天累计、全部指标。
- 轮询与取下载地址复用 `bpcommon.alimama.com/commonapi/report/async/` 下的 `findPage.json`、`getDownloadUrl.json`，这两步的 `bizCode` 仍为 `universalBP`。
- 新增第三类任务、CSV 命名、导入类型、数据库迁移版本 2、客户端与管理页展示；旧双报表批次维持原任务，新增列显示“本批次未包含”。
- 真实接口验证取得 2026-11-26 单日 GBK CSV，1 行、23 列。回归入口：`pnpm test:report-engine`（脱敏抓包参数对照）、`pnpm test:server`（含旧约束升级和新类型覆盖/重试）、`pnpm test:reports`（含 Electron 串行采集验证）。

### 2026-12-01
- 检查目标工作目录，初始为空。
- 确认 Node.js、npm、pnpm 与 Chrome 环境。
- 确定 Electron + React + TypeScript、SQLite、系统 Chrome、独立 Profile 与本机 CDP 的技术路线。
