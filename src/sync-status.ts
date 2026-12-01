/**
 * Show Callyzer's sync details for a rep's phone(s), to work out why calls aren't syncing.
 * Reads only; sends nothing.
 *
 *   npm run sync-status -- "Varsha"     # one rep (name match, case-insensitive)
 *   npm run sync-status                 # everyone, least recently synced first
 */
import { DateTime } from "luxon";
import { CallyzerClient } from "./callyzer/client.js";
import { loadConfig } from "./config.js";
import { maskNumber } from "./lib/format.js";
import { parseCallyzerDateTime, REPORT_TZ } from "./lib/time.js";
import { createLogger } from "./logger.js";
import { canonicalName } from "./report/metrics.js";

function ago(d: Date | null): string {
  if (!d) return "never / unknown";
  const mins = Math.round((Date.now() - d.getTime()) / 60_000);
  const when = DateTime.fromJSDate(d).setZone(REPORT_TZ).toFormat("d LLL, h:mm a");
  if (mins < 60) return `${when} (${mins} min ago)`;
  if (mins < 48 * 60) return `${when} (${Math.round(mins / 60)} h ago)`;
  return `${when} (${Math.round(mins / 1440)} days ago)`;
}

function advice(e: { lastSync: Date | null; uninstalled: boolean | null; battery: number | null | undefined }): string[] {
  const tips: string[] = [];
  const hours = e.lastSync ? (Date.now() - e.lastSync.getTime()) / 3_600_000 : Infinity;
  if (e.uninstalled) tips.push("Callyzer app is UNINSTALLED on this phone → reinstall Callyzer and log in.");
  else if (hours === Infinity) tips.push("Callyzer has never received a sync from this phone → check the app is installed and logged in on the registered number.");
  else if (hours > 1.5) {
    tips.push("Phone hasn't synced recently. Ask the rep to:");
    tips.push("  1. Open the Callyzer app and check it's logged in; use its sync/refresh option.");
    tips.push("  2. Settings → Apps → Callyzer → Battery → Unrestricted (Xiaomi/Oppo/Vivo/Realme: also allow Auto-start).");
    tips.push("  3. Settings → Apps → Callyzer → Permissions → allow Call logs and Phone.");
    tips.push("  4. Make sure mobile data/Wi-Fi is on and Data saver isn't blocking Callyzer; update the app from Play Store.");
  } else tips.push("Phone synced recently. If calls are still missing, the rep may be calling from another SIM/phone, or using WhatsApp calls.");
  if (typeof e.battery === "number" && e.battery <= 15) tips.push(`Battery was low (${e.battery}%) at last sync; phone may have switched off or into power saving.`);
  return tips;
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  if (!cfg.CALLYZER_API_TOKEN) throw new Error("CALLYZER_API_TOKEN is not set in .env");
  const log = createLogger("warn");
  const client = new CallyzerClient({ baseUrl: cfg.CALLYZER_BASE_URL, token: cfg.CALLYZER_API_TOKEN, log });
  const wanted = process.argv.slice(2).join(" ").trim().toLowerCase();

  const rows = (await client.listEmployees())
    .filter((e) => !wanted || canonicalName(e.empName).toLowerCase().includes(canonicalName(wanted).toLowerCase()))
    .map((e) => ({ e, lastSync: parseCallyzerDateTime(e.lastSyncReqAt), lastCall: parseCallyzerDateTime(e.lastCallAt) }))
    .sort((a, b) => (a.lastSync?.getTime() ?? 0) - (b.lastSync?.getTime() ?? 0));

  if (!rows.length) {
    console.log(wanted ? `No Callyzer employee matches "${wanted}". Check the spelling, or run without a name to list everyone.` : "No employees returned by Callyzer.");
    return;
  }
  for (const { e, lastSync, lastCall } of rows) {
    console.log(`\n${e.empName || "(no name)"}  ${maskNumber(e.empNumber)}`);
    console.log(`  Last sync:      ${ago(lastSync)}`);
    console.log(`  Last call seen: ${ago(lastCall)}`);
    console.log(`  App:            ${e.isAppUninstalled ? "UNINSTALLED" : "installed"}${e.appVersion ? `, version ${e.appVersion}` : ""}`);
    console.log(`  Phone:          ${[e.deviceModel, e.androidVersion ? `Android ${e.androidVersion}` : null].filter(Boolean).join(", ") || "unknown"}${typeof e.batteryPercentage === "number" ? `, battery ${e.batteryPercentage}% at last sync` : ""}`);
    for (const t of advice({ lastSync, uninstalled: e.isAppUninstalled, battery: e.batteryPercentage })) console.log(`  → ${t}`);
  }
  console.log("");
}

main().catch((err) => {
  console.error(`Error: ${(err as Error).message}`);
  process.exit(1);
});
