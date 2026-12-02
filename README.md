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

手动选择昨日或更早日期，全部店铺严格串行采集商品、内容、全站费比模式三类报表。默认分天、15 天累计、全部指标；商品和内容使用末次点击归因、主体/计划/时间维度，全站费比模式使用页面的全站统计口径及主体/时间维度。执行到某店时正常关闭其可视 Chrome，再以同一 Profile 无窗口运行；结束或停止后正常退出后台 Chrome。

CSV 经签名请求上传，服务器解析并在 PostgreSQL 按店铺、类型和日期事务覆盖，支持动态表头、零行覆盖、幂等及失败回滚。`shop_reports.report_data` 提供当前数据，`headers` 保存有序表头，`row_data.c0001` 等保存对应原始字段值，`account_id` 标识所属业务账号。

只保存 CSV，文件名为 `店铺名称_日期_商品报表.csv`、`店铺名称_日期_内容报表.csv` 或 `店铺名称_日期_全站费比模式报表.csv`，没有 ZIP 和按批次创建的多层目录。服务器按账号分目录；客户端界面可打开当前账号的报表目录，迁入的旧账号继续使用原目录。入库前文件暂存在独立检查点目录，成功发布后清理。

全站费比模式对应万相台“场景结案 → 货品全站推广 → 全站费比模式”（`site_cost_ratio`）。新批次自动包含第三类报表；历史双报表批次继续保留原任务，界面显示“本批次未包含”。更新服务端并重启后自动迁移数据库约束，保留历史数据。

任务创建前先保存服务端检查点，重试复用已有平台任务 ID 和下载文件。创建结果不明时，先在万相台核对，再使用「核对后重建结果不明任务」。某店平台失败通常继续下一店；网络、授权失效时停止整个队列。

## 构建与验证

```powershell
pnpm build
pnpm test:reports
pnpm build:win
```

`test:reports` 包含服务端集成测试及真实 Electron / Chrome 验证，在独立临时数据库运行。`pnpm test:server` 单独验证后端。`pnpm test:smoke` 保留原 Chrome Profile 回归验证入口，需要先启动并登录开发客户端。

生产客户端从可执行文件旁 `.env` 读取 `SERVER_URL`；远程后端要求 HTTPS，本机 HTTP 仅用于模拟。PostgreSQL 可独立选择 `PGSSLMODE=disable`，支持没有 TLS 的数据库。

Linux 无 Docker 部署、systemd、Nginx、数据迁移和备份说明见 [服务端说明](server/README.md)。客户端开发端口默认 5173，可用 `SHOP_MULTI_OPEN_RENDERER_PORT` 修改；开发调试端口只绑定本机，生产不开放。
