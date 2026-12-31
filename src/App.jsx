import { currentYearMonth } from "./domain/scheduleEngine.js";
// =============================================================================
// WORKFORCE ERP UNIÃO SUPERMERCADOS — APLICAÇÃO PRINCIPAL (v9.0)
// Arquitetura desacoplada:
//   • Identidade, MFA e ciclo de acesso : src/services/authService.js + AuthPages.jsx
//   • Persistência particionada + RLS   : src/services/erpRepository.js + partitionCodec.js
//   • Layout global e Design System     : src/layout/AppShell.jsx + src/ui/*
// =============================================================================

import { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from "react";
import UniaoLogo from "./components/UniaoLogo.jsx";
import {
  getStoredUniaoThemeId,
  applyUniaoThemeVariables,
  getStoredErpDensity,
  applyErpDensity,
} from "./theme/uniaoTheme.js";
import {
  ErpRepository,
  PERMISSIONS_BY_ROLE,
  assertPermission,
  assertUnitAccess,
  canSimulateRbacRole,
  getAuthorizedUnitIdsForProfile,
  hasPermission,
  resolveUserScopeType,
} from "./services/erpRepository.js";
import { createMutationQueueController } from "./services/mutationQueueController.js";
import {
  APP_ENV_LABEL,
  getSupabaseClient,
  detectUrlAuthFlow,
  resolveAuthGateState,
  signInOperator,
  requestPasswordRecovery,
  setDefinitivePassword,
  startTotpEnrollment,
  verifyTotpFactor,
  signOutSecurely,
} from "./services/authService.js";
import {
  LoginPage,
  ForgotPasswordPage,
  SetPasswordPage,
  MfaEnrollPage,
  MfaVerifyPage,
  AccountBlockedPage,
  SessionExpiredPage,
  ServiceUnavailablePage,
} from "./features/auth/AuthPages.jsx";
import AppShell from "./layout/AppShell.jsx";
import {
  NAV_GROUPS,
  filterNavGroupsByPermissions,
  findNavItem,
} from "./layout/navigation.js";
const MobilePreview = lazy(()=>import("./modules/MobilePreview.jsx"));
const MobileSchedule = lazy(() => import("./modules/MobileSchedule.jsx"));
const DashboardAndBiModule = lazy(() => import("./modules/DashboardAndBiModule.jsx"));
const ScheduleGridModule = lazy(() => import("./modules/ScheduleGridModule.jsx"));
const OrganizationAndPositionsModule = lazy(() =>
  import("./modules/OrganizationAndPositionsModule.jsx")
);
const EmployeesAndAvailabilityModule = lazy(() =>
  import("./modules/EmployeesAndAvailabilityModule.jsx")
);
const RulesShiftsAndCalendarModule = lazy(() =>
  import("./modules/RulesShiftsAndCalendarModule.jsx")
);
const AdminAndAuditModule = lazy(() => import("./modules/AdminAndAuditModule.jsx"));
const SwapRequestsCenterModule = lazy(() => import("./modules/SwapRequestsCenterModule.jsx"));
const MySwapRequestsModule = lazy(() => import("./modules/MySwapRequestsModule.jsx"));
const EmployeeSelfProfileModule = lazy(() =>
  import("./modules/EmployeeSelfProfileModule.jsx")
);
import { Spinner, Alert } from "./ui/index.jsx";

export default function App() {
  const supabaseClient = useMemo(() => getSupabaseClient(), []);

  // Estado do portão de autenticação (fail-closed por padrão)
  const [authState, setAuthState] = useState({
    gate: "loading",
    profile: null,
    blockVariant: null,
  });
  const [authViewMode, setAuthViewMode] = useState("login"); // 'login' | 'forgot'
  const [authBusy, setAuthBusy] = useState(false);
  const [loginNotice, setLoginNotice] = useState(null);

  // Preferências visuais do operador (centralizadas nas configurações do usuário)
  const [themeId, setThemeId] = useState(() => getStoredUniaoThemeId());
  const [density, setDensity] = useState(() => getStoredErpDensity());

  // Estado operacional autorizado (carregado apenas após autenticação completa)
  const [db, setDb] = useState(null);
  const [settings, setSettings] = useState({});
  const [dbLoading, setDbLoading] = useState(false);
  const [dbError, setDbError] = useState("");
  const mutationControllerRef = useRef(null);
  const syncSavedTimerRef = useRef(null);
  const mutationCallbacksRef = useRef({});

  // Navegação e contexto global único de unidade
  const [appLink] = useState(() => typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("app") === "1");
  const mobileQuery = "(max-width: 760px), (display-mode: standalone), (pointer: coarse) and (max-width: 1024px)";
  const [mobile,setMobile] = useState(()=>typeof window !== "undefined" && !!window.matchMedia?.(mobileQuery).matches);
  const [desktop,setDesktop] = useState(false);
  useEffect(()=>{
    const media=window.matchMedia?.(mobileQuery);
    const update=()=>setMobile(media.matches);
    media?.addEventListener("change",update);
    return ()=>media?.removeEventListener("change",update);
  },[]);
  const [navigation, setNavigation] = useState({ id: "schedules" });
  const activeNavId = navigation.id;
  const setActiveNavId = (id) => setNavigation({ id });
  const [selectedUnitId, setSelectedUnitId] = useState("");
  const [selectedYearMonth, setSelectedYearMonth] = useState(currentYearMonth);
  const [mobilePreview,previewApp]=useState(null);
  const [previewRole, setPreviewRole] = useState(null); // estritamente visual (exclusivo MASTER)
  const [syncStatus, setSyncStatus] = useState("idle");
  const [pendingMutationsCount, setPendingMutationsCount] = useState(0);
  const [toastMsg, setToastMsg] = useState(null);
  const [serverNotifications, setServerNotifications] = useState([]);
  const [unreadNotifCount, setUnreadNotifCount] = useState(0);
  const [pendingSwapCount, setPendingSwapCount] = useState(0);
  const [swapSnapshot, setSwapSnapshot] = useState(null);

  useEffect(() => {
    applyUniaoThemeVariables(themeId);
  }, [themeId]);

  useEffect(() => {
    applyErpDensity(density);
  }, [density]);

  const showToast = useCallback((text, type = "ok") => {
    setToastMsg({ text, type });
    setTimeout(() => setToastMsg(null), 4500);
  }, []);

  const refreshAuthGate = useCallback(
    async (explicitFlow = null) => {
      const flow = explicitFlow || detectUrlAuthFlow();
      const next = await resolveAuthGateState(supabaseClient, { urlFlow: flow });
      setAuthState(next);
      return next;
    },
    [supabaseClient]
  );

  // Inicialização e assinatura de eventos de autenticação do Supabase
  useEffect(() => {
    let mounted = true;
    const initialFlow = detectUrlAuthFlow();

    resolveAuthGateState(supabaseClient, { urlFlow: initialFlow }).then((resolved) => {
      if (mounted) setAuthState(resolved);
    });

    if (!supabaseClient) return () => { mounted = false; };

    const {
      data: { subscription },
    } = supabaseClient.auth.onAuthStateChange((event, session) => {
      if (!mounted) return;
      if (event === "PASSWORD_RECOVERY") {
        setTimeout(() => {
          if (!mounted) return;
          resolveAuthGateState(supabaseClient, { urlFlow: "recovery" }).then((r) => {
            if (mounted) setAuthState(r);
          });
        }, 0);
      } else if (event === "SIGNED_IN" && session?.user) {
        // Despacha fora do callback síncrono do GoTrueClient para evitar deadlock de lock
        setTimeout(() => {
          if (!mounted) return;
          resolveAuthGateState(supabaseClient).then((r) => {
            if (mounted && r.gate && r.gate !== "unauthenticated") {
              setAuthState(r);
            }
          });
        }, 0);
      } else if (event === "SIGNED_OUT") {
        mutationControllerRef.current?.clear();
        setDb(null);
        setPreviewRole(null);previewApp(null);
        setAuthState({ gate: "unauthenticated", profile: null, blockVariant: null });
      }
    });

    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  }, [supabaseClient]);

  const refreshActiveProfile = useCallback(async () => {
    if (!supabaseClient || typeof supabaseClient.rpc !== "function") return;
    try {
      const { data: freshProfile } = await supabaseClient.rpc("my_profile");
      if (freshProfile && freshProfile.status === "ACTIVE") {
        setAuthState((prev) => ({ ...prev, profile: freshProfile }));
      }
    } catch {
      // Silencia erro secundário de atualização de perfil
    }
  }, [supabaseClient]);

  const getMutationController = useCallback(() => {
    if (!mutationControllerRef.current) {
      mutationControllerRef.current = createMutationQueueController({
        persistMutation: ({ prevPartitionsMap, nextDb, revisionsByKey, spec }) => {
          const auditPayload = {
            module: spec.module,
            action: spec.action,
            entityType: spec.entityType,
            entityId: spec.entityId,
            unitId: spec.targetUnit || null,
            summary: spec.summary,
            beforeState: spec.beforeState,
            afterState: spec.afterState,
          };
          if (spec.atomicMode === "admit") {
            return ErpRepository.admitEmployeeAtomic({
              client: supabaseClient,
              personalData: spec.personalData,
              prevPartitionsMap,
              nextDb,
              revisionsByKey,
              auditPayload,
            });
          }
          if (spec.atomicMode === "delete" && spec.entityId) {
            return ErpRepository.deleteEmployeeAtomic({
              client: supabaseClient,
              employeeId: String(spec.entityId),
              unitId: spec.targetUnit || "",
              prevPartitionsMap,
              nextDb,
              revisionsByKey,
              auditPayload,
            });
          }
          return ErpRepository.saveMutation({
            client: supabaseClient,
            prevPartitionsMap,
            nextDb,
            revisionsByKey,
            auditPayload,
          });
        },
        onDbChange: (nextDb) => {
          setDb(nextDb);
        },
        onSyncStateChange: (nextSync) => {
          setPendingMutationsCount(Number(nextSync.pendingCount || 0));
          setSyncStatus(nextSync.status);
          if (syncSavedTimerRef.current) {
            clearTimeout(syncSavedTimerRef.current);
            syncSavedTimerRef.current = null;
          }
          if (nextSync.status === "saved") {
            syncSavedTimerRef.current = setTimeout(() => {
              setSyncStatus((cur) => (cur === "saved" ? "idle" : cur));
              syncSavedTimerRef.current = null;
            }, 2000);
          }
        },
        onMutationSuccess: (_saved, spec) => {
          if (spec?.summary) mutationCallbacksRef.current.showToast?.(spec.summary, "ok");
        },
        onMutationError: (saveErr, spec, info) => {
          if (saveErr?.code === "REVISION_CONFLICT" && spec?.suppressConflictToast) return;
          const baseMsg = saveErr?.message || "Falha ao sincronizar com o servidor.";
          const suffix =
            info?.abortedCount > 0
              ? ` (${info.abortedCount} alteração(ões) pendente(s) cancelada(s) para manter consistência.)`
              : "";
          mutationCallbacksRef.current.showToast?.(`${baseMsg}${suffix}`, "err");
        },
        onSessionExpired: () => {
          setAuthState({ gate: "session_expired", profile: null, blockVariant: null });
        },
        onReloadRequired: () => {
          mutationCallbacksRef.current.reloadAuthorizedDatabase?.();
        },
      });
    }
    return mutationControllerRef.current;
  }, [supabaseClient]);

  // Carrega partições autorizadas quando o portão liberar `authenticated`
  // `silent: true` atualiza o estado em segundo plano sem desmontar telas com rascunho local (ex.: Modo edição)
  const reloadAuthorizedDatabase = useCallback(async ({ silent = false } = {}) => {
    if (!supabaseClient) return null;
    if (!silent) setDbLoading(true);
    setDbError("");
    try {
      const loaded = await ErpRepository.loadAuthorizedDatabase(supabaseClient);
      setSettings(loaded.settings || {});
      getMutationController().hydrate({
        db: loaded.db,
        partitionsMap: loaded.partitionsMap,
        revisionsByKey: loaded.revisionsByKey,
      });
      return loaded.db;
    } catch (err) {
      setDbError(err?.message || "Não foi possível carregar os dados autorizados.");
      return null;
    } finally {
      if (!silent) setDbLoading(false);
    }
  }, [supabaseClient, getMutationController]);

  useEffect(() => {
    mutationCallbacksRef.current = {
      showToast,
      reloadAuthorizedDatabase,
    };
  }, [showToast, reloadAuthorizedDatabase]);

  // Alerta de proteção contra fechamento acidental da aba enquanto houver mutações na fila
  useEffect(() => {
    if (pendingMutationsCount <= 0) return undefined;
    const handleBeforeUnload = (ev) => {
      ev.preventDefault();
      ev.returnValue = "Existem alterações pendentes de sincronização com o servidor.";
      return ev.returnValue;
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [pendingMutationsCount]);

  useEffect(() => {
    if (authState.gate !== "authenticated") return;
    let active = true;
    ErpRepository.loadAuthorizedDatabase(supabaseClient)
      .then((loaded) => {
        if (!active) return;
        setSettings(loaded.settings || {});
        getMutationController().hydrate({
          db: loaded.db,
          partitionsMap: loaded.partitionsMap,
          revisionsByKey: loaded.revisionsByKey,
        });
        setDbError("");
      })
      .catch((err) => {
        if (active) setDbError(err?.message || "Falha ao carregar partições.");
      });
    return () => {
      active = false;
    };
  }, [authState.gate, supabaseClient, getMutationController]);

  const activeProfile = authState.profile;

  const pendingSwapsList = swapSnapshot?.owner === activeProfile?.email ? swapSnapshot?.rows : null;
  const refreshServerNotifications = useCallback(async () => {
    if (!supabaseClient || authState.gate !== "authenticated" || !activeProfile) return;
    try {
      const notifRes = await ErpRepository.listNotifications(supabaseClient, 50);
      setServerNotifications((notifRes.notifications || []).map(n=>({...n,ownerId:activeProfile.id})));
      setUnreadNotifCount(Number(notifRes.unreadCount || 0));
      setPendingSwapCount(Number(notifRes.pendingSwapCount || 0));
      if (hasPermission(activeProfile.permissions || [], "REVIEW_SCHEDULE_SWAPS")) {
        const reqs = await ErpRepository.listSwapRequests(supabaseClient, {});
        setSwapSnapshot({ owner: activeProfile.email,
          rows: (reqs || []).filter((r) => r.status === "PENDING" || r.status === "IN_REVIEW")
        });
      } else {
        setSwapSnapshot(null);
      }
    } catch {
      setSwapSnapshot(null);
    }
  }, [supabaseClient, authState.gate, activeProfile]);

  useEffect(() => {
    if (authState.gate !== "authenticated" || !activeProfile) return;
    Promise.resolve().then(() => {
      refreshServerNotifications();
    });
    const timer = setInterval(refreshServerNotifications, 30000);
    return () => clearInterval(timer);
  }, [authState.gate, activeProfile, refreshServerNotifications]);

  // Unidades estritamente permitidas ao operador autenticado (GLOBAL / UNIT / SECTOR / SELF)
  const availableUnits = useMemo(() => {
    if (!db?.units || !activeProfile) return [];
    const activeList = db.units.filter((u) => u.active !== false);
    const scopeType = resolveUserScopeType(activeProfile);
    if (scopeType === "GLOBAL") return activeList;
    if (scopeType === "SELF") {
      const empId = activeProfile.linkedEmployeeId;
      if (!empId) return [];
      const emp = (db.employees || []).find((e) => e.id === empId);
      const empUnitIds = new Set(
        [emp?.homeUnitId, ...(emp?.authorizedUnitIds || [])].filter(Boolean)
      );
      return activeList.filter((u) => empUnitIds.has(u.id));
    }
    const allowedIds = getAuthorizedUnitIdsForProfile(activeProfile) || [];
    return activeList.filter((u) => allowedIds.includes(u.id));
  }, [db, activeProfile]);

  const effectiveUnitId = useMemo(() => {
    if (availableUnits.length === 0) return "";
    if (availableUnits.some((u) => u.id === selectedUnitId)) return selectedUnitId;
    return availableUnits[0].id;
  }, [availableUnits, selectedUnitId]);

  // Permissões visuais da navegação (respeitam previewRole apenas na UI para MASTER)
  const visualPermissions = useMemo(() => {
    if (!activeProfile) return [];
    if (previewRole && canSimulateRbacRole(activeProfile)) {
      return PERMISSIONS_BY_ROLE[previewRole] || [];
    }
    return activeProfile.permissions || [];
  }, [activeProfile, previewRole]);

  const swapSuggestionsEnabled = Boolean(settings?.allow_swap_suggestions?.enabled);

  const authorizedNavGroups = useMemo(
    () =>
      filterNavGroupsByPermissions(NAV_GROUPS, visualPermissions, {
        allowSwapSuggestions: swapSuggestionsEnabled,
      }),
    [visualPermissions, swapSuggestionsEnabled]
  );

  // Garante que o módulo ativo seja permitido pelas permissões visuais atuais
  const effectiveNavItem = useMemo(() => {
    const found = findNavItem(activeNavId, authorizedNavGroups);
    if (found) return found.item;
    return authorizedNavGroups[0]?.items?.[0] || null;
  }, [activeNavId, authorizedNavGroups]);

  // Notificações operacionais relevantes + notificações de solicitações de troca
  const notifications = useMemo(() => {
    const list = [];
    for (const sn of serverNotifications || []) {
      list.push({
        id: `srv_${sn.id}`,
        serverNotificationId: sn.id,
        isRead: Boolean(sn.isRead),
        title: sn.title,
        description: sn.body,
        targetItemId: hasPermission(visualPermissions, "REVIEW_SCHEDULE_SWAPS")
          ? "swap_center"
          : hasPermission(visualPermissions, "SUGGEST_SCHEDULE_SWAP")
            ? "my_swap_requests"
            : null,
      });
    }
    if (!db || !effectiveUnitId) return list;
    for (const ms of db.monthlySchedules || []) {
      if (ms.unitId === effectiveUnitId && ms.status === "IMPACTED_BY_PAST_CHANGE") {
        list.push({
          id: `imp_${ms.yearMonth}`,
          isRead: false,
          title: `Projeção impactada em ${ms.yearMonth}`,
          description: ms.impactWarning || "Edições em competência anterior exigem revisão.",
          targetItemId: "schedules",
        });
      }
    }
    const vacantUrgent = (db.workPositions || []).filter(
      (p) => p.unitId === effectiveUnitId && p.status === "OPEN_AUTHORIZED"
    ).length;
    if (vacantUrgent > 0 && hasPermission(visualPermissions, "CREATE_POSITIONS")) {
      list.push({
        id: "open_pos",
        isRead: false,
        title: `${vacantUrgent} posto(s) autorizado(s) em aberto`,
        description: "Consulte o quadro de postos e vagas da unidade ativa.",
        targetItemId: "positions",
      });
    }
    return list;
  }, [db, effectiveUnitId, serverNotifications, visualPermissions]);

  const notificationBadgeCount = useMemo(() => {
    if (hasPermission(visualPermissions, "REVIEW_SCHEDULE_SWAPS")) {
      return pendingSwapCount > 0 ? pendingSwapCount : unreadNotifCount;
    }
    if (hasPermission(visualPermissions, "SUGGEST_SCHEDULE_SWAP")) {
      return unreadNotifCount;
    }
    return notifications.filter((n) => !n.isRead).length;
  }, [visualPermissions, pendingSwapCount, unreadNotifCount, notifications]);

  // Mutação centralizada: valida no cliente (defesa em profundidade) e grava via RPC `erp_save_batch`
  const handleMutateDb = useCallback(
    ({
      permission,
      module,
      action,
      entityType,
      entityId,
      unitId,
      unitIds = null,
      summary,
      beforeState = null,
      afterState = null,
      atomicMode = null,
      personalData = null,
      coalesceKey = null,
      suppressReloadOnConflict = false,
      suppressConflictToast = false,
      updater,
    }) => {
      if (!activeProfile) {
        return Promise.reject(new Error("Sessão de operador não verificada."));
      }
      const targetUnit = unitId || effectiveUnitId;

      try {
        if (permission) {
          assertPermission(activeProfile, permission);
        }
        if (module !== "ESTRUTURA_ORGANIZACIONAL" && module !== "MOTOR_DE_REGRAS") {
          if (Array.isArray(unitIds) && unitIds.length > 0) {
            for (const uId of unitIds) {
              assertUnitAccess(activeProfile, uId);
            }
          } else if (targetUnit) {
            assertUnitAccess(activeProfile, targetUnit);
          }
        }
      } catch (permErr) {
        showToast(permErr.message, "err");
        const p = Promise.reject(permErr);
        p.catch(() => {});
        return p;
      }

      return getMutationController().enqueue({
        module,
        action,
        entityType,
        entityId,
        targetUnit,
        summary,
        beforeState,
        afterState,
        atomicMode,
        personalData,
        coalesceKey,
        suppressReloadOnConflict,
        suppressConflictToast,
        updater,
      });
    },
    [activeProfile, effectiveUnitId, showToast, getMutationController]
  );

  // Handlers de autenticação
  const handleSignIn = async (credentials) => {
    setDesktop(false);
    setSelectedYearMonth(currentYearMonth());
    setAuthBusy(true);
    setLoginNotice(null);
    try {
      const res = await signInOperator(credentials, supabaseClient);
      if (res.serviceUnavailable && supabaseClient) {
        setAuthState({ gate: "service_unavailable", profile: null, blockVariant: null });
        return res;
      }
      if (res.ok && res.gate) {
        setAuthState({
          gate: res.gate,
          profile: res.profile || null,
          blockVariant: res.blockVariant || null,
        });
      }
      return res;
    } finally {
      setAuthBusy(false);
    }
  };

  const handleForgotPassword = async (email) => {
    setAuthBusy(true);
    try {
      return await requestPasswordRecovery(email, supabaseClient);
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSetPassword = async (newPassword, mode) => {
    setAuthBusy(true);
    try {
      const res = await setDefinitivePassword(
        { newPassword, mode, profile: activeProfile },
        supabaseClient
      );
      if (res.ok && res.gate) {
        setAuthState({
          gate: res.gate,
          profile: res.profile || null,
          blockVariant: res.blockVariant || null,
        });
      }
      return res;
    } finally {
      setAuthBusy(false);
    }
  };

  const handleMfaVerify = async ({ factorId = null, code }) => {
    setAuthBusy(true);
    try {
      const res = await verifyTotpFactor({ factorId, code }, supabaseClient);
      if (res.ok && res.gate) {
        setAuthState({
          gate: res.gate,
          profile: res.profile || null,
          blockVariant: res.blockVariant || null,
        });
      }
      return res;
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSignOut = async () => {
    try {
      await signOutSecurely(supabaseClient);
    } finally {
      mutationControllerRef.current?.clear();
      setDb(null);
      setPreviewRole(null);previewApp(null);
      setAuthViewMode("login");
      setAuthState({ gate: "unauthenticated", profile: null, blockVariant: null });
    }
  };

  // ---------------------------------------------------------------------------
  // RENDERIZAÇÃO DO PORTÃO DE IDENTIDADE E ACESSO
  // ---------------------------------------------------------------------------
  if (authState.gate === "loading") {
    return (
      <div
        style={{
          minHeight: "100vh",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 14,
          background: "var(--erp-bg-canvas)",
          color: "var(--erp-ink)",
        }}
      >
        <UniaoLogo variant="original" size="md" idSuffix="boot" />
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, fontWeight: 600 }}>
          <Spinner size={16} />
          <span>Verificando credenciais e sessão corporativa...</span>
        </div>
      </div>
    );
  }

  if (authState.gate === "service_unavailable") {
    return (
      <ServiceUnavailablePage
        environmentLabel={APP_ENV_LABEL}
        busy={authBusy}
        onRetry={async () => {
          setAuthBusy(true);
          await refreshAuthGate();
          setAuthBusy(false);
        }}
      />
    );
  }

  if (authState.gate === "session_expired") {
    return (
      <SessionExpiredPage
        environmentLabel={APP_ENV_LABEL}
        onContinue={() => {
          setLoginNotice("Sua sessão anterior expirou. Autentique-se novamente.");
          setAuthState({ gate: "unauthenticated", profile: null, blockVariant: null });
        }}
      />
    );
  }

  if (authState.gate === "account_blocked") {
    return (
      <AccountBlockedPage
        environmentLabel={APP_ENV_LABEL}
        variant={authState.blockVariant || "deactivated"}
        onSignOut={handleSignOut}
      />
    );
  }

  if (
    authState.gate === "set_password_invite" ||
    authState.gate === "set_password_recovery" ||
    authState.gate === "set_password_forced"
  ) {
    const modeMap = {
      set_password_invite: "invite",
      set_password_recovery: "recovery",
      set_password_forced: "forced",
    };
    const mode = modeMap[authState.gate];
    return (
      <SetPasswordPage
        environmentLabel={APP_ENV_LABEL}
        mode={mode}
        profile={activeProfile}
        busy={authBusy}
        onSubmit={(pwd) => handleSetPassword(pwd, mode)}
        onCancel={handleSignOut}
      />
    );
  }

  if (authState.gate === "mfa_enroll_required") {
    return (
      <MfaEnrollPage
        environmentLabel={APP_ENV_LABEL}
        onStart={() => startTotpEnrollment(supabaseClient)}
        onVerify={handleMfaVerify}
        onSignOut={handleSignOut}
        busy={authBusy}
      />
    );
  }

  if (authState.gate === "mfa_verify_required") {
    return (
      <MfaVerifyPage
        environmentLabel={APP_ENV_LABEL}
        onSubmit={handleMfaVerify}
        onSignOut={handleSignOut}
        busy={authBusy}
      />
    );
  }

  if (authState.gate !== "authenticated") {
    if (authViewMode === "forgot") {
      return (
        <ForgotPasswordPage
          environmentLabel={APP_ENV_LABEL}
          onSubmit={handleForgotPassword}
          onBack={() => setAuthViewMode("login")}
          busy={authBusy}
        />
      );
    }
    return (
      <LoginPage
        mobile={appLink || mobile}
        environmentLabel={APP_ENV_LABEL}
        onSubmit={handleSignIn}
        onForgotPassword={() => setAuthViewMode("forgot")}
        busy={authBusy}
        notice={loginNotice}
      />
    );
  }

  // ---------------------------------------------------------------------------
  // AMBIENTE AUTENTICADO E AUTORIZADO
  // ---------------------------------------------------------------------------
  const activeModuleKey = effectiveNavItem?.moduleKey || "schedules";
  const activeParams = effectiveNavItem?.params || {};
  const canManageStructure = visualPermissions.includes("MANAGE_STRUCTURE");
  const isUnitIndependentModule =
    activeModuleKey.startsWith("admin_") ||
    activeModuleKey === "organization" ||
    activeModuleKey === "rules_shifts" ||
    activeModuleKey === "swap_center";
  const isEmptyEnvironmentWithoutUnits = (db?.units || []).filter((u) => u.active !== false).length === 0;

  const openSimulation=canSimulateRbacRole(activeProfile) && !previewRole ? previewApp : undefined;
  if(openSimulation && mobilePreview && db && !dbError && !dbLoading && effectiveUnitId){
    return <Suspense fallback={<p>Carregando simulação…</p>}>
      <MobilePreview db={db} units={availableUnits} initialUnit={effectiveUnitId} initialMonth={selectedYearMonth}
        initialRole={mobilePreview} permissions={PERMISSIONS_BY_ROLE} enabled={swapSuggestionsEnabled} close={()=>previewApp(null)}/>
    </Suspense>;
  }
  const mobileAllowed = (appLink || mobile) && !previewRole;
  if (mobileAllowed && !desktop && (dbError || !db || dbLoading || !effectiveUnitId ||
    !findNavItem("schedules",authorizedNavGroups) || settings?.maintenance_mode?.enabled)) {
    const waiting = !dbError && (!db || dbLoading);
    return <main style={{maxWidth:480,margin:"auto",padding:24}}>
      <h1>União Equipe</h1>
      <p role="status">{dbError ? "Erro ao carregar a escala." : waiting ? "Carregando sua escala…" :
        settings?.maintenance_mode?.enabled ? settings.maintenance_mode.message || "Sistema em manutenção" :
        !effectiveUnitId ? "Nenhuma loja vinculada à conta." : "Conta sem acesso à escala."}</p>
      {!waiting && <><button className="erp-btn" onClick={()=>setDesktop(true)}>Abrir ERP completo</button>
        <button className="erp-btn" onClick={handleSignOut}>Sair</button></>}
    </main>;
  }
  if (mobileAllowed && !desktop) {
    return <Suspense fallback={<p>Carregando escala…</p>}>
      <MobileSchedule previewApp={openSimulation} key={activeProfile.id} db={db} user={activeProfile} scope={resolveUserScopeType(activeProfile)}
        units={availableUnits} unit={effectiveUnitId} setUnit={setSelectedUnitId}
        month={selectedYearMonth} setMonth={setSelectedYearMonth} logout={handleSignOut}
        menu={authorizedNavGroups.flatMap(g=>g.items)}
        inbox={{items:serverNotifications.filter(n=>n.ownerId===activeProfile.id),mark:async id=>{
          await ErpRepository.markNotificationRead(supabaseClient,id);
          await refreshServerNotifications();
        },open:item=>{
          if(availableUnits.some(u=>u.id===item.unitId)){
            setSelectedUnitId(item.unitId);
            if(item.yearMonth)setSelectedYearMonth(item.yearMonth);
          }
          if(item.swapRequestId && findNavItem("swap_center",authorizedNavGroups)){setActiveNavId("swap_center");setDesktop(true);}
        }}}
        swapsEnabled={swapSuggestionsEnabled}
        submitSwap={async payload=>{
          await ErpRepository.createSwapRequest(supabaseClient,payload);
          await refreshServerNotifications();
        }}
        exit={id=>{setActiveNavId(id);setDesktop(true);}}/>
    </Suspense>;
  }
  return (
    <AppShell
      navGroups={authorizedNavGroups}
      activeItemId={effectiveNavItem?.id || activeNavId}
      onNavigate={setActiveNavId}
      units={availableUnits}
      selectedUnitId={effectiveUnitId}
      onSelectUnit={setSelectedUnitId}
      selectedYearMonth={selectedYearMonth}
      user={activeProfile}
      previewRole={previewRole}
      onClearPreviewRole={() => setPreviewRole(null)}
      syncStatus={syncStatus}
      pendingMutationsCount={pendingMutationsCount}
      notifications={notifications}
      notificationBadgeCount={notificationBadgeCount}
      onMarkNotificationRead={async (notifId) => {
        await ErpRepository.markNotificationRead(supabaseClient, notifId);
        await refreshServerNotifications();
      }}
      onMarkAllNotificationsRead={async () => {
        await ErpRepository.markNotificationRead(supabaseClient, null);
        await refreshServerNotifications();
      }}
      themeId={themeId}
      onChangeTheme={setThemeId}
      density={density}
      onChangeDensity={setDensity}
      maintenanceBanner={settings?.maintenance_mode}
      onSignOut={handleSignOut}
    >
      {mobileAllowed && desktop && <button className="erp-btn erp-btn--primary" onClick={()=>setDesktop(false)}>Voltar à escala mobile</button>}
      {toastMsg && (
        <div
          className="no-print"
          role="status"
          aria-live="polite"
          style={{
            position: "fixed",
            top: 62,
            right: 22,
            zIndex: 3000,
            background: toastMsg.type === "err" ? "var(--erp-danger)" : "#0F1E36",
            color: "#FFFFFF",
            borderLeft: `4px solid ${toastMsg.type === "err" ? "#FCA5A5" : "#22C55E"}`,
            padding: "11px 16px",
            borderRadius: 6,
            fontSize: 12.5,
            fontWeight: 600,
            lineHeight: 1.4,
            boxShadow: "0 12px 28px rgba(15, 23, 42, 0.28)",
            maxWidth: 480,
          }}
        >
          {toastMsg.text}
        </div>
      )}

      {dbError ? (
        <Alert tone="danger" title="Erro ao carregar dados operacionais">
          {dbError}
        </Alert>
      ) : !db || dbLoading ? (
        <div
          style={{
            padding: "48px 20px",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 10,
            fontSize: 13,
            color: "var(--erp-ink-muted)",
          }}
        >
          <Spinner size={16} />
          <span>Carregando partições autorizadas...</span>
        </div>
      ) : availableUnits.length === 0 && !isUnitIndependentModule ? (
        isEmptyEnvironmentWithoutUnits && canManageStructure ? (
          <Alert tone="info" title="Ambiente inicializado — Cadastre a primeira unidade operacional">
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <span>
                Este ambiente ainda não possui empresas ou unidades operacionais cadastradas.
                Inicie a configuração estrutural cadastrando a empresa e a primeira filial
                diretamente pela interface.
              </span>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="erp-btn erp-btn--primary erp-btn--sm"
                  onClick={() => setActiveNavId("org_units")}
                >
                  Cadastrar primeira unidade
                </button>
                <button
                  type="button"
                  className="erp-btn erp-btn--secondary erp-btn--sm"
                  onClick={() => setActiveNavId("org_companies")}
                >
                  Configurar dados da empresa
                </button>
              </div>
            </div>
          </Alert>
        ) : (
          <Alert tone="warning" title="Nenhuma unidade operacional vinculada">
            Sua conta não possui filiais autorizadas para consulta operacional. Solicite a atribuição
            de unidades ao administrador MASTER.
          </Alert>
        )
      ) : (
        <Suspense
          fallback={
            <div
              style={{
                padding: "36px 20px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
                fontSize: 13,
                color: "var(--erp-ink-muted)",
              }}
            >
              <Spinner size={16} />
              <span>Carregando módulo operacional...</span>
            </div>
          }
        >
          {activeModuleKey === "dashboard" && (
            <DashboardAndBiModule
              key={effectiveUnitId}
              units={availableUnits}
              destinations={authorizedNavGroups.flatMap(group => group.items.map(item => item.id))}
              canSchedule={visualPermissions.includes("VIEW_SCHEDULE")}
              swaps={pendingSwapsList}
              db={db}
              selectedUnitId={effectiveUnitId}
              selectedYearMonth={selectedYearMonth}
              setSelectedYearMonth={setSelectedYearMonth}
              onNavigate={(id, context = {}) => {
                if (!findNavItem(id, authorizedNavGroups)) return;
                if (context.month) setSelectedYearMonth(context.month);
                setNavigation({ id, context, unit: effectiveUnitId });
              }}
            />
          )}

          {activeModuleKey === "schedules" && (
            <ScheduleGridModule
              initialDay={navigation.unit === effectiveUnitId ? navigation.context?.day : undefined}
              initialSectorId={navigation.id === "schedules" && navigation.unit === effectiveUnitId ? navigation.context?.sector : ""}
              db={db}
              selectedUnitId={effectiveUnitId}
              selectedYearMonth={selectedYearMonth}
              setSelectedYearMonth={setSelectedYearMonth}
              currentUser={activeProfile}
              currentUserRole={previewRole || activeProfile.role}
              currentUserEmail={activeProfile.email}
              permissions={visualPermissions}
              isPreviewingRole={Boolean(previewRole)}
              swapSuggestionsEnabled={swapSuggestionsEnabled}
              pendingSwapRequests={pendingSwapsList || []}
              supabaseClient={supabaseClient}
              syncStatus={syncStatus}
              pendingMutationsCount={pendingMutationsCount}
              onMutateDb={handleMutateDb}
              onSwapRequestCreated={refreshServerNotifications}
              onReloadDatabase={reloadAuthorizedDatabase}
              onRefreshProfile={refreshActiveProfile}
              onNavigate={setActiveNavId}
              onNotify={showToast}
            />
          )}

          {activeModuleKey === "swap_center" && (
            <SwapRequestsCenterModule
              initialScope={navigation.id === "swap_center" ? navigation.context : undefined}
              db={db}
              currentUser={activeProfile}
              effectiveRole={previewRole || activeProfile.role}
              permissions={visualPermissions}
              settings={settings}
              onSettingsUpdated={setSettings}
              supabaseClient={supabaseClient}
              onReloadDatabase={async () => {
                await reloadAuthorizedDatabase();
                await refreshServerNotifications();
              }}
              onRefreshNotifications={refreshServerNotifications}
              onSelectUnitAndMonth={(unitId, ym) => {
                if (unitId) setSelectedUnitId(unitId);
                if (ym) setSelectedYearMonth(ym);
                setActiveNavId("schedules");
              }}
              onNotify={showToast}
            />
          )}

          {activeModuleKey === "my_swap_requests" && (
            <MySwapRequestsModule
              db={db}
              currentUser={activeProfile}
              swapSuggestionsEnabled={swapSuggestionsEnabled}
              supabaseClient={supabaseClient}
              onNavigate={setActiveNavId}
              onNotify={showToast}
            />
          )}

          {activeModuleKey === "my_profile_info" && (
            <EmployeeSelfProfileModule
              db={db}
              currentUser={activeProfile}
              selectedYearMonth={selectedYearMonth}
              supabaseClient={supabaseClient}
            />
          )}

          {(activeModuleKey === "organization" || activeModuleKey === "positions") && (
            <OrganizationAndPositionsModule
              initialStatus={navigation.id === "positions" && navigation.unit === effectiveUnitId ? navigation.context?.status : ""}
              key={`org_${effectiveNavItem?.id || activeModuleKey}`}
              db={db}
              selectedUnitId={effectiveUnitId}
              setSelectedUnitId={setSelectedUnitId}
              selectedYearMonth={selectedYearMonth}
              initialTab={activeParams.initialTab || "positions"}
              initialSection={activeParams.section || null}
              currentUser={activeProfile}
              permissions={visualPermissions}
              onMutateDb={handleMutateDb}
              onNotify={showToast}
            />
          )}

          {(activeModuleKey === "employees" || activeModuleKey === "vacations") && (
            <EmployeesAndAvailabilityModule
              key={`emp_${effectiveNavItem?.id || activeModuleKey}`}
              db={db}
              selectedUnitId={effectiveUnitId}
              selectedYearMonth={selectedYearMonth}
              initialTab={activeParams.initialTab || "employees"}
              currentUser={activeProfile}
              permissions={visualPermissions}
              isPreviewingRole={Boolean(previewRole)}
              availableUnits={availableUnits}
              supabaseClient={supabaseClient}
              onMutateDb={handleMutateDb}
              onNotify={showToast}
            />
          )}

          {(activeModuleKey === "rules_shifts" || activeModuleKey === "calendar") && (
            <RulesShiftsAndCalendarModule
              selectedYearMonth={selectedYearMonth}
              key={`rul_${effectiveNavItem?.id || activeModuleKey}_${effectiveUnitId}`}
              db={db}
              selectedUnitId={effectiveUnitId}
              availableUnits={availableUnits}
              initialTab={activeParams.initialTab || "rules"}
              currentUser={activeProfile}
              permissions={visualPermissions}
              onMutateDb={handleMutateDb}
              onNotify={showToast}
            />
          )}

          {activeModuleKey.startsWith("admin_") && (
            <AdminAndAuditModule
              section={activeModuleKey}
              units={availableUnits}
              allUnits={db.units || []}
              sectors={db.sectors || []}
              employees={db.employees || []}
              currentUser={activeProfile}
              permissions={activeProfile.permissions || []}
              previewRole={previewRole}
              onChangePreviewRole={setPreviewRole}
              previewApp={openSimulation}
              settings={settings}
              onSettingsUpdated={setSettings}
              supabaseClient={supabaseClient}
              onReloadDatabase={reloadAuthorizedDatabase}
              onNotify={showToast}
            />
          )}
        </Suspense>
      )}
    </AppShell>
  );
}
