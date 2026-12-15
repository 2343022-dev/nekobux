import timers from "node:timers/promises";

const temporary = new Set([
  "EAI_AGAIN", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EHOSTUNREACH",
  "ENETUNREACH", "EPIPE", "08000", "08001", "08003", "08006",
  "53300", "57P01", "57P02", "57P03"
]);

// Only report stable codes. Raw connection errors can contain secrets.
export function failureCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error &&
      typeof error.code === "string" && /^[A-Z0-9_]{3,40}$/.test(error.code)) {
    return error.code;
  }
  if (error instanceof AggregateError && error.errors.length) {
    const codes = error.errors.map(failureCode);
    return codes.find(code => !temporary.has(code)) ?? codes[0]!;
  }
  if (error instanceof Error) {
    if (/^(Connection terminated due to connection timeout|timeout exceeded when trying to connect|timeout expired)$/i.test(error.message)) {
      return "ETIMEDOUT";
    }
    if (error.message === "Connection terminated unexpectedly") return "ECONNRESET";
    if (error.cause instanceof Error && error.cause !== error) return failureCode(error.cause);
  }
  return "UNKNOWN";
}

export function isTemporary(error: unknown): boolean {
  return temporary.has(failureCode(error));
}

// initDatabase uses IF NOT EXISTS. Never use this loop to replay a payout,
// a Discord message or a non-idempotent transaction.
export async function waitForDatabase(
  initialize: () => Promise<void>,
  signal: AbortSignal
): Promise<boolean> {
  let delay = 2000;
  let retries = 0;
  while (!signal.aborted) {
    try {
      await initialize();
      if (retries && !signal.aborted) console.info("[db-startup] Koneksi database pulih.");
      return !signal.aborted;
    } catch (error) {
      if (signal.aborted) return false;
      if (!isTemporary(error)) throw error;
      retries++;
      console.warn(`[db-startup] ${failureCode(error)}. Coba lagi dalam ${delay / 1000} detik.`);
      try {
        await timers.setTimeout(delay, undefined, { signal });
      } catch (cause) {
        if (signal.aborted) return false;
        throw cause;
      }
      delay = Math.min(delay * 2, 60_000);
    }
  }
  return false;
}

// Schedule after completion so jobs never overlap. A stop during an active
// job must not create a new timer in its finally block.
export function scheduleJob(
  name: string,
  work: () => Promise<void>,
  intervalMs: number
): () => void {
  const normal = Math.max(5000, Math.min(2_147_483_647, Math.floor(intervalMs)));
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let failures = 0;
  let lastCode = "";
  const run = async (): Promise<void> => {
    let delay = normal;
    try {
      await work();
      if (failures && !stopped) console.info(`[${name}] Tugas kembali berjalan.`);
      failures = 0;
      lastCode = "";
    } catch (error) {
      if (stopped) return;
      const code = failureCode(error);
      failures++;
      if (isTemporary(error)) {
        const initial = Math.min(normal, 30_000);
        delay = Math.min(300_000, initial * 2 ** Math.min(failures - 1, 6));
      }
      if (lastCode !== code || failures <= 3 || failures % 5 === 0) {
        console.error(`[${name}] ${code}. Gagal ${failures} kali, ulang dalam ${Math.ceil(delay / 1000)} detik.`);
      }
      lastCode = code;
    } finally {
      if (!stopped) timer = setTimeout(() => void run(), delay);
    }
  };
  void run();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
