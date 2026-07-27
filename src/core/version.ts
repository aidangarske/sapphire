declare const SAPPHIRE_COMMIT: string | undefined;
declare const SAPPHIRE_CHANNEL: string | undefined;

export const VERSION = "0.3.0";

/* Baked in by `bun build --define` at compile time; absent when run from source. */
export const COMMIT = typeof SAPPHIRE_COMMIT === "string" ? SAPPHIRE_COMMIT : "";
export const CHANNEL = typeof SAPPHIRE_CHANNEL === "string" ? SAPPHIRE_CHANNEL : "source";

export function versionLine(): string {
  const detail = [CHANNEL, COMMIT].filter(Boolean).join(" ");
  return detail ? `sapphire ${VERSION} (${detail})` : `sapphire ${VERSION}`;
}
