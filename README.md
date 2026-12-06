<h1 align="center">
<img width="27" src="./public/favicon.svg">
Gallery-Portfolio
</h1>

<p align="center">
  <a href="https://gallery-portfolio.wiki-power.com/"><img src="https://img.shields.io/badge/Demo-site-t?&style=flat-square" alt="Demo"></a>
  <a href="https://github.com/linyuxuanlin/Gallery-Portfolio/blob/main/LICENSE"><img src="https://img.shields.io/github/license/linyuxuanlin/Gallery-Portfolio?style=flat-square" alt="许可证"></a>
  <img src="https://img.shields.io/github/repo-size/linyuxuanlin/Gallery-Portfolio?style=flat-square&color=328657" alt="存储库大小">
</p>

<p align="center">
    <a href="https://gallery-portfolio.wiki-power.com/">
        <img src="https://media.wiki-power.com/img/mockup2.png" width="550" />
    </a>
</p>

**Gallery-Portfolio（暗房胶片馆 · Darkroom Vault）** 是一个专注于收藏人生光影、胶片与惊艳瞬间的响应式摄影画廊。你只需要将照片存放在 **Cloudflare R2**（或其他兼容 **AWS S3** 的对象存储）上，即可获得电影感暗房封面、35mm 接触印相底片墙、胶片专卷筛选、动态环境光暗房看图器与自动化策展能力。

## 功能特性

