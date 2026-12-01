"use server";

import { prisma } from "@/lib/prisma";
import { ChatService } from "@/modules/whatsapp/chat.service";
import { getAuthenticatedUserForAction } from "@/lib/server-action-auth";
import { resolveEffectiveSession } from "@/lib/session-resolver";

import { AttendanceService } from "@/modules/whatsapp/attendance.service";

const CHAT_PAGE_SIZE = parseInt(process.env.NEXT_PUBLIC_CHAT_PAGE_SIZE || "50", 10);

// Fetch chat list with cursor-based pagination & search, enriched with attendance
export async function getChatsStatus(
    sessionId: string,
    limit = CHAT_PAGE_SIZE,
    before?: string,
    search?: string
) {
    try {
        const user = await getAuthenticatedUserForAction();
        if (!user) return [];

        const session = await resolveEffectiveSession(sessionId, user.id, user.role, false);
        if (!session) return [];

        const effectiveSessionId = session.sessionId;
        const rawChats = await ChatService.getChatsList(session.id, limit, before, search);
        const attendancesMap = await AttendanceService.getAttendancesMap(effectiveSessionId);

        return rawChats.map((chat: any) => {
            const att = attendancesMap.get(chat.jid);
            return {
                ...chat,
                unreadCount: att?.status === "CLOSED" ? 0 : (chat.unreadCount || 0),
                attendance: att ? {
                    id: att.id,
                    status: att.status,
                    assignedUserId: att.assignedUserId,
                    assignedUserName: att.assignedUserName,
                    departmentTag: att.departmentTag,
                    closedAt: att.closedAt
                } : {
                    status: "WAITING",
                    assignedUserId: null,
                    assignedUserName: null,
                    departmentTag: null,
                    closedAt: null
                }
            };
        });
    } catch (error) {
        console.error("[getChatsStatus] error:", error);
        return [];
    }
}

// Fetch messages for a specific chat with cursor pagination
export async function getChatMessages(
    sessionId: string,
    jid: string,
    limit = 50,
    before?: string
) {
    if (!jid) return { messages: [], hasMore: false };

    try {
        const user = await getAuthenticatedUserForAction();
        if (!user) return { messages: [], hasMore: false };

        const session = await resolveEffectiveSession(sessionId, user.id, user.role, false);
        if (!session) {
            return { messages: [], hasMore: false };
        }

        const effectiveSessionId = session.sessionId;

        // Attendant Isolation Security Check:
        // Any user who is not a SUPERADMIN cannot view another attendant's in-progress conversation
        if (user.role !== "SUPERADMIN") {
            const attendance = await AttendanceService.getAttendance(effectiveSessionId, jid);
            if (attendance && attendance.status === "IN_PROGRESS" && attendance.assignedUserId && attendance.assignedUserId !== user.id) {
                return {
                    messages: [],
                    hasMore: false,
                    error: `Esta conversa está em atendimento por ${attendance.assignedUserName || "outro atendente"}.`
                };
            }
        }

        const { messages, hasMore } = await ChatService.getMessages(session.id, jid, limit, before);

        return {
            messages: messages.map((msg: any) => ({
                ...msg,
                timestamp: msg.timestamp instanceof Date
                    ? msg.timestamp.toISOString()
                    : String(msg.timestamp)
            })),
            hasMore
        };
    } catch (error) {
        console.error("[getChatMessages] error:", error);
        return { messages: [], hasMore: false };
    }
}

