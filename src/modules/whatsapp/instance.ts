import makeWASocket, {
    DisconnectReason,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    makeCacheableSignalKeyStore,
    WASocket,
    ConnectionState,
    WAVersion
} from "@whiskeysockets/baileys";
import { prisma } from "@/lib/prisma";
import { usePrismaAuthState } from "./auth/usePrismaAuthState";
import { Server } from "socket.io";
import pino from "pino";
import { bindSessionStore } from "./store";
import { syncGroups } from "./store/groups";
import { bindContactSync } from "./store/contacts";
import { bindAutoReply } from "./store/autoreply";
import { bindPpGuard } from "./store/ppguard";
import { antispam } from "./antispam";
import { logger } from "@/lib/logger";

const MAX_RECONNECT_ATTEMPTS = 10;
const WA_VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
let cachedWaVersion: { version: WAVersion; fetchedAt: number } | null = null;

async function resolveWhatsAppVersion(forceRefresh = false): Promise<WAVersion> {
    const now = Date.now();
    if (!forceRefresh && cachedWaVersion && (now - cachedWaVersion.fetchedAt) < WA_VERSION_CACHE_TTL_MS) {
        return cachedWaVersion.version;
    }

    // Fetch live client_revision directly from WhatsApp Web (https://web.whatsapp.com/sw.js)
    // Prevents HTTP 405 Connection Failure when Baileys' static version lags behind WhatsApp servers.
    try {
        const waWeb = await fetchLatestWaWebVersion();
        if (waWeb.isLatest && Array.isArray(waWeb.version) && waWeb.version.length === 3) {
            cachedWaVersion = { version: waWeb.version, fetchedAt: now };
            logger.info("Instance", `Resolved live WhatsApp Web version: ${waWeb.version.join(".")}`);
            return waWeb.version;
        }
        logger.warn("Instance", `fetchLatestWaWebVersion returned non-latest (${waWeb.version?.join(".")}):`, waWeb.error);
    } catch (err) {
        logger.warn("Instance", "fetchLatestWaWebVersion failed, trying fallbacks:", err);
    }

    if (cachedWaVersion) {
        logger.info("Instance", `Using cached WhatsApp Web version: ${cachedWaVersion.version.join(".")}`);
        return cachedWaVersion.version;
    }

    const baileys = await fetchLatestBaileysVersion();
    logger.warn("Instance", `Falling back to Baileys version: ${baileys.version.join(".")}`);
    return baileys.version;
}

export class WhatsAppInstance {
    socket: WASocket | null = null;
    qr: string | null = null;
    rq: string | null = null;
    status: string = "DISCONNECTED";
    sessionId: string;
    userId: string;
    io: Server;
    config: any = {};
    startTime: Date | null = null;
    pairingCode: string | null = null;

    isStopped: boolean = false;
    private reconnectCount: number = 0;
    /** Called when instance auto-stops or logs out — lets manager remove it from Map */
    onRemovedFromManager: (() => void) | null = null;

    constructor(sessionId: string, userId: string, io: Server) {
        this.sessionId = sessionId;
        this.userId = userId;
        this.io = io;
    }

    isReady(): boolean {
        return this.status === "CONNECTED" && !!this.socket;
    }

