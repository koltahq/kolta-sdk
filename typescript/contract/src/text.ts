import type { Text } from "./types.js";

/** The text in `locale` ("en", "en-US", "vi"…), falling back to Vietnamese. */
export function resolveText(text: Text, locale: string): string {
  if (typeof text === "string") return text;
  const language = locale.split(/[-_]/)[0]?.toLowerCase();
  return (language === "en" ? text.en : undefined) ?? text.vi;
}
