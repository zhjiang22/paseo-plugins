import type { ReactNode } from "react";
import { LocalePreferenceContext } from "./i18n.ts";
import { useLocalePreference } from "./locale-preference.ts";

export function ImI18nProvider({ children }: { children: ReactNode }) {
  const [preference] = useLocalePreference();
  return <LocalePreferenceContext.Provider value={preference}>{children}</LocalePreferenceContext.Provider>;
}
