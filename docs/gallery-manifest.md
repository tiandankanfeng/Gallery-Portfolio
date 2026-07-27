# Gallery manifest

画廊默认继续读取 `/images`，因此现有 R2 配置无需迁移。需要稳定图片比例、响应式图片、真实替代文本或系列信息时，可以改用静态 manifest。

## 启用方式

1. 复制 `docs/gallery-manifest.example.json` 到 `public/gallery-manifest.json`。
2. 将示例内容替换为真实作品数据。
3. 在 `public/index.html` 的 `<head>` 中增加：

```html
<meta name="gallery-manifest" content="/gallery-manifest.json" />
```

未添加这行 meta 时，生产环境仍使用现有 `/images` 接口。

## 字段

每个 `items` 条目必须提供：

- `original`：Viewer 使用的高分辨率展示图。
- `thumbnail`：画廊首屏使用的预览图。

推荐提供：

- `id`：稳定且可分享的照片标识。修改文件名后也不应改变。
- `width`、`height`：原始像素比例，用于在下载图片前锁定布局。
- `variants`：多个预览宽度，浏览器会按实际渲染宽度选择资源。
- `title`、`series`、`year`、`caption`：Viewer 中渐进展示的策展信息。
- `alt`：对画面主体和必要语境的客观描述，不要把艺术评论或关键词列表塞进替代文本。

manifest 也可以直接返回数组。对象形式允许以后增加 `truncated` 等目录级元数据。

## 媒体处理要求

- 公开的 `original` 应是展示衍生图，不是私有母片。
- 上传前清除 GPS、设备序列号和不准备公开的 EXIF。
- 建议生成 320、640、960、1600 像素宽的 WebP 或 AVIF 变体，并保留 JPEG 回退。
- 文件名使用内容指纹或版本号，并为图片设置长期 immutable 缓存。
- 每次新增或替换照片时，同步更新尺寸、变体和 manifest。

测试 fixture 只用于确定布局和交互，不应替代真实照片的视觉验收。正式发布前至少用横图、竖图、暗调、高细节和人物照片各验证一次。
