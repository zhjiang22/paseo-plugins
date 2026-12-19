import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { ImScreen } from "./client/screen.tsx";
import { ImLanguageScreen, ImSettingsScreen } from "./client/settings-screen.tsx";
import { ImI18nProvider } from "./client/i18n-provider.tsx";
import { imMessages, useImI18n } from "./client/i18n.ts";
import { IM_LOGO_SVG } from "./client/logo.ts";

function ImItem(props: PluginSidebarItemProps) {
  const { t } = useImI18n();
  return (
    <SidebarRow
      icon={{ svg: IM_LOGO_SVG }}
      label={t("nav.title")}
      active={props.currentScreen?.screenId === "im"}
      onPress={() => props.openScreen({ screenId: "im" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const removers = [
    client.addScreen({
      id: "im",
      title: imMessages.message("nav.title"),
      Component: (props) => (
        <ImI18nProvider>
          <ImScreen {...props} client={client} />
        </ImI18nProvider>
      ),
    }),
    client.addSidebarHeaderItem({
      id: "im",
      title: imMessages.message("nav.title"),
      Component: (props) => (
        <ImI18nProvider>
          <ImItem {...props} />
        </ImI18nProvider>
      ),
    }),
    client.addSettingsScreen({
      id: "im-settings",
      title: imMessages.message("settings.title"),
      icon: "Settings",
      Component: (props) => (
        <ImI18nProvider>
          <ImSettingsScreen {...props} />
        </ImI18nProvider>
      ),
    }),
    client.addSettingsScreen({
      id: "im-language",
      title: imMessages.message("language.title"),
      icon: "Languages",
      Component: (props) => (
        <ImI18nProvider>
          <ImLanguageScreen {...props} />
        </ImI18nProvider>
      ),
    }),
    client.addCommandCenterItem({
      id: "im",
      title: imMessages.message("nav.commandTitle"),
      icon: { svg: IM_LOGO_SVG },
      context: "global",
      keywords: [
        "im",
        "bot",
        "机器人",
        "telegram",
        "feishu",
        "wechat",
        "weixin",
        "dingtalk",
        "wecom",
        "slack",
        "discord",
        "whatsapp",
        "matrix",
      ],
      onSelect: (context) => context.openScreen({ screenId: "im" }),
    }),
    client.addCommandCenterItem({
      id: "im-settings",
      title: imMessages.message("settings.title"),
      icon: "Settings",
      context: "global",
      keywords: ["im", "settings", "配置", "设置", "bot", "机器人"],
      onSelect: (context) => context.openSettings("im-settings"),
    }),
  ];
  return () => {
    for (const remove of removers) remove();
  };
}
