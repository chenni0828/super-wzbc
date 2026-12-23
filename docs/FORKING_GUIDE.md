# SuperWZBC v0.3.0 外校二次开发指南（Forking Guide）

SuperWZBC v0.3.0 采用「**声明式学校清单 + 可插拔数据适配器**」架构，支持其他高校基于本仓库快速二次开发。

- **正方教务系统（ZFSoft）学校**：只需复制修改 **1 个 JSON 配置文件**，无需改动 Rust 或 React 业务代码。
- **非正方教务 / 自研电费或座位系统学校**：只需实现对应的 Rust 适配器模块，并在清单中关闭暂未适配的模块开关。

---

## 第一步：创建本校清单 `schools/<school_id>/school.manifest.json`

参考 `schools/demo-zfsoft/school.manifest.json` 与 JSON Schema `schools/schema/school.manifest.schema.json`：

```bash
cp -r schools/demo-zfsoft schools/my_univ
```

按本校实际情况修改 `schools/my_univ/school.manifest.json`：

1. **基础标识**：`schoolId`（全站隔离域，如 `"my_univ"`）、`appName`、`schoolName`、`brandSlug`。
2. **能力开关 `capabilities`**：将本校暂不支持的模块设为 `false`（例如 `"electricity": false`、`"librarySeat": false`）。前后端将自动隐藏入口、裁剪首页卡片并跳过对应本机自动抓取任务。
3. **门户与教务地址**：
   - `providers.portal.loginUrl` / `authHost` / `casHosts` / `interceptHosts`
   - `providers.portal.subServices`：配置教务子服务 `jwxt` 的 SSO 跳转 URL
   - `jwxt.baseUrl` 及正方课表/考试接口路径
4. **独立 Appwrite 云服务配置（可选）**：填写本校独立 Appwrite Cloud 项目的 `appwriteEndpoint`、`appwriteProjectId`、`coreApiUrl`、`mcpUrl`。

---

## 第二步：指定 `SCHOOL_PROFILE` 编译桌面 / 移动 / 网页端

无需修改源码，仅通过环境变量切换目标学校：

```bash
# 网页端 / 前端构建校验
SCHOOL_PROFILE=my_univ npm run build

# Tauri 桌面端构建（Rust build.rs 自动校验并嵌入 schools/my_univ/school.manifest.json）
SCHOOL_PROFILE=my_univ npm run tauri build
```

> 安全隔离保证：`schoolId` 在构建期同时嵌入 Rust 二进制与前端配置，云同步与备份恢复均执行严格的 `SCHOOL_MISMATCH` 校验，杜绝跨校数据串扰。

---

## 第三步：一键初始化本校独立 Appwrite Cloud（Free 套餐适用）

每个学校 Fork 默认部署独立的 Appwrite Cloud 项目与独立密钥：

```bash
cd cloud
npm install --no-package-lock

APPWRITE_ENDPOINT="https://sgp.cloud.appwrite.io/v1" \
APPWRITE_PROJECT_ID="<your_project_id>" \
APPWRITE_API_KEY="<your_server_api_key>" \
SCHOOL_ID="my_univ" \
SEED_INVITES=5 \
node scripts/provision.mjs
```

初始化脚本将幂等创建：
- 1 个 TablesDB (`superwzbc_v3`) 与全部 10 张最小化业务表及索引
- 1 个私有 Storage Bucket (`sync_blobs`，开启 File Security + 零公开权限)
- 1 个唯一 `admins` Team
- 默认额度策略（个人 1 次完整备份/天 + 3 次学习进度/天，80% 全站预算水位）与首批试点邀请码

随后部署 `cloud/functions/core-api` 与 `cloud/functions/mcp-server` 两个 Function，并将函数 URL 填入 `school.manifest.json` 即可上线。

---

## 进阶：对接非正方教务或自定义校园接口

若本校使用树维、青果、URP 等非正方教务系统：

1. 在 `schools/my_univ/school.manifest.json` 中将 `jwxt.adapter` 设为 `"custom"`；
2. 遵循 `src-tauri/src/shared/school.rs` 中的 `SchoolAdapter` 架构，在 `src-tauri/src/features/schedule/` 与 `exams/` 中按 `manifest.jwxt.adapter` 分支接入本校解析器；
3. 严格遵守 **Layer A / Layer B 数据分层边界**：任何校园账号、密码、Cookie、Token、跳转 `action_url`、房间号与充值流水仅允许留在 Layer A 本机表或加密保险库，严禁写入 Layer B 可同步表。
