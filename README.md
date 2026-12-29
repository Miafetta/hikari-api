# Hikari API

[English Documentation Click Here](docs/README.md)

Hikari API 是 Hikari 的轻量后端。它只负责接收 Android 上传的状态 JSON、保存最新状态，并把 raw 字段清洗为博客状态卡片需要的结构化 JSON。

支持 [Cloudflare Workers + D1](worker/README.md) 和 Python / Docker 两种部署方式。两者都提供下表中的接口。Worker 在上传时清洗数据，只将最新的展示字段和地理编码缓存信息写入 D1。本文的 YAML 配置、原始文件存储和本地运行说明适用于 Python 版。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `POST` | `/hikari/upload` | Android 上传原始状态 |
| `GET` | `/hikari/status` | 博客读取清洗后的状态 |
| `GET` | `/hikari/health` | 健康检查 |

无状态时返回：

```json
{
  "online": false,
  "updated_at": null,
  "data": null
}
```

有状态时返回：

```json
{
  "online": true,
  "updated_at": "2026-06-07T15:30:00+08:00",
  "data": {
    "device_name": "示例手机",
    "battery_level": 86,
    "battery_charging": true,
    "wifi_connected": true,
    "wifi_ssid": "示例无线网络",
    "network_type": "4G | 5G",
    "current_app": "示例应用",
    "province": "示例省",
    "city": "示例市",
    "district": "示例区"
  }
}
```

## 数据处理

Android 上传字段来自 `hikari-android`：

```json
{
  "model": "EXAMPLE_MODEL",
  "battery_raw": "dumpsys battery output",
  "wifi_raw": "Wi-Fi status output",
  "net_raw": "LTE,NR",
  "location_raw": "last location output",
  "current_app_package": "app.placeholder.demo",
  "current_app_name": "示例应用"
}
```

如果输入是接收日志格式，API 也会兼容读取其中的 `data` 对象：

```json
{
  "received_at": "2026-06-07T21:28:29.696091",
  "client_ip": "203.0.113.10",
  "data": {
    "model": "EXAMPLE_MODEL"
  }
}
```

API 处理规则：

- `model` 通过 `processing.device_aliases` 可选映射为展示名称，否则原样返回。
- `battery_raw` 解析为 `battery_level` 和 `battery_charging`。
- `wifi_raw` 解析为 `wifi_connected` 和 `wifi_ssid`。
- `net_raw` 通过 `processing.network_aliases` 转为 `5G`、`4G` 等展示值；多卡网络会按顺序输出多个值，例如 `LTE,NR` 输出 `4G | 5G`。
- `current_app` 直接使用 Android 上传的 `current_app_name`，不维护包名字典。
- `location_raw` 提取经纬度并调用高德逆地理编码 API，输出 `province/city/district`。
- `location_text`、`location`、`province/city/district` 也兼容直接上传。
- `status.private_values` 中的值会被视为主动隐藏，例如 Android 私密模式上传的 `none`。

展示延迟由 Android app 或前端策略控制，API 不再做延迟发布，只做数据处理。

## 存储与缓存

- API 只保存最新一次输入，不保存历史记录。
- 输入保存位置由 `storage.path` 控制，默认是 `data/status.json`。
- 保存文件包含 `id`、`received_at` 和清洗前的 `raw` 输入数据。
- 如果上传内容是外层接收日志格式，API 会取其中的 `data` 对象作为 `raw` 保存。
- `/hikari/status` 的输出不会单独保存，而是在每次请求时由 `raw`、配置和地理编码结果即时生成。
- 反向地理编码结果有进程内缓存，缓存时间由 `geocode.cache_ttl_seconds` 控制，默认 24 小时。
- 反向地理编码失败后会记录日志，并在 `geocode.timeout_seconds * 2` 后重新查询；等待重试期间如有历史成功结果，会先返回历史地址。
- 地理编码缓存和失败重试状态不会写入文件或数据库，API 重启后会丢失。

## 配置

复制 YAML 配置文件并修改：

```powershell
Copy-Item config.example.yaml config.yaml
```

配置项说明：

