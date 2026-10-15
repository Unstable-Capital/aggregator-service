/** JSON.stringify that writes bigint as a decimal string and Error as {name, message}. */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => {
    if (typeof v === "bigint") return v.toString();
    if (v instanceof Error) return { name: v.name, message: v.message };
    return v;
  });
}

export const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export type Logger = ReturnType<typeof createLogger>;

/** Structured logger: one JSON object per line on stdout (systemd's journal keeps them). */
export function createLogger(write: (line: string) => void = (l) => process.stdout.write(l)) {
  const at = (level: "info" | "warn" | "error") => (event: string, fields: Record<string, unknown> = {}) =>
    write(`${toJson({ ts: new Date().toISOString(), level, event, ...fields })}\n`);
  return { info: at("info"), warn: at("warn"), error: at("error") };
}