// Send a basic text message — never throws raw errors so Next.js production never hides the message
export async function sendChatMessage(sessionId: string, jid: string, text: string, quotedMessageId?: string) {
    try {
        const user = await getAuthenticatedUserForAction();
        if (!user) return { success: false, error: "Sessão de usuário expirada. Faça login novamente." };

        const session = await resolveEffectiveSession(sessionId, user.id, user.role, true);
        if (!session) {
            return { success: false, error: "Nenhuma sessão do WhatsApp conectada no momento. Verifique em Sessões / QR Code." };
        }

        const effectiveSessionId = session.sessionId;

        if (user.role !== "SUPERADMIN") {
            const attendance = await AttendanceService.getAttendance(effectiveSessionId, jid);
            if (attendance && attendance.status === "IN_PROGRESS" && attendance.assignedUserId && attendance.assignedUserId !== user.id) {
                return {
                    success: false,
                    error: `Você não tem permissão para enviar mensagens nesta conversa pois ela pertence a ${attendance.assignedUserName || "outro atendente"}.`
                };
            }
        }

        // Auto-accept if conversation is WAITING
        try {
            const attendance = await AttendanceService.getAttendance(effectiveSessionId, jid);
            if (!attendance || attendance.status === "WAITING") {
                const updated = await AttendanceService.acceptAttendance(effectiveSessionId, jid, user.id, user.name || "Atendente");
                const globalIo = (global as any).io;
                if (globalIo) {
                    globalIo.emit("attendance.update", { sessionId: effectiveSessionId, jid, action: "accept", data: updated });
                    globalIo.to(effectiveSessionId).emit("attendance.update", { sessionId: effectiveSessionId, jid, action: "accept", data: updated });
                }
            }
        } catch {
            // non-fatal
        }

        await ChatService.sendTextMessage(effectiveSessionId, jid, { text }, undefined, quotedMessageId);
        return { success: true, effectiveSessionId };
    } catch (error: any) {
        console.error("[sendChatMessage] error:", error);
        return {
            success: false,
            error: error?.message || "Falha ao enviar mensagem pelo WhatsApp."
        };
    }
}

// Upload and Send Media — never throws raw errors in production
export async function sendMediaMessage(formData: FormData) {
    try {
        const user = await getAuthenticatedUserForAction();
        if (!user) return { success: false, error: "Sessão de usuário expirada. Faça login novamente." };

        const sessionId = formData.get("sessionId") as string;
        const jid = formData.get("jid") as string;
        const file = formData.get("file") as File;
        const type = formData.get("type") as string;
        const caption = (formData.get("caption") as string) || "";

        if (!jid || !file || !type) {
            return { success: false, error: "Dados obrigatórios ausentes para envio de mídia." };
        }

        const session = await resolveEffectiveSession(sessionId, user.id, user.role, true);
        if (!session) {
            return { success: false, error: "Nenhuma sessão do WhatsApp conectada no momento." };
        }

        const effectiveSessionId = session.sessionId;

        if (user.role !== "SUPERADMIN") {
            const attendance = await AttendanceService.getAttendance(effectiveSessionId, jid);
            if (attendance && attendance.status === "IN_PROGRESS" && attendance.assignedUserId && attendance.assignedUserId !== user.id) {
                return {
                    success: false,
                    error: `Você não tem permissão para enviar arquivos nesta conversa pois ela pertence a ${attendance.assignedUserName || "outro atendente"}.`
                };
            }
        }

        // Auto-accept if conversation is WAITING
        try {
            const attendance = await AttendanceService.getAttendance(effectiveSessionId, jid);
            if (!attendance || attendance.status === "WAITING") {
                const updated = await AttendanceService.acceptAttendance(effectiveSessionId, jid, user.id, user.name || "Atendente");
                const globalIo = (global as any).io;
                if (globalIo) {
                    globalIo.emit("attendance.update", { sessionId: effectiveSessionId, jid, action: "accept", data: updated });
                    globalIo.to(effectiveSessionId).emit("attendance.update", { sessionId: effectiveSessionId, jid, action: "accept", data: updated });
                }
            }
        } catch {
            // non-fatal
        }

        const buffer = Buffer.from(await file.arrayBuffer());

        await ChatService.sendMediaMessage(
            effectiveSessionId,
            jid,
            buffer,
            type,
            file.type,
            file.name,
            caption
        );

        return { success: true, effectiveSessionId };
    } catch (error: any) {
        console.error("[sendMediaMessage] error:", error);
        return {
            success: false,
            error: error?.message || "Falha ao enviar mídia pelo WhatsApp."
        };
    }
}

// Request past message history for a specific chat directly from the mobile device
export async function syncChatHistoryFromDevice(sessionId: string, jid: string, count = 50) {
    try {
        const user = await getAuthenticatedUserForAction();
        if (!user) return { success: false, error: "Não autorizado." };

        const session = await resolveEffectiveSession(sessionId, user.id, user.role, true);
        if (!session) return { success: false, error: "Nenhuma sessão do WhatsApp conectada." };

        return await ChatService.syncHistoryFromDevice(session.sessionId, jid, count);
    } catch (error: any) {
        console.error("[syncChatHistoryFromDevice] error:", error);
        return { success: false, error: error?.message || "Falha ao sincronizar histórico." };
    }
}

