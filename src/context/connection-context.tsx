import type React from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ActiveTabItem } from "@/components/workspace/types";
import {
  getStoredPasswords,
  getStoredProfiles,
  mergeProfilesLists,
  setCachedProfiles,
  setStoredPasswords,
  setStoredProfiles,
} from "@/services/cloud-sync";
import type { Profile } from "@/types/connection";

interface ConnectionContextValue {
  activeTabId: string;
  activeTabs: ActiveTabItem[];
  addTab: (tab: ActiveTabItem) => void;
  closeTab: (tabId: string) => void;
  isSidebarCollapsed: boolean;
  mergeProfiles: (incoming: Profile[]) => void;
  profiles: Profile[];
  savedPasswords: Record<string, string>;
  searchQuery: string;
  setActiveTabId: (id: string) => void;
  setIsSidebarCollapsed: (
    collapsed: boolean | ((prev: boolean) => boolean)
  ) => void;
  setProfiles: React.Dispatch<React.SetStateAction<Profile[]>> | ((profs: Profile[] | ((prev: Profile[]) => Profile[])) => void);
  setSavedPasswords: React.Dispatch<
    React.SetStateAction<Record<string, string>>
  >;
  setSearchQuery: (query: string) => void;
}

const ConnectionContext = createContext<ConnectionContextValue | null>(null);

export function ConnectionProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [profiles, setProfiles] = useState<Profile[]>(() => {
    return getStoredProfiles();
  });

  const [savedPasswords, setSavedPasswords] = useState<Record<string, string>>(() => {
    return getStoredPasswords();
  });

  const savedPasswordsRef = useRef(savedPasswords);
  savedPasswordsRef.current = savedPasswords;

  useEffect(() => {
    setStoredPasswords(savedPasswords);
  }, [savedPasswords]);
  const [activeTabs, setActiveTabs] = useState<ActiveTabItem[]>([
    { env: "Local", id: "tab-home", name: "Pengelola Koneksi" },
  ]);
  const [activeTabId, setActiveTabId] = useState("tab-home");
  const [searchQuery, setSearchQuery] = useState("");
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);

  // Sync to user-scoped storage whenever profiles change
  useEffect(() => {
    setStoredProfiles(profiles);
    setCachedProfiles(profiles);

    // Sync any embedded passwords to savedPasswords map
    let hasNew = false;
    const nextPasswords = { ...savedPasswordsRef.current };
    for (const p of profiles) {
      if (p.id && p.password && nextPasswords[p.id] !== p.password) {
        nextPasswords[p.id] = p.password;
        hasNew = true;
      }
    }
    if (hasNew) {
      setSavedPasswords(nextPasswords);
    }
  }, [profiles]);

  // Listen for account switch events (e.g. login/logout) and switch active profiles state
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleAccountSwitch = (e: any) => {
      const nextProfiles = e.detail?.profiles || getStoredProfiles();
      setProfiles(nextProfiles);
      setSavedPasswords(getStoredPasswords());
    };
    window.addEventListener("xphpmyadmin:account_switched", handleAccountSwitch);
    return () => {
      window.removeEventListener("xphpmyadmin:account_switched", handleAccountSwitch);
    };
  }, []);

  const mergeProfiles = useCallback((incoming: Profile[]) => {
    if (!incoming || incoming.length === 0) return;
    setProfiles((prev) => mergeProfilesLists(prev, incoming));
  }, []);

  const addTab = useCallback((tab: ActiveTabItem) => {
    setActiveTabs((prev) => {
      if (prev.find((t) => t.id === tab.id)) {
        return prev;
      }
      return [...prev, tab];
    });
    setActiveTabId(tab.id);
  }, []);

  const closeTab = useCallback((tabId: string) => {
    if (tabId === "tab-home") {
      return;
    }
    setActiveTabs((prev) => prev.filter((t) => t.id !== tabId));
  }, []);

  const contextValue = useMemo(
    () => ({
      activeTabId,
      activeTabs,
      addTab,
      closeTab,
      isSidebarCollapsed,
      mergeProfiles,
      profiles,
      savedPasswords,
      searchQuery,
      setActiveTabId,
      setIsSidebarCollapsed,
      setProfiles,
      setSavedPasswords,
      setSearchQuery,
    }),
    [
      activeTabId,
      activeTabs,
      addTab,
      closeTab,
      isSidebarCollapsed,
      mergeProfiles,
      profiles,
      savedPasswords,
      searchQuery,
    ]
  );

  return (
    <ConnectionContext.Provider value={contextValue}>
      {children}
    </ConnectionContext.Provider>
  );
}

export function useConnection() {
  const ctx = useContext(ConnectionContext);
  if (!ctx) {
    throw new Error("useConnection must be used within a ConnectionProvider");
  }
  return ctx;
}
