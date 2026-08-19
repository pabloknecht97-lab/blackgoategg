# 申根随行 — Schengen Go

申根旅行随身工具 PWA：离线应急卡 · 证件保险柜 · 退税跟踪 · 挪威过路费

**随行宠物**：玄凤鹦鹉「小玄」是随行助手（首页问候、到期提醒、保险柜看门、空状态引导），熊猫「花花」是旅客本人。漫画风形象由 xAI 图片 API 生成（统一 prompt 风格块保证两只同画风），每个形象含睁眼/闭眼两帧；生成脚本 `scripts/travel-pets-gen.py`，切帧抠透明脚本 `scripts/travel-pets-cut.py`，成品在 `assets/pets/`（`raw/` 内是原始生成图）。动画（眨眼帧切换 + 待机浮动）在 `style.css` 的「随行宠物」一节。

## 模块

| 模块 | 说明 | 加密 |
|------|------|------|
| 🆘 **应急卡** | 德国/挪威紧急号码、中国使馆、离线求助短语（中/英/德/挪） | 无需解锁 |
| 🔐 **证件保险柜** | 护照/签证/保险单拍照加密存储，PIN 锁，AES-256-GCM | WebCrypto |
| 💰 **退税跟踪** | 退税单录入，Global Blue/Planet 等状态追踪，**到期提醒**，**汇率参考**，**退款方式选择** | 明文（照片） |
| 🚗 **挪威过路费** | AutoPASS 费率查询，**费用估算**，16 条常见路段（城市环/高速/隧道/渡轮），**租车套餐对比** | 明文 |

## 增强功能详情

### 💰 退税跟踪（增强版）

- 退税单号录入
- 退款方式选择（信用卡 / 机场现金 / 支付宝）
- **90 天有效期倒计时**：14 天内变红警告，30 天内橙色提醒
- **汇率提示**：推进到"已投递"状态时弹出汇率提醒，信用卡 vs 现金的选择参考

### 🚗 挪威过路费

- 16 条预置收费路段，涵盖：
  - 🏙️ 城市环：Oslo / Bergen / Trondheim / Førde
  - 🛣️ 高速公路：E6 / E18 / E39（含渡轮）
  - ⛰️ 隧道桥梁：Ryfast / Hardanger / Atlanterhavstunnelen 等
  - ⛴️ 汽车渡轮
- 燃油车 vs 电动车双费率
- 高峰时段附加费
- 自动计算总费用
- **租车套餐对比表**：Hertz / Sixt / Avis / Europcar / AutoPASS 自购 tag，根据行程天数直接对比实际费用

## 部署

### 方式一：静态托管（推荐）

把整个 `travel-kit/` 目录上传到任意静态服务器：

```bash
# Nginx / Caddy / GitHub Pages / Vercel / Netlify
# 访问 https://你的域名/travel-kit/
```

Safari 打开 → 分享菜单 → **添加到主屏幕** → 全屏离线 PWA。

### 方式二：本地预览

```bash
cd d:/BlackGoatEgg/travel-kit

# 有 Python 的话：
python -m http.server 8080

# 有 Node 的话：
npx serve .
```

浏览器打开 `http://localhost:8080`。

> ⚠️ `file://` 协议直接打开 `index.html` 可以看 UI，但 Service Worker（离线功能）和相机调用需要 HTTP 服务。

## 技术栈

- 纯原生 HTML/CSS/JS（零依赖，约 1600 行 JS）
- IndexedDB 本地持久化
- Web Crypto API (AES-256-GCM + PBKDF2)
- Service Worker 离线缓存
- 暗色模式自适应

## 隐私

**所有数据只保存在当前浏览器，不上传任何服务器。** 关闭 PWA 或清除浏览器数据后即丢失，建议定期备份。
