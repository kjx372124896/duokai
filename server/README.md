# 服务端

独立 Node.js 服务，提供账号、设备授权、店铺资料、任务检查点、CSV 解析入库和 Web 管理界面。运行依赖 Node.js 24 及 PostgreSQL；不使用 Docker。

支持商品、内容、全站费比模式（`site_cost_ratio`）三类报表。升级时同时更新服务端与桌面客户端；服务启动会自动把旧数据库的报表类型约束迁移到三类。旧批次保持原有任务，新建批次按店铺依次采集三类。

## 本机启动

在项目根目录执行：

```powershell
pnpm server:install
pnpm db:local
pnpm server:start
```

管理页：<http://127.0.0.1:8788/admin>。另开终端执行 `pnpm dev` 启动桌面端。

`server/.env` 中保存数据库参数与初始账号密码。`ADMIN_USERNAME / ADMIN_PASSWORD` 是管理页账号；`INITIAL_CLIENT_USERNAME / INITIAL_CLIENT_PASSWORD` 是初始业务账号。当前本机已经初始化 `admin` 和 `owner`，密码随机生成并仅保存在本机配置文件。初始参数只在账号不存在时生效；现有业务密码通过管理页重置。

`PGSSLMODE=disable` 支持无 TLS 数据库。数据库连接只发生在服务端，桌面客户端通过 HTTPS 调用服务端。服务与数据库部署在同一台服务器时可设置 `PGHOST=127.0.0.1`。

## Linux 部署

1. 准备 Node.js 24、PostgreSQL、Nginx，创建服务用户 `shop`。
2. 将本目录（`src`、`public`、`package.json`、`pnpm-lock.yaml`）上传到 `/opt/shop-multi-open/server`，在其中执行 `pnpm install --prod --frozen-lockfile`。无需上传 Electron 客户端、Chrome Profile 或本地数据库目录。
3. 创建专用 PostgreSQL 数据库和用户，授予该数据库建表及建 Schema 权限。两个 Schema 为 `server_app` 和 `shop_reports`。
4. 复制 `.env.example` 到 `/etc/shop-multi-open.env`，填写数据库和初始管理员密码，设置 `PUBLIC_ORIGIN=https://shops.example.com`、`SERVER_HOST=127.0.0.1`、`SERVER_PORT=8788`。配置文件设为 `root:shop`、权限 `640`。业务账号可留空，通过管理页创建。
5. 调整 `deploy/shop-multi-open.service` 中的 Node 路径，复制至 `/etc/systemd/system/`。执行 `systemctl daemon-reload` 和 `systemctl enable --now shop-multi-open`。服务启动时自动执行幂等迁移。
6. 修改 `deploy/nginx.conf` 的域名、证书路径，配置反向代理。`PUBLIC_ORIGIN` 必须与实际访问管理页的源完全一致，包含协议及非默认端口。
7. 桌面端安装目录旁的 `.env` 填写 `SERVER_URL=https://shops.example.com`，重启客户端。远程地址要求 HTTPS；PostgreSQL 是否启用 TLS 独立配置。

日志：`journalctl -u shop-multi-open -f`。健康检查：`GET /health` 会实际检查 PostgreSQL 连接。API 仅监听本机时通过 Nginx 对外提供服务。运行一个服务进程；并发上传在 PostgreSQL 中按店铺、类型、日期加锁，账号同时只允许一个采集批次。

## 迁移现有数据

当前开发库的两家店铺、四份报表、135 行数据已经迁入 `owner`。本机原 Profile 路径保持不变；客户端首次同步仅按服务端确认的店铺 ID 接管旧本地记录。

迁往 Linux 时，备份并恢复整个专用数据库（包含账号及任务表），同时迁移 `SERVER_STORAGE_ROOT` 中的 `reports` 文件。服务器上的文件按账号分目录，目录内直接保存 `店铺名称_日期_类型.csv`，没有 ZIP。不要只迁移报表 Schema，否则会丢失账号和设备归属。

对于尚未分配账号的旧数据库，可配置 `LEGACY_REPORT_ROOT` 指向原有 CSV 目录，再在管理页选择业务账号迁入。迁移会校验当前报表的文件哈希。完成后可清空该参数。

服务器不保存淘宝 Cookie、Chrome Profile 或设备私钥。设备私钥及登录令牌由桌面主进程使用 Windows 凭据加密保存；每个请求都校验设备签名、会话、账号状态与当前绑定。换机批准或停用账号时撤销已有会话及任务租约，客户端联网心跳检查间隔为 10 秒，操作和上传时再次验证。

## 验证

```powershell
pnpm test:server
pnpm test:reports
```

测试创建随机命名的独立数据库和临时 Chrome Profile，结束后移除测试数据库；不会覆盖业务报表。`test:reports` 还会启动真实 Electron 与 Chrome 验证设备授权、串行上传、后台采集及断网暂停，需要本机安装 Chrome。
