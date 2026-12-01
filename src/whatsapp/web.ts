import fs from "node:fs";
import path from "node:path";
import QRCode from "qrcode";
import wweb from "whatsapp-web.js";
import type { Logger } from "../logger.js";

const { Client, LocalAuth, MessageMedia } = wweb;

export type WaState = "starting" | "qr" | "ready" | "disconnected" | "auth_failure";

/**
 * WhatsApp Web session (whatsapp-web.js) for posting the report into a group.
 * The login is saved under DATA_DIR/wwebjs so it survives restarts (needs a persistent volume).
 */
export class WhatsAppGroupSender {
  state: WaState = "starting";
  qrDataUrl: string | null = null;
  me: string | null = null;
  lastError: string | null = null;
  private client: InstanceType<typeof Client> | null = null;
  private restarting = false;
  private stopped = false;

  constructor(
    private readonly dataDir: string,
    private readonly executablePath: string | undefined,
    private readonly log: Logger,
    private readonly showBrowser = false,
  ) {}

  /** Screenshot of the WhatsApp Web page saved when start-up fails (shown on the status page). */
  get debugScreenshotPath(): string {
    return path.join(this.dataDir, "whatsapp-debug.png");
  }

  async start(): Promise<void> {
    const sessionDir = path.join(this.dataDir, "wwebjs");
    removeStaleChromeLocks(sessionDir);
    const client = new Client({
      authStrategy: new LocalAuth({ dataPath: sessionDir }),
      // WhatsApp Web can take well over 30s to load on a slow connection.
      authTimeoutMs: 180_000,
      puppeteer: {
        headless: !this.showBrowser,
        protocolTimeout: 300_000,
        executablePath: this.executablePath,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
          "--disable-gpu",
          "--no-first-run",
          // Keep WhatsApp Web at full speed when its window is minimised or covered.
          "--disable-background-timer-throttling",
          "--disable-backgrounding-occluded-windows",
          "--disable-renderer-backgrounding",
        ],
      },
    });
    this.client = client;
    this.state = "starting";

    client.on("qr", async (qr: string) => {
      this.state = "qr";
      this.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
      this.log.info("WhatsApp needs login: open the status page and scan the QR code");
    });
    client.on("authenticated", () => this.log.info("WhatsApp authenticated"));
    client.on("ready", () => {
      this.state = "ready";
      this.qrDataUrl = null;
      this.lastError = null;
      const wid = client.info?.wid?.user ?? "";
      this.me = wid ? `••••${wid.slice(-4)}` : null;
      this.log.info({ me: this.me }, "WhatsApp ready");
    });
    client.on("auth_failure", (msg: string) => {
      this.state = "auth_failure";
      this.lastError = `Login failed: ${msg}`;
      this.log.error({ msg }, "WhatsApp auth failure");
    });
    client.on("disconnected", (reason: string) => {
      this.state = "disconnected";
      this.lastError = `Disconnected: ${reason}`;
      this.log.warn({ reason }, "WhatsApp disconnected; restarting session in 30s");
      void this.restart(30_000);
    });