- **暗房与暖纸双模式**：默认暖炭暗房电影美学，支持一键切换暖棉纸浅色画册并持久化偏好
- **双视图浏览**：保持源码顺序的零跳动瀑布流（带视口锚点恢复）+ **35mm 接触印相底片墙**（带齿孔与帧号）
- **胶片专卷智能识别**：零配置自动识别 Dazz Cam 胶片模拟（`135 NE` / `FXN R` / `GRD R` / `CCD R` / `FQS` / `DQS` 等）、相机原片与时间戳
- **暗房沉浸看图器**：支持 FLIP 空间展开、动态环境光晕染、双击/滚轮缩放与平移、跟手左右滑动与下拉关闭、底部胶片缩略图带、自动放映（`Space`）、纯净模式（`H`）、完整器材配方与可复制 5 色板（`I`）
- **路线 A 一键策展与隐私审计**：`npm run curate` 自动按拍摄时间倒序生成 `data/gallery-manifest.json`，内嵌宽高/LQIP/色板/完整 EXIF，并自动排查公网原图中的精确 GPS 坐标；`/exif` 接口默认不向前端转发 GPS
- **高性能与强兼容**：支持 `.jpg/.jpeg/.png/.gif/.webp/.avif`，内置 manifest 毫秒级分页与游标校验、弱网/Save-Data 自动降级、URL 深链接与浏览器历史同步、完整焦点循环与 `prefers-reduced-motion`
- 支持 [本地运行](#本地运行) ，也支持 [部署到 Vercel](#部署到-vercel)

## 本地运行

1. 克隆仓库：

```sh
git clone https://github.com/linyuxuanlin/Gallery-Portfolio.git
cd Gallery-Portfolio
```

2. 确保你已经安装了 Node.js 24，然后安装依赖：

```sh
npm install
```

3. 创建 `.env` 文件

在项目根目录下，复制 `.env.example` 为 `.env`，并根据你的实际配置修改环境变量：

```dotenv
R2_ACCESS_KEY_ID=your-access-key-id
R2_SECRET_ACCESS_KEY=your-secret-access-key
R2_BUCKET_NAME=your-bucket-name
R2_ENDPOINT=https://your-endpoint.r2.cloudflarestorage.com
R2_REGION=auto
R2_IMAGE_BASE_URL=https://your-image-base-url.com
R2_IMAGE_DIR=xxx
```

4. 运行本地服务器：

```sh
node server.js
```

服务器启动后，打开浏览器访问 http://localhost:3000 即可访问网站。

## 部署到 Vercel

1. 首先，在 GitHub 上 [fork 此仓库](https://github.com/linyuxuanlin/Gallery-Portfolio/fork) 。

2. 在 Vercel 上新建项目，选择已经 fork 的 GitHub 仓库进行部署。

3. 在 Vercel 项目的设置中，添加以下环境变量：

   - `R2_ACCESS_KEY_ID`
   - `R2_SECRET_ACCESS_KEY`
   - `R2_BUCKET_NAME`
   - `R2_ENDPOINT`
   - `R2_REGION`
   - `R2_IMAGE_BASE_URL`
   - `R2_IMAGE_DIR`
   环境变量的模板可以参考 [环境变量](#环境变量) 。

4. 完成上述步骤后，Vercel 将自动进行部署。  
   部署完成后，即可通过 Vercel 提供的域名访问网站，也可以绑定你自己的域名。

## 代码解释

本项目的目录结构如下：

```
Gallery-Portfolio/
├── docs/
│ ├── gallery-manifest.example.json
│ └── gallery-manifest.md
├── server.js
├── public/
│ ├── favicon.svg
│ ├── index.html
│ ├── styles.css
│ ├── gallery.css
│ ├── layout.js
│ ├── gallery.js
│ ├── gallery-data.js
│ ├── gallery-viewer.js
│ └── masonry-layout.js
├── test/
│ ├── fixture-server.mjs
│ ├── browser-ux.test.mjs
│ └── server-performance.test.js
├── .github/workflows/ci.yml
├── .env.example
├── package-lock.json
├── vercel.json
├── package.json
```

### `server.js`

`server.js` 是项目的后端服务器代码，负责通过不透明游标分页读取图片清单、匹配已有预览图，以及按需读取 EXIF 信息。公开访问不会生成缩略图或向 R2 写入对象。无查询参数的旧 `/images` 数组响应仍然保留，已有调用方无需同时迁移。

- 依赖库：
  - `express`：用于搭建 Web 服务器
  - `@aws-sdk/client-s3`：用于与 Cloudflare R2 进行交互
  - `exif-parser`：用于解析图片的 EXIF 信息
  - `dotenv`：用于加载环境变量

### `public/` 目录

`public/` 目录包含前端代码，包括 HTML、CSS 和 JavaScript 文件。

- `index.html`：网页的主要结构，包含标题、加载按钮、相册展示区以及模态窗口等页面结构，以及引用的 CSS、JS 文件。
- `styles.css`：全局样式文件，定义了页面的基本样式。
- `gallery.css`：瀑布流布局样式文件，定义了图片展示和动画效果。
- `layout.js`：处理主题状态和页脚年份。
- `gallery.js`：协调目录分页、媒体批次、网络策略和页面状态。
- `gallery-data.js`：负责数据规范化、超时、图片候选和网络能力检测。
- `masonry-layout.js`：负责保持 DOM 顺序的瀑布流定位与视口锚点恢复。
- `gallery-viewer.js`：负责连续 Viewer、URL 历史、键盘、触摸、焦点和 EXIF。

### 环境变量

项目使用 `.env` 文件或 Vercel 环境变量来配置 Cloudflare R2 相关信息：

- `R2_ACCESS_KEY_ID`：对象存储的访问密钥 ID
- `R2_SECRET_ACCESS_KEY`：对象存储的访问密钥
- `R2_BUCKET_NAME`：存储桶名称
- `R2_ENDPOINT`：Cloudflare R2 端点，格式例如 `https://your-endpoint.r2.cloudflarestorage.com`
- `R2_REGION`：区域，默认为 auto
- `R2_IMAGE_BASE_URL`：图片公开访问的 URL，格式例如 `https://media.wiki-power.com`
- `R2_IMAGE_DIR`：存储桶下存放图片的路径，例如 `gallery`

R2 凭据只需要列出目录和读取对象的权限，不再需要写入权限。

### `vercel.json`

`vercel.json` 文件是供 Vercel 部署的配置文件，在其中配置了路由和具体的构建设置。

## 预览图目录

项目会优先使用 `${R2_IMAGE_DIR}/preview/` 下与原图同名的文件。例如：

```text
gallery/photo-01.jpg
gallery/preview/photo-01.jpg
```

预览图不存在时会直接使用原图，因此不会阻塞页面，但传输字节可能更大。建议在上传流程中预先生成预览图，而不是在用户请求期间生成。

## 可选作品清单

默认 `/images` 接口只需要当前 R2 目录，不影响现有部署。需要进一步控制作品顺序、稳定图片比例、提供多尺寸资源，以及展示标题、系列、年份、说明和真实替代文本时，可以启用静态 gallery manifest。

格式、示例和隐私注意事项见 [`docs/gallery-manifest.md`](./docs/gallery-manifest.md)。未在页面中声明 manifest 时，前端会继续读取 `/images`，因此可以逐步迁移。

## 大图库保护

前端默认请求 `/images?limit=40`，仅在用户接近当前目录末尾时携带 `nextCursor` 继续读取。服务端分页参数限制在每页 1 至 100 条，并对单次 R2 补页次数、总耗时和 cursor 大小设有上限。无参数的旧接口仍保留 5,000 张和 8 MiB 保护，超出时返回当前可用部分并明确标记。

分页模式假设预览图遵循 `${R2_IMAGE_DIR}/preview/同名文件` 约定，因此可以跳过全目录预览扫描。预览不存在时，浏览器会自动回退原图。

## 测试

```sh
npm test
```

服务端测试覆盖图片清单分页、非法 cursor、特殊字符路径、空目录、R2 超时、EXIF 范围读取和缓存响应。

首次运行浏览器契约前安装 Chromium：

```sh
npx playwright install chromium
npm run test:browser
```

浏览器测试覆盖 320 / 375 / 768 / 1280 像素视口、源码顺序、弱网布局稳定性、Save-Data、Viewer 历史与焦点、跨目录页深链接、触摸滑动和旋转锚点。一次执行全部检查：

```sh
npm run test:all
```

GitHub Actions 会在 push 和 pull request 时自动执行同一组服务端与浏览器契约。

不连接 R2 也可以启动本地视觉测试数据：

```sh
node test/fixture-server.mjs
```

然后访问 `http://127.0.0.1:4173`。可使用 `?scenario=empty`、`?scenario=broken-image` 或 `?scenario=images-error` 检查边界状态。

## 注意事项

- 确保 `.env` 文件中包含所有必需的环境变量。如部署至 Vercel，请确保这些变量在 Vercel 项目的设置中也已正确配置。
- 如果遇到图片无法加载：请检查 `.env` 文件中的环境变量是否配置正确，并确保 S3 存储桶和图片路径正确。
- EXIF 信息加载错误：请确保 S3 图片中包含 EXIF 数据。

## 贡献

欢迎贡献代码！您可以通过 fork 项目并提交 pull request 的方式来贡献代码。在提交之前，请确保所有更改都经过了充分的测试。

## 许可

本项目基于 MIT 许可证开源。

## 参考与致谢

本项目灵感来源是 [**besscroft/PicImpact**](https://github.com/besscroft/PicImpact)，这也是一个很不错的摄影作品展示站。它需要准备一个数据库，支持 AWS S3 API、Cloudflare R2、AList API，也支持在线上传图片。网站设计的风格稍有不同，你也可以去尝试一下~

## 结束语

通过上述步骤，你可以轻松地在本地开发或部署到 Vercel，享受简单优质的照片展示体验。  
如果你遇到任何问题，请随时在 GitHub 上提交 issue，我会尽快回复并解决你的问题。

<p align="left">
    <a href="https://api.star-history.com/svg?repos=linyuxuanlin/Gallery-Portfolio&type=Date">
        <img src="https://api.star-history.com/svg?repos=linyuxuanlin/Gallery-Portfolio&type=Date" width="550" />
    </a>
</p>