| 配置项 | 说明 |
| --- | --- |
| `auth.upload_token` | Android 上传状态时使用的 Bearer Token。 |
| `auth.require_upload_token` | 是否强制校验上传密钥。生产环境建议 `true`。 |
| `cors.*` | 跨域访问配置。生产环境建议只允许博客域名。 |
| `processing.device_aliases` | 设备型号展示别名。 |
| `processing.network_aliases` | 网络类型展示别名，例如 `NR: 5G`、`LTE: 4G`。 |
| `geocode.enabled` | 是否启用反向地理编码。关闭后位置字段不会通过经纬度自动补全。 |
| `geocode.provider` | 反向地理编码服务提供方，默认 `amap`。 |
| `geocode.api_key` | 高德 Web 服务 API Key。启用高德逆地理编码时必须配置。 |
| `geocode.endpoint` | 反向地理编码 API 地址，默认 `https://restapi.amap.com/v3/geocode/regeo`。 |
| `geocode.timeout_seconds` | 反向地理编码请求超时时间。 |
| `geocode.cache_ttl_seconds` | 反向地理编码结果进程内缓存时间。 |
| `routes.upload` | 原始状态上传路径，默认 `/hikari/upload`。 |
| `routes.status` | 清洗后状态读取路径，默认 `/hikari/status`。 |
| `routes.health` | 健康检查路径，默认 `/hikari/health`。 |
| `status.output_timezone` | `updated_at` 输出时区，例如 `+08:00` 或 `UTC`。 |
| `status.online_threshold_seconds` | 最新上报在多少秒内算在线。 |
| `status.private_values` | 视为主动隐藏的字段值，例如 `none`。 |
| `status.max_raw_value_length` | 单个 raw 字段最大保存字符数。 |
| `storage.path` | 最新状态 JSON 文件保存位置。 |
| `server.host` | 服务监听地址。Docker 内通常为 `0.0.0.0`。 |
| `server.port` | 服务监听端口，默认 `1210`。 |

环境变量可覆盖常用配置：

```text
HIKARI_API_CONFIG
HIKARI_API_UPLOAD_TOKEN
HIKARI_API_CORS_ORIGINS
HIKARI_API_STORAGE_PATH
HIKARI_API_PORT
HIKARI_API_OUTPUT_TIMEZONE
HIKARI_API_GEOCODE_ENABLED
HIKARI_API_GEOCODE_PROVIDER
HIKARI_API_GEOCODE_API_KEY
HIKARI_API_GEOCODE_ENDPOINT
HIKARI_API_GEOCODE_USER_AGENT
AMAP_KEY
```

高德逆地理编码 API 文档：[https://lbs.amap.com/api/webservice/guide/api/georegeo](https://lbs.amap.com/api/webservice/guide/api/georegeo)

如果日志中出现 `USERKEY_PLAT_NOMATCH`，请确认使用的是高德地图官网申请的 **Web 服务 API** 类型 Key，并检查该 Key 的平台限制或服务端 IP 白名单配置。

## 本地运行

需要 Python 3.14.9 或更高版本。Python 版本要求统一声明在 `pyproject.toml` 中，CI 和 Ruff 直接读取；Docker 镜像使用 Python 3.14.9。

Windows：

```powershell
py -3.14 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade "pip>=26.2.2"
python -m pip install -e ".[dev]"
Copy-Item config.example.yaml config.yaml
hikari-api
```

macOS/Linux：

```bash
python3.14 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade "pip>=26.2.2"
python -m pip install -e ".[dev]"
cp config.example.yaml config.yaml
hikari-api
```

默认监听 `http://localhost:1210`。升级已有环境时，请用 Python 3.14.9 或更高版本重新创建虚拟环境。

## Docker

```bash
cp config.example.yaml config.yaml
docker compose up -d --build
docker compose ps
docker compose logs -f
```

默认使用 `compose.yaml`，需要 Docker Compose v2 或更新版本，构建的镜像为 `hikari-api:latest`。它挂载当前目录的 `config.yaml` 和 `data/`，服务配置以该文件为主；配置文件不存在时会直接报错，避免意外创建同名目录。

默认发布端口为 `127.0.0.1:1210:1210`，仅允许宿主机访问该映射端口。同一 Docker 网络中的服务仍可通过 `http://hikari-api:1210` 访问。健康检查自动读取配置中的监听端口和健康检查路径，日志最多保留 3 个 10 MB 文件。容器启用进程回收，并禁止获取额外权限。

升级旧部署时，先备份已有配置和数据；保留 `config.yaml` 中的密钥等配置，只把 `server.port` 改为 `1210`，不要用示例文件覆盖。项目目录只保留一份 Hikari Compose 配置，移除旧的 `docker-compose.yml`，再运行 `docker compose up -d --build`。同时更新反向代理或 Cloudflare Tunnel 的源站端口，以及直接访问旧端口的客户端地址。

容器内的 `server.host` 保持 `0.0.0.0`，以供端口映射和同网络服务访问。如需自定义监听端口，请同时调整 `config.yaml` 的 `server.port` 和 Compose 中的容器端口映射。其他服务接入 `hikari-api_default` 时，更新应沿用 `hikari-api` 项目名，只重建 API 服务，不执行 `docker compose down`。

## 代码检查

```bash
ruff check .
```

## 相关项目

```text
Miafetta/hikari-android
        |
        | 上传状态
        v
Miafetta/hikari-api  <- 当前项目
        |
        | 输出清洗后的状态 JSON
        v
Miafetta/miafetta.github.io
```

- [Miafetta/hikari-android](https://github.com/Miafetta/hikari-android)：Android 状态采集与上传端。
- [Miafetta/hikari-api](https://github.com/Miafetta/hikari-api)：状态数据处理 API，当前项目。
- [Miafetta/miafetta.github.io](https://github.com/Miafetta/miafetta.github.io)：博客展示端。

## 许可证

Hikari API 使用 GNU General Public License v3.0 开源许可证。详情请查看 [LICENSE](LICENSE)。
