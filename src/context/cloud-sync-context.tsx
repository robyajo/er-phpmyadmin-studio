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
import {
  clearJournal as clearStoredJournal,
  deleteSnippet as deleteStoredSnippet,
  exportCloudBackupJson,
  getCloudSyncConfig,
  getStoredJournal,
  getStoredProfiles,
  getStoredQueryHistory,
  getStoredSnippets,
  getUserScopeKey,
  importCloudBackupJson,
  loginToCloudBackend,
  logoutCloudBackend,
  mergeWithCloudBackend,
  pullFromCloudBackend,
  recordQueryHistory as storeQueryHistory,
  recordUserAction as storeUserAction,
  registerToCloudBackend,
  saveSnippet as storeSnippet,
  syncWithCloudBackend,
  updateCloudSyncConfig,
  upgradeSubscriptionPlan,
  oauthLoginCloudBackend,
  saveAuthSession,
  triggerAutoSyncToCloud,
  setCachedProfiles as setGlobalCachedProfiles,
} from "@/services/cloud-sync";
import type {
  BillingCycle,
  CloudSyncConfig,
  CloudSyncSnapshot,
  QueryHistoryEntry,
  SavedSnippet,
  SubscriptionTier,
  UserActionEntry,
} from "@/types/cloud-sync";
import type { Profile } from "@/types/connection";

interface CloudSyncContextValue {
  clearJournal: () => void;
  config: CloudSyncConfig;
  deleteSnippet: (id: string) => void;
  exportJson: (profiles: Profile[]) => string;
  importJson: (jsonString: string) => {
    data?: CloudSyncSnapshot;
    error?: string;
    success: boolean;
  };
  isAuthenticated: boolean;
  isSyncing: boolean;
  journal: UserActionEntry[];
  login: (
    email: string,
    pass: string
  ) => Promise<{ error?: string; success: boolean; user?: any }>;
  logout: () => void;
  oauthLogin: (
    provider: "google" | "github",
    email: string,
    name?: string,
    image?: string
  ) => Promise<{ error?: string; success: boolean; user?: any }>;
  mergeWithCloud: (
    profiles: Profile[],
    tokenOverride?: string
  ) => Promise<{ data?: any; error?: string; message?: string; success: boolean }>;
  pullFromCloud: (
    tokenOverride?: string
  ) => Promise<{
    data?: CloudSyncSnapshot;
    error?: string;
    lastDevice?: string;
    success: boolean;
    updatedAt?: number;
  }>;
  queryHistory: QueryHistoryEntry[];
  recordAction: (
    action: Omit<UserActionEntry, "id" | "timestamp" | "syncStatus">
  ) => UserActionEntry;
  recordQuery: (
    query: Omit<QueryHistoryEntry, "id" | "timestamp">
  ) => QueryHistoryEntry;
  setSessionFromOAuth: (token: string, user: any, provider?: string) => void;
  refreshState: () => void;
  register: (
    name: string,
    email: string,
    pass: string,
    plan?: SubscriptionTier,
    billingCycle?: BillingCycle
  ) => Promise<{ error?: string; success: boolean; user?: any }>;
  saveSnippet: (
    snippet: Omit<SavedSnippet, "id" | "createdAt" | "updatedAt">
  ) => SavedSnippet;
  setCachedProfiles: (profiles: Profile[]) => void;
  snippets: SavedSnippet[];
  syncNow: (
    profiles?: Profile[],
    tokenOverride?: string
  ) => Promise<{ error?: string; message?: string; success: boolean; syncedItems: number }>;
  updateConfig: (updates: Partial<CloudSyncConfig>) => void;
  upgradePlan: (
    plan: SubscriptionTier,
    billingCycle: BillingCycle
  ) => Promise<{ error?: string; success: boolean; user?: any }>;
}

const CloudSyncContext = createContext<CloudSyncContextValue | null>(null);

