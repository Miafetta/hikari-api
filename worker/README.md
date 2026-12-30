# Hikari API on Cloudflare Workers

Worker 提供与 Python 版相同的三个默认接口，Android 和博客都可以沿用原来的 HTTPS 地址。它使用 TypeScript 和一个 D1 数据库，无需常驻容器。

| 请求 | 行为 |
| --- | --- |
| `POST /hikari/upload` | 校验 Bearer 密钥，读取 JSON 或接收日志的 `data` 对象，返回 `ok`、`id` 和 UTC 时间 `received_at` |
| `GET /hikari/status` | 返回 `online`、`updated_at` 和清洗后的 `data`，响应禁止缓存 |
| `GET /hikari/health` | 返回 `{"ok":true}`，只检查处理程序是否可用 |

推荐使用 [Worker Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)。它覆盖整个主机名，请使用专用域名并核对 DNS 和现有路由，避免影响其他服务。`HIKARI_CUSTOM_DOMAIN` 只填主机名，不能包含协议、端口、路径或通配符。与 `HIKARI_ROUTE_ORIGIN` 互斥，且必须清空 `HIKARI_MIGRATION_ORIGIN`。两种入口都未设置时不会声明公网入口。

## 首次部署

使用 Node.js 24.11+，从仓库根目录进入 `worker/`。以下示例使用 Bash 和项目锁定的 Cloudflare CLI。请替换示例域名，保留变量用于后续部署。

```bash
cd worker
npm ci
npm run typecheck
npm test
npx cf auth login
npx cf d1 create --name hikari-api --primary-location-hint apac
export HIKARI_D1_ID='<上一步返回的数据库 UUID>'
unset HIKARI_ROUTE_ORIGIN HIKARI_MIGRATION_ORIGIN
export HIKARI_CUSTOM_DOMAIN='api.example.com'
export HIKARI_API_CORS_ORIGINS='https://blog.example.com'
npx cf d1 migrations apply "$HIKARI_D1_ID"
```

已有数据库请跳过创建并使用原 UUID。需要高德时设置 `export HIKARI_ENABLE_AMAP=1` 并在机密文件中添加 `AMAP_KEY`。代理记录和 WAF 策略由站点管理员管理。默认关闭 workers.dev 和版本预览地址。

首次部署时，在项目目录外创建只允许自己读取的 JSON 文件，填入下表中类型为 Secret 的值。示例中的占位符必须替换。不要将密钥放入 Git、命令行参数、日志或普通文本绑定。

```json
{
  "HIKARI_API_UPLOAD_TOKEN": "<手机上传密钥>",
  "AMAP_KEY": "<可选的高德 Web 服务密钥>"
}
```

```bash
npx cf deploy --dry-run
npx cf deploy --secrets-file "$HOME/.config/hikari/secrets.json"
```

## 后续发布与回滚

已使用 Custom Domain 的实例无需重新创建数据库或绑定旧 Route。每次发布都要在发布环境中恢复原有配置，按上例设置 `HIKARI_CUSTOM_DOMAIN` 并取消两个旧变量。核对 `HIKARI_D1_ID`、`HIKARI_API_CORS_ORIGINS`、`HIKARI_ENABLE_AMAP` 和 `HIKARI_API_OPTIONS`，避免默认值覆盖线上配置。已设置的机密可以沿用。

运行 `npm ci`、`npm run typecheck`、`npm test` 和 `npm run deploy -- --dry-run`。确认目标账户、域名及绑定正确，记录当前稳定版本后再执行 `npm run deploy`。CI 仅构建和测试。发布后检查手机上传和博客状态卡片，确认 D1 最新时间更新（查询见下文）。

如需回滚，在 Worker 的 Deployments 中选择与当前 D1 结构和绑定兼容的稳定版本回滚。保留 Custom Domain，复核域名和机密，再检查上传和读取。版本回滚不会恢复 D1 数据。旧源站已下线时，移除域名或启用迁移变量都无法恢复服务。

## 可选迁移模式（仍有旧源站）

仅在需要通过 Workers Route 过渡时，用以下设置替换首次部署中的域名设置。已有上传密钥可跳过第 2 步。

```bash
unset HIKARI_CUSTOM_DOMAIN
export HIKARI_ROUTE_ORIGIN='https://api.example.com'
export HIKARI_MIGRATION_ORIGIN="$HIKARI_ROUTE_ORIGIN"
```

