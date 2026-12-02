# 店铺多开

Windows Electron 桌面客户端 + 独立 Node.js 后端 + PostgreSQL。平台统一为千牛，默认网址 https://myseller.taobao.com/。

## 本机启动

```powershell
pnpm install
pnpm server:install
pnpm db:local
pnpm server:start
```

保持后端运行，另开终端：

```powershell
pnpm dev
```

管理页为 http://127.0.0.1:8788/admin ，默认管理员 `admin`，默认业务账号 `owner`。随机初始密码保存在 `server/.env` 的 `ADMIN_PASSWORD` 和 `INITIAL_CLIENT_PASSWORD`。当前两家店铺及 135 行报表已经归入 `owner`。

根目录 `.env` 仅配置 `SERVER_URL`。数据库连接和初始账号密码保存在 `server/.env`，安装包不包含服务端或数据库配置。当前使用独立本地数据库 `shop_multi_open`；`pnpm db:local:stop` 停止本项目数据库。首次准备本地实例用 `pnpm db:local -- --init`，可用 `POSTGRES_BIN` 指定 PostgreSQL 安装目录。

## 账号与设备

管理员在 Web 页面创建业务账号、启停账号、重置业务密码、查看全部店铺和报表，以及审批换机申请。不同业务账号的店铺、任务和报表相互隔离。

业务账号首次登录绑定当前电脑。其他电脑即使密码正确也无法进入工作台，可填写原因申请换机。管理员批准后，新电脑重新登录，旧设备的会话及采集授权撤销。请求使用设备签名，设备私钥和令牌由 Windows 凭据加密保存，不暴露给网页或采集进程。

客户端需要联网验证。断网或授权撤销时暂停业务操作及采集，保留检查点。每次操作和 CSV 上传由服务端再次验证授权，另有 10 秒心跳。

## 店铺与报表

每家店铺保留本机独立 Chrome Profile。登录千牛后，采集复用同一 Profile 中的万相台登录态。点击窗口右上角关闭、再次启动时恢复 Chrome 会话；店铺资料同步至服务器，淘宝 Cookie 和 Profile 保留在本机。换电脑后需要重新登录淘宝店铺。

使用中文双月日历选择起止日期（包含首尾日期，最晚为北京时间昨日），支持昨天、最近 7 天、最近 30 天快捷选择，默认采集昨天。全部店铺严格串行采集该范围内的商品、内容、全站费比模式三类报表。默认分天、15 天累计、全部指标；商品和内容使用末次点击归因、主体/计划/时间维度，全站费比模式使用页面的全站统计口径及主体/时间维度。执行到某店时正常关闭其可视 Chrome，再以同一 Profile 无窗口运行；结束或停止后正常退出后台 Chrome。

CSV 经签名请求上传，服务器解析并在 PostgreSQL 按店铺、类型和日期事务覆盖，支持动态表头、零行覆盖、幂等及失败回滚。`shop_reports.report_data` 提供当前数据，`headers` 保存有序表头，`row_data.c0001` 等保存对应原始字段值，`account_id` 标识所属业务账号。

只保存 CSV，文件名为 `店铺名称_日期_商品报表.csv`、`店铺名称_日期_内容报表.csv` 或 `店铺名称_日期_全站费比模式报表.csv`，没有 ZIP 和按批次创建的多层目录。服务器按账号分目录；客户端界面可打开当前账号的报表目录，迁入的旧账号继续使用原目录。入库前文件暂存在独立检查点目录，成功发布后清理。

跨日范围的文件名包含起止日期，例如 `店铺名称_2026-11-25_至_2026-12-01_商品报表.csv`。范围内每一天分别覆盖入库，无数据的日期也清除旧数据；范围外的数据保留。日期范围功能需要同步更新并重启客户端与服务端，历史单日报表仍可查看和重试。