    try {
      await client.initialize();
      // The control connection to WhatsApp's Chromium can drop (e.g. after the PC sleeps) while
      // the window stays open. whatsapp-web.js doesn't notice, so watch for it and reconnect.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (client as any).pupBrowser?.once("disconnected", () => {
        if (this.client !== client || this.stopped || this.restarting) return;
        this.state = "disconnected";
        this.lastError = "Lost the connection to WhatsApp's browser";
        this.log.warn("WhatsApp browser connection lost; restarting session in 10s");
        void this.restart(10_000);
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.state = "disconnected";
      this.lastError = `Could not start WhatsApp: ${msg}`;
      this.log.error({ err: msg }, "WhatsApp initialize failed; retrying in 60s");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (client as any).pupPage?.screenshot({ path: this.debugScreenshotPath }).catch(() => undefined);
      await this.closeBrowser();
      void this.restart(60_000);
    }
  }

  /** Fully shuts the browser so its profile folder is free for the next attempt. */
  private async closeBrowser(): Promise<void> {
    const c = this.client;
    if (!c) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const browser = (c as any).pupBrowser;
    await c.destroy().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    try {
      browser?.process()?.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }

  private async restart(delayMs: number): Promise<void> {
    if (this.restarting) return;
    this.restarting = true;
    await new Promise((r) => setTimeout(r, delayMs));
    try {
      await this.closeBrowser();
    } finally {
      this.restarting = false;
    }
    await this.start();
  }

  /** Logs the WhatsApp account out (removes the saved session) — a new QR scan is then required. */
  async logout(): Promise<void> {
    await this.client?.logout().catch(() => undefined);
  }

  async groupNames(): Promise<string[]> {
    if (this.state !== "ready" || !this.client) return [];
    const chats = await this.client.getChats();
    return chats.filter((c) => c.isGroup).map((c) => c.name).sort((a, b) => a.localeCompare(b));
  }

  /** True when WhatsApp is logged in and its browser can still be controlled. */
  get browserConnected(): boolean {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const browser = (this.client as any)?.pupBrowser;
    return Boolean(browser?.isConnected?.());
  }

  /** Posts the PNG with a caption into the group with this exact name (case-insensitive). */
  async sendToGroup(groupName: string, png: Buffer, caption: string, filename: string): Promise<void> {
    if (!groupName.trim()) throw new Error("Group name is not configured");
    // WhatsApp Web sometimes reloads itself (mostly in the first minutes after start-up), which aborts
    // whatever the bot was doing with "Execution context was destroyed". Wait and try again.
    const transient =
      /execution context was destroyed|target closed|detached frame|session closed|cannot find context|not connected|lost the connection|protocol error|connection closed|timed out/i;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.sendOnce(groupName, png, caption, filename);
        return;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (attempt >= 4 || !transient.test(msg)) throw e;
        this.log.warn({ attempt, err: msg }, "WhatsApp Web was busy/reloading; retrying send in 15s");
        this.recoverFromSendError(e); // reopen the session if the page is stuck, instead of retrying the same page
        await new Promise((r) => setTimeout(r, 15_000));
        await this.waitUntilReady(180_000);
      }
    }
  }

  private async waitUntilReady(timeoutMs: number): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (this.state === "ready" && this.client) {
        const s = await this.client.getState().catch(() => null);
        if (s === "CONNECTED") return;
      }
      await new Promise((r) => setTimeout(r, 3_000));
    }
  }

  private async sendOnce(groupName: string, png: Buffer, caption: string, filename: string): Promise<void> {
    if (this.state !== "ready" || !this.client) throw new Error(`WhatsApp is not connected (state: ${this.state})`);
    if (!this.browserConnected) {
      this.state = "disconnected";
      void this.restart(0);
      throw new Error("Lost the connection to WhatsApp's browser; reconnecting (the send is retried automatically)");
    }
    const chats = await this.client.getChats();
    const wanted = groupName.trim().toLowerCase();
    const group = chats.find((c) => c.isGroup && c.name.trim().toLowerCase() === wanted);
    if (!group) throw new Error(`WhatsApp group "${groupName}" not found for this number (check the exact name on the status page)`);
    const media = new MessageMedia("image/png", png.toString("base64"), filename);
    await this.client.sendMessage(group.id._serialized, media, { caption });
  }

  /**
   * Called when a send fails. If WhatsApp Web itself is stuck (page reloaded, frozen, detached),
   * retrying on the same page fails forever, so reopen the session; the next retry then works.
   */
  recoverFromSendError(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/timed out|Execution context was destroyed|detached Frame|Target closed|Session closed|Protocol error|Connection closed/i.test(msg)) return;
    if (this.restarting || this.state !== "ready") return;
    this.log.warn({ err: msg }, "WhatsApp Web looks stuck; restarting the session");
    this.state = "disconnected";
    this.lastError = `WhatsApp Web was stuck: ${msg.slice(0, 120)}`;
    void this.restart(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.closeBrowser();
  }
}

/** Chromium refuses to start if a previous container left its profile lock behind. */
function removeStaleChromeLocks(dir: string): void {
  if (!fs.existsSync(dir)) return;
  const walk = (d: string, depth: number) => {
    if (depth > 4) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (["SingletonLock", "SingletonSocket", "SingletonCookie", "lockfile"].includes(e.name)) {
        try {
          fs.rmSync(p, { force: true });
        } catch {
          /* still held by a running browser (Windows); the retry will report it */
        }
      }
      else if (e.isDirectory()) walk(p, depth + 1);
    }
  };
  walk(dir, 0);
}
