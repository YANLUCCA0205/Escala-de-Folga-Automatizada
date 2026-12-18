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
  const dbRef = useRef(null);
  const [settings, setSettings] = useState({});
  const [dbLoading, setDbLoading] = useState(false);
  const [dbError, setDbError] = useState("");
  const partitionsRef = useRef(new Map());
  const revisionsRef = useRef(new Map());
  const saveQueueRef = useRef(Promise.resolve());
  const queueEpochRef = useRef(0);

  // Navegação e contexto global único de unidade
  const [activeNavId, setActiveNavId] = useState("schedules");
  const [selectedUnitId, setSelectedUnitId] = useState("");
  const [selectedYearMonth, setSelectedYearMonth] = useState("2026-11");
  const [previewRole, setPreviewRole] = useState(null); // estritamente visual (exclusivo MASTER)
  const [syncStatus, setSyncStatus] = useState("idle");
  const [toastMsg, setToastMsg] = useState(null);
  const [serverNotifications, setServerNotifications] = useState([]);
  const [unreadNotifCount, setUnreadNotifCount] = useState(0);
  const [pendingSwapCount, setPendingSwapCount] = useState(0);
  const [pendingSwapsList, setPendingSwapsList] = useState([]);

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
        setDb(null);
        partitionsRef.current = new Map();
        revisionsRef.current = new Map();
        setPreviewRole(null);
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

  // Carrega partições autorizadas quando o portão liberar `authenticated`
  const reloadAuthorizedDatabase = useCallback(async () => {
    if (!supabaseClient) return;
    setDbLoading(true);
    setDbError("");
    try {
      const loaded = await ErpRepository.loadAuthorizedDatabase(supabaseClient);
      partitionsRef.current = loaded.partitionsMap;
      revisionsRef.current = loaded.revisionsByKey;
      setSettings(loaded.settings || {});
      dbRef.current = loaded.db;
      setDb(loaded.db);
    } catch (err) {
      setDbError(err?.message || "Não foi possível carregar os dados autorizados.");
    } finally {
      setDbLoading(false);
    }
  }, [supabaseClient]);

  useEffect(() => {
    if (authState.gate !== "authenticated") return;
    let active = true;
    ErpRepository.loadAuthorizedDatabase(supabaseClient)
      .then((loaded) => {
        if (!active) return;
        partitionsRef.current = loaded.partitionsMap;
        revisionsRef.current = loaded.revisionsByKey;
        setSettings(loaded.settings || {});
        dbRef.current = loaded.db;
        setDb(loaded.db);
        setDbError("");
      })
      .catch((err) => {
        if (active) setDbError(err?.message || "Falha ao carregar partições.");
      });
    return () => {
      active = false;
    };
  }, [authState.gate, supabaseClient]);

  const activeProfile = authState.profile;

  const refreshServerNotifications = useCallback(async () => {
    if (!supabaseClient || authState.gate !== "authenticated" || !activeProfile) return;
    try {
      const notifRes = await ErpRepository.listNotifications(supabaseClient, 50);
      setServerNotifications(notifRes.notifications || []);
      setUnreadNotifCount(Number(notifRes.unreadCount || 0));
      setPendingSwapCount(Number(notifRes.pendingSwapCount || 0));
      if (hasPermission(activeProfile.permissions || [], "REVIEW_SCHEDULE_SWAPS")) {
        const reqs = await ErpRepository.listSwapRequests(supabaseClient, {});
        setPendingSwapsList(
          (reqs || []).filter((r) => r.status === "PENDING" || r.status === "IN_REVIEW")
        );
      } else {
        setPendingSwapsList([]);
      }
    } catch {
      // Silencia erro de telemetria secundária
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

      let resolveMutation;
      let rejectMutation;
      const mutationPromise = new Promise((resolve, reject) => {
        resolveMutation = resolve;
        rejectMutation = reject;
      });
      // Evita UnhandledPromiseRejection em chamadores síncronos que não usam `await`
      mutationPromise.catch(() => {});

      const prevDb = dbRef.current;
      if (!prevDb) {
        const err = new Error("Base operacional não carregada.");
        const p = Promise.reject(err);
        p.catch(() => {});
        return p;
      }

      const nextDb = structuredClone(prevDb);
      updater(nextDb);
      nextDb.schemaRevision = Number(nextDb.schemaRevision || 1) + 1;

      if (
        entityId &&
        (String(action || "").includes("EXCLUIR") || String(action || "").includes("REMOVER"))
      ) {
        // INC-02: grava tombstones na partição de domínio correspondente (nunca em GLOBAL/structure para operações de unidade)
        if (module === "ESTRUTURA_ORGANIZACIONAL") {
          const tombstones = new Set(nextDb.deletedEntityIds || []);
          tombstones.add(String(entityId));
          nextDb.deletedEntityIds = Array.from(tombstones);
        } else if (module === "MOTOR_DE_REGRAS") {
          const ruleTombs = new Set(nextDb.deletedRuleEntityIds || []);
          ruleTombs.add(String(entityId));
          nextDb.deletedRuleEntityIds = Array.from(ruleTombs);
        } else if (targetUnit) {
          const kindMap = {
            QUADRO_DE_VAGAS: "positions",
            COLABORADORES: "employees",
            DISPONIBILIDADE_FERIAS: "availability",
            CALENDARIO_MERCADO: "calendar",
          };
          const partKind = kindMap[module];
          if (partKind) {
            const partKey = `${targetUnit}|${partKind}`;
            if (!nextDb.deletedIdsByPartition) nextDb.deletedIdsByPartition = {};
            const curTombs = new Set(nextDb.deletedIdsByPartition[partKey] || []);
            curTombs.add(String(entityId));
            nextDb.deletedIdsByPartition[partKey] = Array.from(curTombs);
          }
        }
      }

      dbRef.current = nextDb;
      setDb(nextDb);
      setSyncStatus("saving");

      const enqueuedEpoch = queueEpochRef.current;
      saveQueueRef.current = saveQueueRef.current
        .catch(() => {})
        .then(() => {
          // REV-02: Se uma gravação anterior na fila falhou, aborta mutações dependentes obsoletas
          if (queueEpochRef.current !== enqueuedEpoch) {
            const abortErr = new Error("Operação cancelada automaticamente porque uma gravação anterior falhou. Recarregando estado atualizado.");
            abortErr.code = "QUEUE_ABORTED_AFTER_ERROR";
            throw abortErr;
          }
          const auditPayload = {
            module,
            action,
            entityType,
            entityId,
            unitId: targetUnit || null,
            summary,
            beforeState,
            afterState,
          };
          if (atomicMode === "admit") {
            return ErpRepository.admitEmployeeAtomic({
              client: supabaseClient,
              personalData,
              prevPartitionsMap: partitionsRef.current,
              nextDb,
              revisionsByKey: revisionsRef.current,
              auditPayload,
            });
          }
          if (atomicMode === "delete" && entityId) {
            return ErpRepository.deleteEmployeeAtomic({
              client: supabaseClient,
              employeeId: String(entityId),
              unitId: targetUnit || "",
              prevPartitionsMap: partitionsRef.current,
              nextDb,
              revisionsByKey: revisionsRef.current,
              auditPayload,
            });
          }
          return ErpRepository.saveMutation({
            client: supabaseClient,
            prevPartitionsMap: partitionsRef.current,
            nextDb,
            revisionsByKey: revisionsRef.current,
            auditPayload,
          });
        })
        .then((saved) => {
          partitionsRef.current = saved.partitionsMap;
          revisionsRef.current = saved.revisionsByKey;
          // REV-02: Reconcilia alterações produzidas pelo servidor (ex.: validatedEntriesHash, rebaixamento indireto)
          if (saved.reconciledDb) {
            dbRef.current = saved.reconciledDb;
            setDb(saved.reconciledDb);
          }
          setSyncStatus("saved");
          setTimeout(() => setSyncStatus("idle"), 2000);
          if (summary) showToast(summary, "ok");
          resolveMutation(saved);
        })
        .catch((saveErr) => {
          if (saveErr?.code !== "QUEUE_ABORTED_AFTER_ERROR") {
            queueEpochRef.current += 1;
          }
          setSyncStatus("error");
          // Reverte estado otimista em memória caso a gravação falhe
          if (dbRef.current && dbRef.current.schemaRevision === nextDb.schemaRevision) {
            dbRef.current = prevDb;
            setDb(prevDb);
          }
          showToast(saveErr?.message || "Falha ao sincronizar com o servidor.", "err");
          if (saveErr?.code === "UNAUTHENTICATED") {
            setAuthState({ gate: "session_expired", profile: null, blockVariant: null });
          } else if (
            saveErr?.code === "REVISION_CONFLICT" ||
            saveErr?.code === "SCHEDULE_LOCKED" ||
            saveErr?.code === "SCHEDULE_LOCKED_INDIRECT" ||
            saveErr?.code === "FORBIDDEN" ||
            saveErr?.code === "FORBIDDEN_UNIT"
          ) {
            reloadAuthorizedDatabase();
          }
          rejectMutation(saveErr);
        });

      return mutationPromise;
    },
    [activeProfile, effectiveUnitId, supabaseClient, showToast, reloadAuthorizedDatabase]
  );

  // Handlers de autenticação
  const handleSignIn = async (credentials) => {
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
      setDb(null);
      partitionsRef.current = new Map();
      revisionsRef.current = new Map();
      setPreviewRole(null);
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
              db={db}
              selectedUnitId={effectiveUnitId}
              selectedYearMonth={selectedYearMonth}
              setSelectedYearMonth={setSelectedYearMonth}
              onNavigate={setActiveNavId}
            />
          )}

          {activeModuleKey === "schedules" && (
            <ScheduleGridModule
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
              pendingSwapRequests={pendingSwapsList}
              supabaseClient={supabaseClient}
              syncStatus={syncStatus}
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
              key={`rul_${effectiveNavItem?.id || activeModuleKey}`}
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
