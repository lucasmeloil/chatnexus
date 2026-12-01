import { prisma } from "@/lib/prisma";
import type { WASocket } from "@whiskeysockets/baileys";
import type { Server } from "socket.io";
import { logger } from "@/lib/logger";
import { dispatchWebhook } from "@/lib/webhook";
import { isLidJid, normalizeJid, formatToBrazilPhoneJid } from "@/lib/jid-utils";

interface RawDeviceContact {
    id?: string | null;
    lid?: string | null;
    phoneNumber?: string | null;
    name?: string | null;
    notify?: string | null;
    verifiedName?: string | null;
    imgUrl?: string | null;
    [key: string]: any;
}

/**
 * Resolve and upsert a device contact under its canonical phone JID whenever available,
 * preserving its @lid link and prioritizing the address-book saved `name`.
 */
export async function upsertCanonicalContact(
    sock: WASocket,
    dbSessionId: string,
    raw: RawDeviceContact
): Promise<string | null> {
    const rawId = raw.id?.trim();
    if (!rawId) return null;
    if (
        rawId.includes("@g.us") ||
        rawId.includes("@broadcast") ||
        rawId.includes("@newsletter") ||
        rawId === "status@broadcast"
    ) {
        return null;
    }

    let lid: string | undefined = raw.lid && isLidJid(raw.lid) ? raw.lid : undefined;
    let phoneJid: string | undefined = undefined;

    if (isLidJid(rawId)) {
        lid = rawId;
        if (raw.phoneNumber && !isLidJid(raw.phoneNumber)) {
            phoneJid = raw.phoneNumber;
        } else {
            try {
                const mappedPn = await (sock as any).signalRepository?.lidMapping?.getPNForLID(rawId);
                if (mappedPn && !isLidJid(mappedPn)) {
                    phoneJid = mappedPn;
                }
            } catch {
                // ignore mapping errors
            }
        }
    } else {
        phoneJid = rawId;
    }

    const canonicalJid = phoneJid
        ? formatToBrazilPhoneJid(normalizeJid(phoneJid))
        : rawId;

    if (!canonicalJid) return null;

    // `name` is the saved address-book name on the connected phone; prioritize it over pushName (`notify`)
    const savedName = raw.name && raw.name.trim() ? raw.name.trim() : undefined;
    const notifyName = raw.notify && raw.notify.trim() ? raw.notify.trim() : undefined;
    const verifiedName = raw.verifiedName && raw.verifiedName.trim() ? raw.verifiedName.trim() : undefined;
    const profilePic = raw.imgUrl && raw.imgUrl !== "changed" && raw.imgUrl !== "removed" ? raw.imgUrl : undefined;
    const remoteJidAlt = phoneJid ? canonicalJid : undefined;

    try {
        await prisma.contact.upsert({
            where: { sessionId_jid: { sessionId: dbSessionId, jid: canonicalJid } },
            create: {
                sessionId: dbSessionId,
                jid: canonicalJid,
                lid,
                remoteJidAlt,
                name: savedName || verifiedName || notifyName,
                notify: notifyName,
                verifiedName,
                profilePic,
                data: raw as any
            },
            update: {
                ...(lid ? { lid } : {}),
                ...(remoteJidAlt ? { remoteJidAlt } : {}),
                ...(savedName ? { name: savedName } : {}),
                ...(notifyName ? { notify: notifyName } : {}),
                ...(verifiedName ? { verifiedName } : {}),
                ...(profilePic ? { profilePic } : {})
            }
        });

        // If we resolved a LID to a real phone JID, also keep the LID row linked (or migrate its name)
        if (lid && !isLidJid(canonicalJid)) {
            await prisma.contact.updateMany({
                where: { sessionId: dbSessionId, jid: lid },
                data: {
                    remoteJidAlt: canonicalJid,
                    ...(savedName ? { name: savedName } : {}),
                    ...(notifyName ? { notify: notifyName } : {})
                }
            }).catch(() => {});
        }

        return canonicalJid;
    } catch (e: any) {
        if (e?.code === "P2002") {
            await prisma.contact.updateMany({
                where: { sessionId: dbSessionId, jid: canonicalJid },
                data: {
                    ...(lid ? { lid } : {}),
                    ...(remoteJidAlt ? { remoteJidAlt } : {}),
                    ...(savedName ? { name: savedName } : {}),
                    ...(notifyName ? { notify: notifyName } : {}),
                    ...(verifiedName ? { verifiedName } : {}),
                    ...(profilePic ? { profilePic } : {})
                }
            }).catch(() => {});
            return canonicalJid;
        }
        logger.error("Store", `Failed to sync contact ${rawId}`, e);
        return null;
    }
}

/**
 * Sync contacts from WhatsApp device to database.
 * Uses proper Baileys v7 events (contacts.upsert, contacts.update, lid-mapping.update, messaging-history.set)
 * with canonical phone JID normalization and address-book name preservation.
 */
