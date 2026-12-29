import type { PluginClientContext } from "@getpaseo/plugin/client";
import { GuideSettingsScreen } from "./client/guide";
import { messages } from "./client/messages";
import { AccountsSettingsScreen } from "./client/settings";

export default function contribute(client: PluginClientContext) {
  const stopAccounts = client.addSettingsScreen({
    id: "accounts",
    title: messages.message("tabs.accounts"),
    icon: "KeyRound",
    Component: AccountsSettingsScreen,
  });
  const stopGuide = client.addSettingsScreen({
    id: "guide",
    title: messages.message("tabs.guide"),
    icon: "BookOpen",
    Component: GuideSettingsScreen,
  });
  return () => {
    stopGuide();
    stopAccounts();
  };
}