全站费比模式对应万相台“场景结案 → 货品全站推广 → 全站费比模式”（`site_cost_ratio`）。新批次自动包含第三类报表；历史双报表批次继续保留原任务，界面显示“本批次未包含”。更新服务端并重启后自动迁移数据库约束，保留历史数据。

任务创建前先保存服务端检查点，重试复用已有平台任务 ID 和下载文件。创建结果不明时，先在万相台核对，再使用「核对后重建结果不明任务」。某店平台失败通常继续下一店；网络、授权失效时停止整个队列。

## 客户端在线更新

从 `0.3.0` 起，Windows 客户端支持 GitHub Releases 更新。启动 15 秒后检查新版本，此后每 6 小时检查一次；窗口右下角可手动检查、下载、取消及重启安装。采集中或店铺操作未结束时禁止安装，不在退出时强制安装。旧版 `0.2.0` 需要先手动安装一次 `0.3.0`。

`0.3.1` 起，新安装客户端默认连接 `https://duokai.kejinxi.top`，加速更新地址为 `https://duokai.kejinxi.top/updates/`，无需额外放置 `.env`。已有配置和设备授权保留；本机开发继续用根目录 `.env` 中的地址覆盖。生产域名必须配置受信任的 HTTPS 证书，客户端不会忽略证书错误。

国内用户默认从 `SERVER_URL/updates/` 下载，由香港服务端缓存官方 GitHub Release 文件。服务不可用时回退 GitHub 直连；切换下载线路必须保持版本、文件大小与 SHA-512 一致。缓存支持 Range/差分下载，校验后原子发布，保留最近三份安装包；首次冷缓存可能需要等待服务器下载，后台会预热最新版本。实际速度受香港服务器带宽及跨境线路影响。

有独立 CDN 时在客户端 `.env` 配置 `UPDATE_URL=https://下载域名/updates/`，CDN 回源同一香港服务。`latest.yml` 不应长期缓存，版本化 `.exe` / `.blockmap` 可长期缓存。服务器地址及更新地址会自动保存到用户数据目录，覆盖安装后继续使用，不依赖安装目录中的 `.env` 始终存在。

发布时修改根目录 `package.json` 版本，提交后推送同名标签，例如 `v0.3.2`。`.github/workflows/release.yml` 会在 Windows 上测试、构建，并将 `.exe`、`.exe.blockmap`、`latest.yml` 全部上传至草稿 Release，上传完成后再公开。不要覆盖已发布版本或重用标签。服务端与客户端均不需要内置 GitHub 密钥；服务端可选配置 `GITHUB_RELEASE_TOKEN` 提高 API 限额。

当前安装包未配置 Windows 代码签名，SHA-512 用于完整性校验。生产签名证书应通过 CI Secrets 配置，不放入仓库。

## 构建与验证

```powershell
pnpm build
pnpm test:updates
pnpm test:reports
pnpm build:win
```

`test:reports` 包含服务端集成测试及真实 Electron / Chrome 验证，在独立临时数据库运行。`pnpm test:server` 单独验证后端。`pnpm test:smoke` 保留原 Chrome Profile 回归验证入口，需要先启动并登录开发客户端。

`pnpm test:updates` 使用隔离的更新源验证线路回退、校验、取消、缓存与续传；打包后可运行 `node scripts/update-verify.mjs` 验证真实 Electron 检查和下载测试更新，测试不会执行安装程序。

生产客户端从可执行文件旁 `.env` 读取 `SERVER_URL`；远程后端要求 HTTPS，本机 HTTP 仅用于模拟。PostgreSQL 可独立选择 `PGSSLMODE=disable`，支持没有 TLS 的数据库。

Linux 无 Docker 部署、systemd、Nginx、数据迁移和备份说明见 [服务端说明](server/README.md)。客户端开发端口默认 5173，可用 `SHOP_MULTI_OPEN_RENDERER_PORT` 修改；开发调试端口只绑定本机，生产不开放。
