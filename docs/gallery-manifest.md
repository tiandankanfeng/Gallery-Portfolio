# 暗房胶片馆 · Gallery Manifest 与自动化策展

画廊默认继续读取 `/images`（自动根据文件名识别 Dazz Cam 胶片模拟与时间戳），无需强制迁移。需要按**真实拍摄时间倒序排列、锁定宽高零跳动、隔离杂图、展示个人故事/色板/完整器材参数**时，推荐启用 Gallery Manifest。

## 一键生成与隐私审计（路线 A）

配置好 `.env` 后直接运行：

```sh
npm run curate
```

脚本会自动完成：
1. 扫描 R2 图片目录，提取每张 JPEG 的完整 EXIF（拍摄时间、相机型号、焦段、光圈、快门、ISO）与真实宽高；
2. **GPS 隐私审计**：自动排查并列出所有公网原图中仍包含精确 GPS 坐标的文件；
3. 自动识别 Dazz Cam 胶片模拟（`135 NE` / `FXN R` / `GRD R` / `CCD R` / `FQS` / `DQS` 等）并过滤微信存图 / AI 修图杂项；
4. 按真实拍摄时间倒序排列，并**增量保留**你之前手写过的 `title`、`story`、`city`、`featured` 字段，输出至 `data/gallery-manifest.json`。

### 生效方式

- **自动内置（推荐，默认开启）**：只要 `data/gallery-manifest.json` 存在，`server.js` 就会由 Vercel 自动打包，并直接通过 `/images?limit=40` 与 `/manifest` 毫秒级返回策展清单（同时自动根据环境变量 `R2_IMAGE_BASE_URL` 拼接最新自定义域名，无需手动改链接；若想临时退回实时扫桶，可设置环境变量 `DISABLE_BUNDLED_MANIFEST=true`）。
- **R2 动态托管（无需重新部署前端）**：运行 `npm run curate -- --upload-manifest` 将清单上传到 R2，并在 `public/index.html` 的 `<head>` 中加入 `<meta name="gallery-manifest" content="/manifest" />`。

## 扩展字段说明

除必选的 `original` 与 `thumbnail` 外，暗房胶片馆支持以下增强字段：

- `id`：稳定且可分享的瞬间标识（用于 `?photo=` 深链接）。
- `width`、`height`：真实像素宽高，用于 0ms 锁定瀑布流比例。
- `title`、`story`（或 `caption`）：瞬间标题与那一刻的心情故事。
- `film`：胶片模拟或系列名（如 `135 NE`、`FXN R`、`Canon R50`），用于顶部专卷筛选与底片墙编号。
- `capturedAt`、`city`：拍摄时间与城市级地点（不暴露家庭精确坐标）。
- `featured`：设为 `true` 后优先轮播至首页电影感封面。
- `palette`：5 色主色板 HEX 数组，在封面与暗房抽屉中可点击复制。
- `lqip`：约 28px 的极小 base64 显影占位图，实现零跳动柔和显影。
- `exif`：预存相机与曝光参数（`Model`、`focal`、`aperture`、`shutter`、`iso`），打开暗房零等待展示。
- `variants`：多宽度响应式 WebP/AVIF 变体。

## 隐私与媒体最佳实践

- 上传公开图前务必使用 `exiftool -gps:all=` 或 `sharp` 清除精确 GPS 与设备序列号；
- 为 R2 绑定自定义域名并配置 `Cache-Control: public, max-age=31536000, immutable`（避免长期直连限速且无缓存头的 `.r2.dev` 域名）。
