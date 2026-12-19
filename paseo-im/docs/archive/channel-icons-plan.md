# 渠道品牌图标方案（归档）

状态：已归档并实施（2026-12-18）。

## 目标

把 IM 主屏 12 个渠道从通用 Lucide 图标换成更接近各 IM 品牌的内联 SVG，免费且不依赖宿主品牌图标集。

## 结论

- 放弃 Lucide 渠道图标；新增 `client/channel-icons.ts`，按 `ChannelId` 提供内联 SVG，`client/screen.tsx` 改用 `<Icon icon={channelIcon(spec.id, spec.icon)} />`。
- 图标来源：
  - Simple Icons CC0 path：微信、QQ、Telegram、Discord、WhatsApp；
  - 自绘/内联识别矢量：飞书、钉钉、企业微信、Slack、iMessage、Matrix。
- 单色品牌用 `currentColor`，由 `CHANNEL_ICON_TINTS` 按渠道传品牌色（`channelIconTint()`）；多色品牌保留品牌原色、不设 tint。
- 光学尺寸：`CHANNEL_ICON_SIZES` 按图形留白给 18–25px（`channelIconSize()`）；`wecom-app` 在 WeCom 标识上叠加应用角标，复用同一 SVG 常量。
- `shared/channels.ts` 的 `icon` 保留为宿主 Lucide fallback；未知渠道回退 `MessageCircle`。
- 第三方声明：`THIRD_PARTY_NOTICES.md` 增加 Simple Icons CC0 与商标归属说明。
- 测试：`tests/client-channel-icons.test.ts` 用宿主 `findSvgIconProblem` 校验全部 12 个 SVG，覆盖 fallback 与重复 id。
- 约束：单个 SVG ≤ 64 KiB，`<svg>` 开头，无 script/style/foreignObject/事件属性/外部 href。

## 风险

- 多色图标在深色主题对比度需实机确认。
- `wecom` 与 `wecom-app` 共用企业微信标识，如后续区分可补充单独矢量。
- 品牌标识仅用于渠道识别，商标权归各厂商。