export function CloudSyncProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [journal, setJournal] = useState<UserActionEntry[]>([]);
  const [queryHistory, setQueryHistory] = useState<QueryHistoryEntry[]>([]);
  const [snippets, setSnippets] = useState<SavedSnippet[]>([]);
  const [config, setConfig] = useState<CloudSyncConfig>(getCloudSyncConfig());
  const [isSyncing, setIsSyncing] = useState(false);
  const [cachedProfiles, setCachedProfilesState] = useState<Profile[]>([]);
  const cachedProfilesRef = useRef(cachedProfiles);
  cachedProfilesRef.current = cachedProfiles;

  const handleSetCachedProfiles = useCallback((profs: Profile[]) => {
    setCachedProfilesState(profs);
    setGlobalCachedProfiles(profs);
  }, []);

  const refreshState = useCallback(() => {
    setJournal(getStoredJournal());
    setQueryHistory(getStoredQueryHistory());
    setSnippets(getStoredSnippets());
    setConfig(getCloudSyncConfig());
  }, []);

  const notifyAccountSwitch = useCallback(() => {
    refreshState();
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("xphpmyadmin:account_switched", {
          detail: {
            profiles: getStoredProfiles(),
            userScope: getUserScopeKey(),
          },
        })
      );
    }
  }, [refreshState]);

  useEffect(() => {
    refreshState();
  }, [refreshState]);

  const handleRecordAction = useCallback(
    (action: Omit<UserActionEntry, "id" | "timestamp" | "syncStatus">) => {
      const newEntry = storeUserAction(action);
      setJournal((prev) => [newEntry, ...prev]);

      // Status selain free disinkronkan ke backend secara default saat pengguna melakukan tindakan
      const currentConfig = getCloudSyncConfig();
      const isNonFree = currentConfig.subscriptionTier !== "free";
      const autoSyncEnabled = currentConfig.autoSync ?? isNonFree;

      if (isNonFree && autoSyncEnabled) {
        setIsSyncing(true);
        triggerAutoSyncToCloud(cachedProfilesRef.current, 600)
          .then(() => {
            refreshState();
          })
          .finally(() => {
            setIsSyncing(false);
          });
      }

      return newEntry;
    },
    [refreshState]
  );

  const handleRecordQuery = useCallback(
    (query: Omit<QueryHistoryEntry, "id" | "timestamp">) => {
      const newEntry = storeQueryHistory(query);
      setQueryHistory((prev) => [newEntry, ...prev]);

      // Auto record ke cloud untuk pengguna berbayar
      const currentConfig = getCloudSyncConfig();
      const isNonFree = currentConfig.subscriptionTier !== "free";
      const autoSyncEnabled = currentConfig.autoSync ?? isNonFree;

      if (isNonFree && autoSyncEnabled) {
        triggerAutoSyncToCloud(cachedProfilesRef.current, 1000);
      }

      return newEntry;
    },
    []
  );

  const handleSaveSnippet = useCallback(
    (snippet: Omit<SavedSnippet, "id" | "createdAt" | "updatedAt">) => {
      const newEntry = storeSnippet(snippet);
      setSnippets((prev) => [newEntry, ...prev]);

      const currentConfig = getCloudSyncConfig();
      const isNonFree = currentConfig.subscriptionTier !== "free";
      const autoSyncEnabled = currentConfig.autoSync ?? isNonFree;

      if (isNonFree && autoSyncEnabled) {
        triggerAutoSyncToCloud(cachedProfilesRef.current, 500);
      }

      return newEntry;
    },
    []
  );

  const handleDeleteSnippet = useCallback((id: string) => {
    deleteStoredSnippet(id);
    setSnippets((prev) => prev.filter((s) => s.id !== id));

    const currentConfig = getCloudSyncConfig();
    const isNonFree = currentConfig.subscriptionTier !== "free";
    const autoSyncEnabled = currentConfig.autoSync ?? isNonFree;

    if (isNonFree && autoSyncEnabled) {
      triggerAutoSyncToCloud(cachedProfilesRef.current, 500);
    }
  }, []);

  const handleUpdateConfig = useCallback((updates: Partial<CloudSyncConfig>) => {
    const updated = updateCloudSyncConfig(updates);
    setConfig(updated);
  }, []);

  const handleSyncNow = useCallback(
    async (profiles?: Profile[], tokenOverride?: string) => {
      setIsSyncing(true);
      try {
        const activeProfiles =
          profiles && profiles.length > 0 ? profiles : getStoredProfiles();
        const result = await syncWithCloudBackend(activeProfiles, tokenOverride);
        refreshState();
        return result;
      } finally {
        setIsSyncing(false);
      }
    },
    [refreshState]
  );

  const handlePullFromCloud = useCallback(
    async (tokenOverride?: string) => {
      setIsSyncing(true);
      try {
        const result = await pullFromCloudBackend(tokenOverride);
        notifyAccountSwitch();
        return result;
      } finally {
        setIsSyncing(false);
      }
    },
    [notifyAccountSwitch]
  );

  const handleMergeWithCloud = useCallback(
    async (profiles: Profile[], tokenOverride?: string) => {
      setIsSyncing(true);
      try {
        const result = await mergeWithCloudBackend(profiles, tokenOverride);
        notifyAccountSwitch();
        return result;
      } finally {
        setIsSyncing(false);
      }
    },
    [notifyAccountSwitch]
  );

  const syncAfterAuth = useCallback(async () => {
    const currentConfig = getCloudSyncConfig();
    if (currentConfig.subscriptionTier !== "free") {
      setIsSyncing(true);
      try {
        const pullRes = await pullFromCloudBackend();
        if (!pullRes.success || !pullRes.data?.profiles?.length) {
          await triggerAutoSyncToCloud(getStoredProfiles(), 0);
        } else {
          notifyAccountSwitch();
        }
      } catch {
        // fallback to push if pull fails
        await triggerAutoSyncToCloud(getStoredProfiles(), 0).catch(() => {});
      } finally {
        refreshState();
        setIsSyncing(false);
      }
    }
  }, [notifyAccountSwitch, refreshState]);

  const handleLogin = useCallback(
    async (email: string, pass: string) => {
      const res = await loginToCloudBackend(email, pass);
      notifyAccountSwitch();
      if (res.success) {
        await syncAfterAuth();
      }
      return res;
    },
    [notifyAccountSwitch, syncAfterAuth]
  );

  const handleRegister = useCallback(
    async (
      name: string,
      email: string,
      pass: string,
      plan?: SubscriptionTier,
      billingCycle?: BillingCycle
    ) => {
      const res = await registerToCloudBackend(
        name,
        email,
        pass,
        plan,
        billingCycle
      );
      notifyAccountSwitch();
      if (res.success) {
        await syncAfterAuth();
      }
      return res;
    },
    [notifyAccountSwitch, syncAfterAuth]
  );

  const handleSetSessionFromOAuth = useCallback(
    (token: string, user: any, provider?: string) => {
      saveAuthSession(token, user, provider);
      notifyAccountSwitch();
      syncAfterAuth();
    },
    [notifyAccountSwitch, syncAfterAuth]
  );

  const handleOAuthLogin = useCallback(
    async (
      provider: "google" | "github",
      email: string,
      name?: string,
      image?: string
    ) => {
      const res = await oauthLoginCloudBackend(provider, email, name, image);
      notifyAccountSwitch();
      if (res.success) {
        await syncAfterAuth();
      }
      return res;
    },
    [notifyAccountSwitch, syncAfterAuth]
  );

  const handleUpgradePlan = useCallback(
    async (plan: SubscriptionTier, billingCycle: BillingCycle) => {
      const res = await upgradeSubscriptionPlan(plan, billingCycle);
      refreshState();
      if (res.success && plan !== "free") {
        setIsSyncing(true);
        triggerAutoSyncToCloud(getStoredProfiles(), 0)
          .then(() => {
            refreshState();
          })
          .finally(() => {
            setIsSyncing(false);
          });
      }
      return res;
    },
    [refreshState]
  );

  const handleLogout = useCallback(() => {
    logoutCloudBackend();
    notifyAccountSwitch();
  }, [notifyAccountSwitch]);

  const handleClearJournal = useCallback(() => {
    clearStoredJournal();
    setJournal([]);
  }, []);

  const isAuthenticated = Boolean(config.apiToken && config.userEmail);

  const contextValue = useMemo(
    () => ({
      clearJournal: handleClearJournal,
      config,
      deleteSnippet: handleDeleteSnippet,
      exportJson: exportCloudBackupJson,
      importJson: importCloudBackupJson,
      isAuthenticated,
      isSyncing,
      journal,
      login: handleLogin,
      logout: handleLogout,
      mergeWithCloud: handleMergeWithCloud,
      oauthLogin: handleOAuthLogin,
      pullFromCloud: handlePullFromCloud,
      queryHistory,
      recordAction: handleRecordAction,
      recordQuery: handleRecordQuery,
      refreshState,
      register: handleRegister,
      saveSnippet: handleSaveSnippet,
      setCachedProfiles: handleSetCachedProfiles,
      setSessionFromOAuth: handleSetSessionFromOAuth,
      snippets,
      syncNow: handleSyncNow,
      updateConfig: handleUpdateConfig,
      upgradePlan: handleUpgradePlan,
    }),
    [
      config,
      handleClearJournal,
      handleDeleteSnippet,
      handleLogin,
      handleLogout,
      handleMergeWithCloud,
      handleOAuthLogin,
      handlePullFromCloud,
      handleRecordAction,
      handleRecordQuery,
      handleRegister,
      handleSaveSnippet,
      handleSetCachedProfiles,
      handleSetSessionFromOAuth,
      handleSyncNow,
      handleUpdateConfig,
      handleUpgradePlan,
      isAuthenticated,
      isSyncing,
      journal,
      queryHistory,
      refreshState,
      snippets,
    ]
  );

  return (
    <CloudSyncContext.Provider value={contextValue}>
      {children}
    </CloudSyncContext.Provider>
  );
}

export function useCloudSync() {
  const ctx = useContext(CloudSyncContext);
  if (!ctx) {
    throw new Error("useCloudSync must be used within a CloudSyncProvider");
  }
  return ctx;
}
