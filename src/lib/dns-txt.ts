import { resolveTxt } from "node:dns/promises";

/** TXT records at a host, each joined into one string. No records (or no such name) is an empty list. */
async function lookup(host: string): Promise<string[]> {
  try {
    return (await resolveTxt(host)).map((parts) => parts.join(""));
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "ENOTFOUND" || code === "ENODATA" || code === "ENONAME" || code === "NXDOMAIN") return [];
    throw new Error(`Couldn't look up DNS for ${host} (${code ?? "error"}) — try again in a minute`);
  }
}

/** Swappable in tests. */
export const dnsTxt = { lookup };