1. 在当前已代理的 HTTPS 域名上绑定 `https://api.example.com/hikari/*` 路由。保留原 DNS、源站、WAF 和客户端配置。将 `HIKARI_MIGRATION_ORIGIN` 设为同一来源 `https://api.example.com`，不带路径或结尾斜杠。仅用于同域 Workers Route。确认原服务强制鉴权并使用 HTTPS。
2. 在 Worker 的 **Settings → Variables and Secrets** 中添加类型为 **Secret** 的变量。先添加可选的高德 Web 服务密钥 `AMAP_KEY`，再将手机当前的上传密钥填入 `HIKARI_API_UPLOAD_TOKEN`，不带 `Bearer `。保存并部署。若原服务配置了设备别名或自定义在线时长，请在切换前设置 `HIKARI_API_OPTIONS`。
3. 等待一次自动上报或在手机上点击「立即上传」。在 D1 控制台运行下方查询，确认只有一行且最新时间随成功上传变化。通过博客查看状态卡片，检查隐私模式和位置显示。已有防火墙可能限制浏览器直接访问健康检查和状态接口。
4. 确认正常后将 `HIKARI_MIGRATION_ORIGIN` 清空，并在后续部署中保持为空。确认源站不再需要后，再决定是否停止旧服务。Workers Route 需要保留代理 DNS 记录。

```sql
SELECT COUNT(*) AS rows, datetime(MAX(received_ms) / 1000, 'unixepoch') AS latest_utc
FROM hikari_status;
```

过渡期内，仅当 D1 为空、上传密钥未设置且来源完全匹配时，Worker 才把上传交给旧服务鉴权。配置密钥后，错误密钥直接返回 401。首次成功写入前，状态读取仍走旧服务。第一条记录写入后，上传和读取均由 Worker 处理，缺少密钥或存储故障返回 503。普通独立部署留空过渡来源，空库返回离线状态。

仅在旧 Docker 源站仍可用时才能按此方式回退，先确认旧服务、密钥及隐私设置可用。将当前状态安全同步到旧服务或清空旧状态，再移除这条 Worker 路由。切换后旧服务不会继续接收副本，直接回退可能重新展示过期数据。

## 配置与数据处理

| 运行时绑定 | 类型 | 说明 |
| --- | --- | --- |
| `DB` | D1 | 通过 `HIKARI_D1_ID` 选择数据库 |
| `HIKARI_API_UPLOAD_TOKEN` | Secret | 上传密钥。拒绝空值和示例值 `change-me`，过渡期的空值行为见上文 |
| `AMAP_KEY` | Secret | 可选。配置后将有效坐标发送到高德逆地理编码服务。未配置时只使用上传的地址字段 |
| `HIKARI_API_CORS_ORIGINS` | Text | 逗号分隔的允许来源，默认不授权跨域。CORS 只影响浏览器，限制状态读取请另配访问策略 |
| `HIKARI_MIGRATION_ORIGIN` | Text | 可选，同域切换时临时设置 |
| `HIKARI_API_OPTIONS` | Text | 可选的 JSON 对象，示例如下 |

```json
{
  "device_aliases": { "EXAMPLE_MODEL": "示例手机" },
  "network_aliases": { "NR": "5G", "LTE": "4G", "Unknown": null },
  "private_values": ["none"],
  "max_raw_value_length": 20000,
  "online_threshold_seconds": 1800,
  "output_timezone": "+08:00",
  "timeout_seconds": 5,
  "cache_ttl_seconds": 86400
}
```

- 单次请求上限 1 MiB。Worker 在上传时清洗字段，修改别名后从下一次上报生效。在线状态和时区在读取时计算。
- 表中只保留一行展示数据、上传标识、接收时间以及当前地点的缓存标识和时限。不会保存原始命令输出、应用包名和原始定位文本。展示字段仍可能包含 Wi-Fi 名称、应用名与行政区。D1 的 [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) 可在平台保留期内恢复历史状态。
- 全部字段为 `none` 时，最新记录保留上报时间，清空地理缓存并返回 `data: null`。过期后 `online` 变为 `false`，与 Python 版一样保留最后一次数据。
- 逆地理编码仅支持高德。按四位小数的坐标生成带密钥的缓存标识，最多等待 5 秒。失败时仅可复用同一地点的旧地址，等待两倍超时时间后，在后续上传重试。博客读取不会触发第三方查询。
- Python 版仍支持自定义路由、原始文件、Nominatim 和 FastAPI 文档。Worker 使用固定的三个接口，不读取 `config.yaml`。

## 本地验证

`npm test` 构建 Worker 并在 Miniflare 中使用隔离的 D1 数据库测试。高德和旧源站均使用模拟响应，不会访问生产数据。手动调试时，在 `worker/.dev.vars` 中设置单独的测试密钥，使用与线上不同的本地数据库 ID。

```bash
export HIKARI_D1_ID='00000000-0000-4000-8000-000000000001'
unset HIKARI_CUSTOM_DOMAIN HIKARI_MIGRATION_ORIGIN HIKARI_ROUTE_ORIGIN
npx cf d1 migrations apply "$HIKARI_D1_ID" --local
npm run dev
```
