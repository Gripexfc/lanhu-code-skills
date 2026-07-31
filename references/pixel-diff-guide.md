# 像素级 diff 验证指南

> v3.1.0 — 配合 `SKILL.md §4.0` 像素级 diff 验证门禁。把交付验证从「AI 自评 Fidelity Audit」升级为「机器可量化测量」，填补 95%→99%+ 还原度的最大断层。

## 何时做（§4.0 触发条件）

`SKILL.md §4.0` 在以下情况**强制**像素 diff；简单页可选：

- 复杂页（>30 元素或多 design）
- 含白名单场景（富文本同行多色 / 独立背景容器 / 渐变缺端点 / 切图含背景）
- 用户要求「最高还原度 / 99% / 严格还原」
- 改造模式且 UI 差异大

## 脚本用法

```bash
node scripts/pixel-diff.js --expected <设计稿.png> --actual <渲染.png|预览URL> [选项]
```

| 参数 | 说明 | 默认 |
|------|------|------|
| `--expected <path>` | 设计稿截图（PNG），必填 | — |
| `--actual <path\|url>` | 渲染截图 PNG 或 H5 预览 URL，必填 | — |
| `--viewport <WxH>` | URL 模式截图视口 | `375x812` |
| `--wait <ms>` | URL 模式截图前等待（等异步渲染） | `1500` |
| `--threshold <0..1>` | 单像素差异灵敏度（容忍字体抗锯齿微差） | `0.1` |
| `--max-diff <0..1>` | **门禁阈值**，差异占比超此 exit 1 | `0.01`（1%） |
| `--grid <N>` | Top 差异区域网格划分数 | `8` |
| `--out <dir>` | `diff.png` / `actual.png` 输出目录 | 当前目录 |
| `--save-actual <path>` | URL 模式截图保存路径（默认 `<out>/actual.png`） | `<out>/actual.png` |

**输出**：stdout JSON（`diffPercent` / `passed` / `resized` / `topRegions`）+ `<out>/diff.png`（红高亮差异）。exit code：`0`=通过 / `1`=超门禁 / `2`=环境错误（依赖缺失等）。

## 跨端截图矩阵

| 目标端 | 截图方式 | 模式 |
|--------|----------|------|
| Vue/React/Next/Nuxt/Angular/Svelte（H5） | playwright headless 截预览 URL | auto |
| uni-app（H5 产物） | playwright 截预览 URL | auto |
| uni-app / 微信小程序 / Taro（小程序端） | 开发者工具手动截图 | manual 兜底 |
| 图片输入降级 | 设计图本身就是 PNG，对比渲染截图 | manual |

### H5 / Web 自动模式（auto）

1. 消费者项目启动本地预览（如 `npm run dev` / `npm run preview`），拿到 URL（如 `http://localhost:5173/invite`）。
2. 安装 playwright（见下「依赖」），`npx playwright install chromium`。
3. 运行：
   ```bash
   node scripts/pixel-diff.js \
     --expected 设计稿.png \
     --actual http://localhost:5173/invite \
     --viewport 375x812 --wait 2000
   ```
   脚本自动 headless 截图再 diff。

### 微信小程序 / uni-app（小程序端）人工兜底（manual）

小程序无法 headless 自动截图，走人工路径：

1. 在**微信开发者工具**打开编译产物，调到目标页面。
2. 用开发者工具菜单「调试 → 截图」（或系统截图），**整屏**截存为 PNG，确保截屏区域与设计稿画布一致（移动端 375 逻辑宽）。
3. 运行（`--actual` 传截图路径）：
   ```bash
   node scripts/pixel-diff.js --expected 设计稿.png --actual 渲染截图.png
   ```

> 此端门禁力度弱于 H5（依赖人工截图质量），`SKILL.md` 已诚实标注。

### 图片输入降级

设计稿本身就是图片，直接拿它当 `--expected`，渲染截图当 `--actual`，跑 manual 模式。

## 阈值与门禁

- **`--max-diff`（门禁）**：整图差异像素占比上限。默认 `0.01`（1%）。超此 → `passed:false`、exit 1，列入待修复，Fidelity Audit 不得全 ✓。严格还原可调到 `0.005`；含大量图标/切图的复杂页可适当放宽到 `0.02`。
- **`--threshold`（灵敏度）**：单像素颜色差异判定阈值，传给 pixelmatch。默认 `0.1`，容忍字体抗锯齿等亚像素微差，避免伪差异。差异图全是细密噪点时调高到 `0.15~0.2`。

## 依赖安装

脚本**不随 skill 打包**这些依赖，运行时从消费者项目 `node_modules` 解析（找不到给安装提示）：

```bash
# diff 核心（必需）
npm i -D pngjs pixelmatch

# H5/Web 自动截图（仅 auto 模式）
npm i -D playwright && npx playwright install chromium
```

> skill 自身 `package.json` 仅以 `optionalDependencies` 声明，不影响 `install.js` 符号链接安装。

## 尺寸不一致 / 字体差异处理

- **尺寸不一致**：脚本自动把 actual 最近邻缩放到 expected 尺寸并标记 `resized:true`。注意：缩放会引入插值伪差异，**优先保证两端截图视口一致**（同 375 逻辑宽）；出现 `resized:true` 时差异占比仅供参考，需先对齐视口重截。
- **字体渲染差异**：不同浏览器/小程序引擎抗锯齿不同，会制造细密微小差异。先用默认 `threshold:0.1` 容忍；若整图被噪点淹没，调高 `threshold`，并聚焦 `topRegions` 的大块结构差异，而非全局占比。

## 结果解读与后续

- `passed:true`（diffPercent ≤ max-diff）→ 像素 diff 通过，记入 Fidelity Audit。
- `passed:false` → 看 `topRegions`（差异集中的 Top-5 区域坐标），对照 `diff.png` 红高亮定位问题区，进入 `SKILL.md §5` 第二轮定点修正（只改问题区，不全量重写）。

## 重要：diff 是测量，不替代 Spec 权威

像素 diff 用来**发现**差异、**定位**区域、**量化**还原度，但**不改变 v3 的数据权威链**：

- diff 发现某处不一致 → 仍要回 `HTML+CSS Spec` / 项目样式查根因（是单位换算错？token 没映射？还是 Spec 本身缺值需 fallback？），**不直接按像素猜改数值**。
- Spec 与视觉矛盾的白名单场景（富文本/独立背景等），diff 是辅助证据，最终仍按 `SKILL.md` 规则走图像 fallback 或待用户裁决。
