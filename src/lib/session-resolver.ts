import { prisma } from "@/lib/prisma";
import { canAccessSession } from "@/lib/api-auth";
import { waManager } from "@/modules/whatsapp/manager";

export interface ResolvedSession {
    id: string;
    sessionId: string;
    status: string;
}

/**
 * Resolve a requested sessionId (string code or DB cuid) to a valid, accessible session.
 *
 * Safeguard against stale cookies / deleted sessions:
 * 1. If the requested session exists and the user has access (and is active or no other connected session exists), return it.
 * 2. If the requested session was deleted (e.g. user deleted old session and created a new one) OR is disconnected
 *    without a live socket while the user has another CONNECTED session, automatically fall back to the active CONNECTED session.
 */
export async function resolveEffectiveSession(
    requestedSessionId: string | null | undefined,
    userId: string,
    userRole: string,
    preferConnected = true
): Promise<ResolvedSession | null> {
    const isSuperAdmin = userRole === "SUPERADMIN";

    // 1. Try resolving the exact requested session first
    if (requestedSessionId) {
        const direct = await prisma.session.findFirst({
            where: {
                OR: [
                    { sessionId: requestedSessionId },
                    { id: requestedSessionId }
                ]
            },
            select: { id: true, sessionId: true, status: true }
        });

        if (direct) {
            const allowed = await canAccessSession(userId, userRole, direct.sessionId);
            if (allowed) {
                const liveInstance = waManager.getInstance(direct.sessionId);
                if (!preferConnected || liveInstance?.socket || direct.status === "CONNECTED") {
                    return direct;
                }

                // Requested session exists in DB but is disconnected — check if another accessible session IS connected
                const connectedFallback = await findBestAccessibleSession(userId, isSuperAdmin, true);
                return connectedFallback || direct;
            }
        }
    }

    // 2. Requested session was deleted or inaccessible — fall back to best accessible session
    return await findBestAccessibleSession(userId, isSuperAdmin, preferConnected);
}

async function findBestAccessibleSession(
    userId: string,
    isSuperAdmin: boolean,
    onlyConnected: boolean
): Promise<ResolvedSession | null> {
    const accessWhere = isSuperAdmin
        ? {}
        : {
              OR: [
                  { userId },
                  {
                      sessionAccesses: {
                          some: { userId }
                      }
                  }
              ]
          };

    const sessions = await prisma.session.findMany({
        where: accessWhere,
        orderBy: { createdAt: "desc" },
        select: { id: true, sessionId: true, status: true }
    });

    if (sessions.length === 0) return null;

    // Prioritize a session with a live connected socket in waManager
    const live = sessions.find((s) => {
        const inst = waManager.getInstance(s.sessionId);
        return Boolean(inst?.socket && inst.status === "CONNECTED");
    });
    if (live) return live;

    // Next, prioritize status === CONNECTED in DB
    const dbConnected = sessions.find((s) => s.status === "CONNECTED");
    if (dbConnected) return dbConnected;

    return onlyConnected ? null : sessions[0];
}