export function bindContactSync(sock: WASocket, sessionId: string, io?: Server | null) {
    let dbSessionId: string | null = null;

    const getDbSessionId = async (): Promise<string | null> => {
        if (dbSessionId) return dbSessionId;
        try {
            const session = await prisma.session.findUnique({
                where: { sessionId },
                select: { id: true }
            });
            if (session) {
                dbSessionId = session.id;
            }
        } catch (e) {
            logger.error("Store", `Failed to get dbSessionId for contacts in ${sessionId}`, e);
        }
        return dbSessionId;
    };

    (async () => {
        const id = await getDbSessionId();
        if (id) {
            logger.info("Store", `Contact sync initialized for session ${sessionId} (db: ${id})`);
        } else {
            logger.error("Store", `Session ${sessionId} not found for contact sync`);
        }
    })();

    // Full or incremental device address-book contacts upsert
    sock.ev.on("contacts.upsert", async (contacts) => {
        const currentDbSessionId = await getDbSessionId();
        if (!currentDbSessionId || !contacts?.length) return;

        logger.info("Store", `Syncing ${contacts.length} device contacts (contacts.upsert) for session ${sessionId}`);
        let count = 0;
        for (const c of contacts) {
            const canonicalJid = await upsertCanonicalContact(sock, currentDbSessionId, c as any);
            if (canonicalJid) {
                count++;
                dispatchWebhook(sessionId, "contact.update", {
                    jid: canonicalJid,
                    name: c.name,
                    notify: c.notify
                });
            }
            if (count % 50 === 0) {
                await new Promise((resolve) => setImmediate(resolve));
            }
        }
        if (count > 0) {
            io?.to(sessionId).emit("message.update");
            io?.emit("message.update");
        }
    });

    // Incremental updates (name changes, pushName updates, profile pictures)
    sock.ev.on("contacts.update", async (updates) => {
        const currentDbSessionId = await getDbSessionId();
        if (!currentDbSessionId || !updates?.length) return;

        logger.debug("Store", `Received ${updates.length} contact updates for session ${sessionId}`);
        for (const update of updates) {
            await upsertCanonicalContact(sock, currentDbSessionId, update as any);
        }
    });

    // Baileys v7 LID <-> Phone Number real-time mappings
    sock.ev.on("lid-mapping.update" as any, async (mapping: { lid?: string; pn?: string } | Array<{ lid?: string; pn?: string }>) => {
        const currentDbSessionId = await getDbSessionId();
        if (!currentDbSessionId) return;

        const list = Array.isArray(mapping) ? mapping : [mapping];
        for (const item of list) {
            if (!item?.lid || !item?.pn) continue;
            const lid = item.lid.includes("@") ? item.lid : `${item.lid}@lid`;
            const phoneJid = formatToBrazilPhoneJid(normalizeJid(item.pn.includes("@") ? item.pn : `${item.pn}@s.whatsapp.net`));
            if (!phoneJid || isLidJid(phoneJid)) continue;

            try {
                // Link existing LID contact to its real phone JID
                const lidContact = await prisma.contact.findUnique({
                    where: { sessionId_jid: { sessionId: currentDbSessionId, jid: lid } }
                });

                await prisma.contact.upsert({
                    where: { sessionId_jid: { sessionId: currentDbSessionId, jid: phoneJid } },
                    create: {
                        sessionId: currentDbSessionId,
                        jid: phoneJid,
                        lid,
                        remoteJidAlt: phoneJid,
                        name: lidContact?.name || lidContact?.notify || undefined,
                        notify: lidContact?.notify || undefined,
                        profilePic: lidContact?.profilePic || undefined
                    },
                    update: {
                        lid,
                        remoteJidAlt: phoneJid,
                        ...(lidContact?.name ? { name: lidContact.name } : {})
                    }
                });

                if (lidContact) {
                    await prisma.contact.update({
                        where: { id: lidContact.id },
                        data: { remoteJidAlt: phoneJid }
                    }).catch(() => {});
                }
            } catch (e) {
                logger.debug("Store", `Non-fatal error applying lid-mapping ${lid} -> ${phoneJid}:`, e);
            }
        }
    });

    // History sync: pull all device contacts and chat names
    sock.ev.on("messaging-history.set", async ({ chats, contacts, messages }) => {
        const currentDbSessionId = await getDbSessionId();
        if (!currentDbSessionId) return;

        logger.info("Store", `Received messaging history: ${chats?.length || 0} chats, ${contacts?.length || 0} contacts, ${messages?.length || 0} messages`);

        let processed = 0;

        // 1. Sync explicit contacts first (they contain saved address-book names + LID/phoneNumber mappings)
        if (contacts && contacts.length > 0) {
            for (const contact of contacts) {
                await upsertCanonicalContact(sock, currentDbSessionId, contact as any);
                processed++;
                if (processed % 50 === 0) {
                    await new Promise((resolve) => setImmediate(resolve));
                }
            }
        }

        // 2. Sync personal chats as contacts (for chats that may not appear in contacts array)
        if (chats && chats.length > 0) {
            for (const chat of chats) {
                if (!chat.id || chat.id.includes("@g.us") || chat.id.includes("@broadcast") || chat.id.includes("@newsletter")) {
                    continue;
                }
                await upsertCanonicalContact(sock, currentDbSessionId, {
                    id: chat.id,
                    lid: (chat as any).lidJid || (isLidJid(chat.id) ? chat.id : undefined),
                    phoneNumber: (chat as any).pnJid || (!isLidJid(chat.id) ? chat.id : undefined),
                    name: chat.name || undefined,
                    notify: (chat as any).notify || undefined
                });
                processed++;
                if (processed % 50 === 0) {
                    await new Promise((resolve) => setImmediate(resolve));
                }
            }
        }

        logger.success("Store", `Synced ${processed} device contacts/chats from messaging history for session ${sessionId}`);
        io?.to(sessionId).emit("message.update");
        io?.emit("message.update");
    });
}
