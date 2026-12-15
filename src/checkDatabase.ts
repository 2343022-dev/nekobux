// Run inside the same service as the bot, using the same pool and credentials.
import "dotenv/config";
import { lookup } from "node:dns/promises";
import { failureCode } from "./recovery.js";

async function check(): Promise<void> {
  const raw = process.env.DATABASE_URL?.trim();
  if (!raw) throw Object.assign(new Error(), { code: "MISSING_DATABASE_URL" });
  const url = new URL(raw);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname) {
    throw Object.assign(new Error(), { code: "INVALID_DATABASE_URL" });
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  try {
    await lookup(host);
    console.info("[db-check] DNS database OK.");
  } catch (error) {
    console.error(`[db-check] DNS database gagal (${failureCode(error)}).`);
    try {
      await lookup("discord.com");
      console.info("[db-check] DNS discord.com OK. Periksa hostname database dan DNS khusus domain tersebut.");
    } catch (other) {
      console.error(`[db-check] DNS discord.com juga gagal (${failureCode(other)}). Periksa DNS dan jaringan hosting.`);
    }
    process.exitCode = 1;
    return;
  }

  const { pool } = await import("./db.js");
  try {
    // pg 8 accepts query_timeout on individual queries at runtime.
    const probe = { text: "SELECT 1", query_timeout: 10_000 };
    await pool.query(probe);
    console.info("[db-check] PostgreSQL SELECT 1 OK.");
  } finally {
    await pool.end();
  }
}

check().catch((error: unknown) => {
  const missing = error instanceof Error && /^Environment variable [A-Z_]+ wajib diisi\.$/.test(error.message);
  console.error(`[db-check] Pemeriksaan gagal. ${missing ? error.message : failureCode(error)}`);
  process.exitCode = 1;
});