    async init(forceVersionRefresh = false) {
        this.isStopped = false;

        // Clean up previous socket if one exists to prevent ghost connections and listener leaks
        if (this.socket) {
            try {
                this.socket.ws?.removeAllListeners("CB:status");
                this.socket.ev.removeAllListeners("connection.update");
                this.socket.ev.removeAllListeners("creds.update");
                this.socket.end(undefined);
            } catch (e) {
                // ignore
            }
            this.socket = null;
        }

        const sessionData = await prisma.session.findUnique({
            where: { sessionId: this.sessionId },
            include: { botConfig: true }
        });
        if (!sessionData) {
            logger.warn("Instance", `Session ${this.sessionId} not found in DB, aborting init`);
            return;
        }
        this.config = sessionData?.config || {};
        const botConfig = (sessionData as any)?.botConfig;

        const { state, saveCreds } = await usePrismaAuthState(this.sessionId);
        const version = await resolveWhatsAppVersion(forceVersionRefresh);

        this.socket = makeWASocket({
            version,
            logger: pino({ level: process.env.BAILEYS_LOG_LEVEL || "error" }) as any,
            printQRInTerminal: false,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, pino({ level: process.env.BAILEYS_LOG_LEVEL || "error" }) as any),
            },
            browser: ["Ubuntu", "Chrome", "20.0.04"],
            markOnlineOnConnect: botConfig?.alwaysOnline ?? true,
            syncFullHistory: true,
            shouldSyncHistoryMessage: () => true,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 30000,
            getMessage: async (key) => {
                if (!key.id) return undefined;
                try {
                    const msg = await prisma.message.findFirst({
                        where: {
                            keyId: key.id,
                            session: { sessionId: this.sessionId }
                        },
                        select: { content: true }
                    });
                    if (msg) {
                        return {
                            conversation: msg.content || ""
                        };
                    }
                } catch {
                    // ignore
                }
                return undefined;
            }
        });

        // CRITICAL FIX: Acknowledge top-level <status> stanzas from WhatsApp servers.
        // Baileys 7.0.0-rc.9 does not register a CB:status handler, leaving status stanzas unacked.
        // Without this ACK, WhatsApp stalls incoming message delivery and drops the stream every ~50 min
        // with <stream:error><ack class="status" .../></stream:error> (code 500).
        const currentSock = this.socket;
        currentSock.ws.on("CB:status", async (node: any) => {
            try {
                if (typeof (currentSock as any).sendMessageAck === "function") {
                    await (currentSock as any).sendMessageAck(node);
                }
            } catch (err) {
                logger.warn("Instance", `Failed to ACK status stanza ${node?.attrs?.id || ""}:`, err);
            }
        });

        // Apply Anti-Spam Wrapper to sendMessage safely
        const originalSendMessage = this.socket.sendMessage.bind(this.socket);
        const sessionId = this.sessionId;
        this.socket.sendMessage = async function (jid: string, content: any, options?: any) {
            try {
                await Promise.race([
                    antispam.enqueue(sessionId, jid, content),
                    new Promise((resolve) => setTimeout(resolve, 2000))
                ]);
            } catch (err) {
                logger.warn("Instance", `Antispam enqueue skipped for ${jid}:`, err);
            }
            return originalSendMessage(jid, content, options);
        } as any;

        // Bind Contact Sync first so LID<->Phone mappings and device contact names are ready
        bindContactSync(this.socket, this.sessionId, this.io);

        // Bind Store for DB Sync
        bindSessionStore(this.socket, this.sessionId, this.io);

        this.socket.ev.on("creds.update", saveCreds);

        this.socket.ev.on("connection.update", async (update) => {
            await this.handleConnectionUpdate(update);
        });
    }

    async handleConnectionUpdate(update: Partial<ConnectionState>) {
        const { connection, lastDisconnect, qr } = update;

        try {
            if (qr) {
                if (this.isStopped) return;
                // Reset reconnect count on new QR (user is re-scanning)
                this.reconnectCount = 0;
                this.qr = qr;
                this.status = "SCAN_QR";

                this.io?.to(this.sessionId).emit("connection.update", { status: this.status, qr });

                await prisma.session.update({
                    where: { sessionId: this.sessionId },
                    data: { qr, status: "SCAN_QR" }
                });
            }

            if (connection === "close") {
                const code = (lastDisconnect?.error as any)?.output?.statusCode;
                const isLoggedOut = code === DisconnectReason.loggedOut;

                if (isLoggedOut) {
                    // Do NOT purge credentials automatically!
                    // A transient 401 often happens during server restarts, socket collisions, or temporary network drops.
                    // Keep credentials so user or server can reconnect without re-scanning QR.
                    this.status = "DISCONNECTED";
                    this.socket = null;
                    this.config = {};
                    this.io?.to(this.sessionId).emit("connection.update", { status: "DISCONNECTED", qr: null });

                    logger.warn("Instance", `Session ${this.sessionId} closed with code 401. Preserving credentials in database for safe reconnect.`);
                    try {
                        await prisma.session.update({
                            where: { sessionId: this.sessionId },
                            data: { status: "DISCONNECTED", qr: null }
                        });
                    } catch (e) { /* ignore */ }

                    // Remove dead socket from memory manager
                    this.onRemovedFromManager?.();
                    return;
                }

                if (this.isStopped) {
                    // Explicitly stopped: preserve creds for restart
                    this.status = "STOPPED";
                    this.socket = null;
                    this.reconnectCount = 0;
                    this.io?.to(this.sessionId).emit("connection.update", { status: "STOPPED", qr: null });

                    await prisma.session.update({
                        where: { sessionId: this.sessionId },
                        data: { status: "STOPPED", qr: null }
                    }).catch(() => {});
                    logger.warn("Instance", `Session ${this.sessionId} stopped. Credentials preserved.`);

                    // Remove from memory manager
                    const { waManager } = require("./manager");
                    waManager.removeInstance(this.sessionId);
                    return;
                }

                // If restart required (e.g. status code 515), Baileys demands a new connection as part of normal handshake
                const isRestartRequired = code === DisconnectReason.restartRequired || code === 515;
                if (isRestartRequired) {
                    logger.info("Instance", `Session ${this.sessionId} requires restart (status 515/restartRequired). Reconnecting immediately...`);
                    this.status = "CONNECTING";
                    this.io?.to(this.sessionId).emit("connection.update", { status: "CONNECTING", qr: null });
                    setTimeout(() => {
                        if (!this.isStopped) this.init();
                    }, 1000);
                    return;
                }

                // Unexpected disconnect: retry with limit
                this.reconnectCount++;
                const remaining = MAX_RECONNECT_ATTEMPTS - this.reconnectCount + 1;

                if (remaining > 0) {
                    this.status = "DISCONNECTED";
                    this.io?.to(this.sessionId).emit("connection.update", { status: "DISCONNECTED", qr: null });
                    await prisma.session.update({
                        where: { sessionId: this.sessionId },
                        data: { status: "DISCONNECTED", qr: null }
                    }).catch(() => {});

                    const isVersionRejected = code === 405;
                    if (isVersionRejected) {
                        cachedWaVersion = null;
                    }

                    logger.warn("Instance",
                        `Session ${this.sessionId} disconnected (code: ${code}). Reconnecting (${this.reconnectCount}/${MAX_RECONNECT_ATTEMPTS})...`
                    );
                    setTimeout(() => {
                        if (!this.isStopped) this.init(isVersionRejected);
                    }, 3000);
                } else {
                    // Max retries exceeded — stop auto-reconnecting loop, but keep credentials safe!
                    this.status = "DISCONNECTED";
                    this.socket = null;
                    this.reconnectCount = 0;
                    this.isStopped = true; // prevent infinite auto-retry
                    this.io?.to(this.sessionId).emit("connection.update", { status: "DISCONNECTED", qr: null });

                    await prisma.session.update({
                        where: { sessionId: this.sessionId },
                        data: { status: "DISCONNECTED", qr: null }
                    }).catch(() => {});
                    logger.warn("Instance",
                        `Session ${this.sessionId} max reconnects (${MAX_RECONNECT_ATTEMPTS}) reached. Auto-stopped retry. Credentials preserved.`
                    );

                    // Remove from memory manager
                    this.onRemovedFromManager?.();
                }
            }

            if (connection === "open") {
                // Connected — reset reconnect count
                this.reconnectCount = 0;
                this.isStopped = false;
                this.status = "CONNECTED";
                this.qr = null;
                this.startTime = new Date();

                this.io?.to(this.sessionId).emit("connection.update", { status: "CONNECTED", qr: null });

                // Flush Baileys event buffer to ensure all incoming messages are dispatched immediately
                try {
                    this.socket?.ev.flush();
                } catch (e) {
                    // ignore
                }

                try {
                    await syncGroups(this.socket as WASocket, this.sessionId);
                } catch (e) {
                    logger.error("Instance", "Group sync failed:", e);
                }

                bindAutoReply(this.socket as WASocket, this.sessionId);
                bindPpGuard(this.socket as WASocket, this.sessionId);

                await prisma.session.update({
                    where: { sessionId: this.sessionId },
                    data: { status: "CONNECTED", qr: null }
                });

                logger.success("Instance", `Session ${this.sessionId} connected and synced successfully`);
            }
        } catch (error: any) {
            if (error.code === 'P2025') {
                logger.warn("Instance", `Session ${this.sessionId} record not found during update. Stopping.`);
                this.socket?.end(undefined);
                this.socket = null;
            } else {
                logger.error("Instance", "Error in handleConnectionUpdate:", error);
            }
        }
    }

    async requestPairingCode(phoneNumber: string) {
        if (!this.socket) {
            throw new Error("Socket not initialized");
        }

        try {
            const cleanNumber = phoneNumber.replace(/[^0-9]/g, '');
            if (!cleanNumber) throw new Error("Invalid phone number");

            const code = await this.socket.requestPairingCode(cleanNumber);
            this.pairingCode = code;
            this.status = "SCAN_QR";

            this.io?.to(this.sessionId).emit("connection.update", {
                status: this.status,
                qr: this.qr,
                pairingCode: code
            });

            return code;
        } catch (error) {
            logger.error("Instance", "Pairing code error:", error);
            throw error;
        }
    }

    /** Clean shutdown without triggering reconnect */
    async shutdown() {
        this.isStopped = true;
        if (this.socket) {
            try {
                this.socket.ws?.removeAllListeners("CB:status");
                this.socket.ev.removeAllListeners("connection.update");
                this.socket.ev.removeAllListeners("creds.update");
                this.socket.end(undefined);
            } catch (e) {
                // ignore
            }
            this.socket = null;
        }
        this.reconnectCount = 0;
    }
}
