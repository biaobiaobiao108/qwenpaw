import type { ThemeConfig as AntThemeConfig } from "antd";

export type BailianToken = Record<string, string | number | boolean>;

/**
 * Builds the antd theme formerly produced by @agentscope-ai/design's
 * generateThemeByToken over its bailian palettes, so the console keeps
 * its current appearance without depending on the design package.
 */
export function buildTheme(
  token: BailianToken,
  darkMode: boolean,
): AntThemeConfig {
  const invisible = "rgba(0,0,0,0)";
  const text = (key: string) => token[key] as string;
  return {
    cssVar: true,
    hashed: false,
    // darkMode is a design-library extension kept for parity with the generated theme
    darkMode,
    token: {
      borderRadiusXS: 2,
      borderRadiusSM: 4,
      borderRadius: 6,
      borderRadiusLG: 8,
      borderRadiusXL: 12,
      borderRadiusFull: 999,
      footnoteRegular: "normal 12px/20px inherit",
      footnoteMedium: "500 12px/20px inherit",
      footnoteSystemMonospace: "normal 12px/20px Menlo, monospace",
      bodyFormTitle: "500 13px/20px inherit",
      bodyRegular: "normal 14px/24px inherit",
      bodyMedium: "500 14px/24px inherit",
      bodyCode: "normal 14px/24px Menlo, monospace",
      h5Regular: "normal 16px/28px inherit",
      h5Medium: "500 16px/28px inherit",
      h4Medium: "500 18px/32px inherit",
      h3Medium: "500 20px/36px inherit",
      h2Medium: "500 24px/44px inherit",
      h1Medium: "500 32px/48px inherit",
      ...token,
    },
    components: {
      Alert: {
        colorErrorBorder: invisible,
        colorInfoBorder: invisible,
        colorSuccessBorder: invisible,
        colorWarningBorder: invisible,
        colorInfoBg: text("colorInfoBg"),
        borderRadiusLG: 0,
        defaultPadding: "8px 20px",
        fontSize: 12,
        lineHeight: "20px",
      },
      Badge: { indicatorHeight: 16, textFontSize: 10 },
      Breadcrumb: { separatorMargin: 4, lastItemColor: text("colorText") },
      Button: {
        contentFontSizeSM: 12,
        defaultHoverBg: text("colorFillSecondary"),
        defaultHoverBorderColor: text("colorBorderSecondary"),
        defaultHoverColor: text("colorText"),
        defaultActiveBg: text("colorFillSecondary"),
        defaultActiveBorderColor: text("colorBorderSecondary"),
        defaultActiveColor: text("colorText"),
        defaultGhostColor: text("colorText"),
        defaultGhostBorderColor: "transparent",
        dangerShadow: "none",
        defaultShadow: "none",
        primaryShadow: "none",
      },
      DatePicker: {
        paddingInline: 8,
        colorBgBase: text("colorBgBase"),
        colorBgContainerDisabled: text("colorFillTertiary"),
      },
      Dropdown: {
        paddingBlock: 4,
        controlPaddingHorizontal: 8,
        controlItemBgHover: text("colorFillTertiary"),
      },
      Progress: {
        remainingColor: text("colorPrimaryBg"),
        defaultColor: text("colorPrimary"),
      },
      Input: {
        colorBgBase: text("colorBgBase"),
        colorBgContainerDisabled: text("colorFillTertiary"),
      },
      InputNumber: {
        colorBgBase: text("colorBgBase"),
        colorBgContainerDisabled: text("colorFillTertiary"),
      },
      Select: {
        colorBgBase: text("colorBgBase"),
        selectorBg: text("colorBgBase"),
        colorBgContainerDisabled: text("colorFillTertiary"),
      },
      Skeleton: {
        paragraphLiHeight: 24,
        paragraphMarginTop: 16,
        blockRadius: 8,
      },
      Slider: {
        railBg: text("colorPrimaryBg"),
        railHoverBg: text("colorPrimaryBgHover"),
        trackBg: text("colorPrimary"),
        trackHoverBg: text("colorPrimary"),
        handleColor: text("colorPrimary"),
        railSize: 8,
        handleSize: 12,
        handleSizeHover: 12,
      },
      Segmented: {
        itemSelectedBg: text("colorBgBase"),
        trackPadding: 4,
        controlHeight: 40,
        controlHeightLG: 42,
        itemHoverBg: "unset",
      },
      Steps: { iconSize: 20, iconFontSize: 12, titleLineHeight: 20 },
      Modal: {
        headerBg: text("colorBgBase"),
        contentBg: text("colorBgBase"),
        titleFontSize: 16,
        controlHeight: 20,
      },
      Tooltip: { sizePopupArrow: 0 },
      Popover: { sizePopupArrow: 0 },
      Table: { cellPaddingInline: 20 },
      Form: { itemMarginBottom: 20 },
      Collapse: { contentPadding: "8px 12px", headerPadding: "4px 12px" },
      Descriptions: {
        colonMarginRight: 10,
        verticalLabelPaddingBottom: 4,
        verticalContentPaddingBottom: 24,
      },
      Switch: {
        handleBg: text("colorBgContainer"),
        trackHeight: 24,
        handleSize: 20,
        trackHeightSM: 20,
        handleSizeSM: 16,
        trackMinWidth: 44,
        trackMinWidthSM: 32,
      },
    },
    checkbox: { style: { fontWeight: "500" } },
    radio: { style: { fontWeight: "500" } },
  } as unknown as AntThemeConfig;
}
