# X Profile Pulse

一个本地 Node.js X 用户主页抓取器，默认监控 `https://x.com/thsottiaux`。包含定时抓取、手动抓取、Cookie 配置、运行状态和历史数据面板。

设置页可配置最大重试次数（0–10，默认 2）。每次失败后按 3 秒、6 秒、12 秒递增等待，最长等待 30 秒；总尝试次数等于 `1 + 最大重试次数`。

## 启动

```bash
npm install
npm start
```

然后打开 <http://localhost:3000>。服务默认只监听本机 `127.0.0.1`。

## X 登录限制

X 会根据地区、IP 和访问频率要求登录。如果面板提示登录：

1. 在浏览器登录 X；
2. 从开发者工具的 Network 请求中复制完整的 `Cookie` 请求头；
3. 粘贴到面板的 Cookie 字段并保存。

Cookie 只保存在本机 `.data/config.json`，API 永远不会把原值返回到页面。请勿将 `.data` 提交到 Git。

## 代理

如果本机不能直连 X，可在设置页填写代理并先点击“测试连接”，支持：

- `http://127.0.0.1:7890`
- `socks5://127.0.0.1:1080`
- `http://username:password@proxy.example.com:8080`

也可以通过 `HTTPS_PROXY`、`HTTP_PROXY` 环境变量提供代理；设置页保存的代理优先。代理凭证不会通过 API 返回。

## 数据

- 配置：`.data/config.json`
- 抓取结果：`.data/scrapes.json`
- `GET /api/export` 可导出 JSON

仅抓取公开可见内容。请遵守 X 的服务条款、站点规则和适用法律，并使用合理的抓取频率。

## 生产服务器部署（Docker Compose）

推荐 Ubuntu 22.04/24.04 或其他已安装 Docker Engine 与 Docker Compose 插件的 Linux 服务器。部署包包含 Chromium、Node.js、持久化数据卷、健康检查和 Caddy 反向代理。

### 1. 准备环境变量

```bash
cp .env.example .env
nano .env
```

至少设置：

```dotenv
# 有域名：先将 DNS A/AAAA 记录指向服务器，Caddy 会自动签发 HTTPS 证书。
SITE_ADDRESS=tibo.example.com
ADMIN_USER=admin
ADMIN_PASSWORD=替换为至少20位随机强密码
```

没有域名时使用 `SITE_ADDRESS=:80`，通过 `http://服务器IP/` 访问。服务器防火墙需要开放 TCP 80、443 和 UDP 443。

### 2. 构建并启动

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f app
```

- 客户页面：`https://你的域名/`（旧地址 `/tibo.html` 会自动跳转到首页）
- 管理后台：`https://你的域名/sys.html`，浏览器会要求输入 `.env` 中的管理员账号和密码
- 健康检查：`https://你的域名/health`

生产模式没有设置 `ADMIN_PASSWORD` 时，应用会拒绝启动。管理后台和所有 `/api` 接口受保护，客户首页与 `/records/latest.json` 保持公开。

### 3. 数据持久化与升级

Docker 命名卷保存 `.data` 和 `public/records`。升级代码不会删除配置、采集历史或客户页数据：

```bash
docker compose up -d --build
```

查看自动生成的客户页 JSON：

```bash
docker compose exec app sh -lc 'cat public/records/latest.json'
```

停止服务但保留数据：

```bash
docker compose down
```

不要执行 `docker compose down -v`，该命令会删除持久化数据卷。
