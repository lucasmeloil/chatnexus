import { NextResponse, NextRequest } from "next/server";
import { getAuthenticatedUser } from "@/lib/api-auth";
import { resolveEffectiveSession } from "@/lib/session-resolver";
import { AttendanceService } from "@/modules/whatsapp/attendance.service";

export async function GET(
    request: NextRequest,
    { params }: { params: Promise<{ sessionId: string }> }
) {
    try {
        const { sessionId } = await params;
        const user = await getAuthenticatedUser(request);
        if (!user) {
            return NextResponse.json({ status: false, message: "Unauthorized" }, { status: 401 });
        }

        const resolved = await resolveEffectiveSession(sessionId, user.id, user.role, false);
        if (!resolved) {
            return NextResponse.json({ status: false, message: "Forbidden or session not found" }, { status: 403 });
        }

        const effectiveSessionId = resolved.sessionId;
        const attendancesMap = await AttendanceService.getAttendancesMap(effectiveSessionId);
        const attendantConfig = await AttendanceService.getAttendantConfig(user.id);
        const allowedTags = attendantConfig?.allowedTags || [];

        const attendances = Array.from(attendancesMap.values()).map(att => ({
            id: att.id,
            sessionId: att.sessionId,
            chatJid: att.chatJid,
            assignedUserId: att.assignedUserId,
            assignedUserName: att.assignedUserName,
            departmentTag: att.departmentTag,
            status: att.status,
            createdAt: att.createdAt,
            updatedAt: att.updatedAt,
            closedAt: att.closedAt,
            isMine: att.assignedUserId === user.id
        }));

        return NextResponse.json({
            status: true,
            data: {
                attendances,
                currentUser: {
                    id: user.id,
                    name: user.name,
                    role: user.role,
                    allowedTags
                }
            }
        });
    } catch (error: any) {
        console.error("Attendance GET error:", error);
        return NextResponse.json({ status: false, message: error.message || "Failed to fetch attendance" }, { status: 500 });
    }
}
