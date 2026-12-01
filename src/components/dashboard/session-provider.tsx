"use client";

import { createContext, useContext, useEffect, useState, ReactNode } from "react";
import { getCookie, setCookie } from "@/lib/client-cookie";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

interface Session {
    id: string;
    sessionId: string;
    name: string;
    status: string;
}

interface SessionContextType {
    sessions: Session[];
    sessionId: string;
    setSessionId: (id: string) => void;
    refreshSessions: () => Promise<void>;
    loading: boolean;
}

const SessionContext = createContext<SessionContextType | undefined>(undefined);

export function SessionProvider({ children }: { children: ReactNode }) {
    const [sessions, setSessions] = useState<Session[]>([]);
    const [sessionId, setSessionIdState] = useState<string>("");
    const [loading, setLoading] = useState(true);
    const router = useRouter();

    const fetchSessions = async () => {
        try {
            const res = await fetch('/api/sessions');
            if (res.ok) {
                const text = await res.text().catch(() => "");
                let responseData: any = null;
                try {
                    responseData = text ? JSON.parse(text) : null;
                } catch {
                    responseData = null;
                }
                const data = responseData?.data || [];
                if (Array.isArray(data)) {
                    setSessions(data);

                    // Sync with cookie, auto-switching to a CONNECTED session if cookie is stale/deleted or disconnected
                    const cookieId = getCookie("sessionId");
                    const cookieSession = cookieId ? data.find((s: Session) => s.sessionId === cookieId) : undefined;
                    const connectedSession = data.find((s: Session) => s.status === "CONNECTED");

                    if (cookieSession && (cookieSession.status === "CONNECTED" || !connectedSession)) {
                        setSessionIdState(cookieSession.sessionId);
                    } else if (connectedSession) {
                        setSessionIdState(connectedSession.sessionId);
                        setCookie("sessionId", connectedSession.sessionId);
                    } else if (data.length > 0) {
                        const first = data[0].sessionId;
                        setSessionIdState(first);
                        setCookie("sessionId", first);
                    } else {
                        setSessionIdState("");
                    }
                }
            }
        } catch (error) {
            console.error("fetchSessions error:", error);
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        fetchSessions();
        const onFocus = () => fetchSessions();
        const onSessionsChanged = () => fetchSessions();
        window.addEventListener("focus", onFocus);
        window.addEventListener("nexus:sessions-changed", onSessionsChanged);
        return () => {
            window.removeEventListener("focus", onFocus);
            window.removeEventListener("nexus:sessions-changed", onSessionsChanged);
        };
    }, []);

    const setSessionId = (id: string) => {
        setSessionIdState(id);
        setCookie("sessionId", id); // Sync Cookie
        router.refresh(); // Sync Server Components
    };

    return (
        <SessionContext.Provider value={{ sessions, sessionId, setSessionId, refreshSessions: fetchSessions, loading }}>
            {children}
        </SessionContext.Provider>
    );
}

export function useSession() {
    const context = useContext(SessionContext);
    if (!context) {
        throw new Error("useSession must be used within a SessionProvider");
    }
    return context;
}
