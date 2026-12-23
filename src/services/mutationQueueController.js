import { protectSundays } from "../domain/specialSunday.js";
// =============================================================================
// CONTROLADOR DE FILA DE MUTAÇÕES E RECONCILIAÇÃO OTIMISTA (REV-02 / FASE P4)
// Garante:
//   • Separação estrita entre estado confirmado pelo servidor (`confirmedDb`)
//     e estado otimista pendente (`optimisticDb`).
//   • Reconciliação ordenada de `updatedPartitions` / `reconciledDb` sem jamais
//     reverter alterações otimistas ainda pendentes na fila.
//   • Rebase automático de mutações enfileiradas sobre o último snapshot
//     confirmado (preservando mutações server-side como `VALIDATED -> DRAFT`
//     e `validatedEntriesHash` entre RPCs consecutivas).
//   • Recuperação segura em falhas intermediárias, restaurando o último estado
//     realmente confirmado pelo servidor (nunca um otimista falho) e cancelando
//     mutações dependentes com feedback explícito.
// =============================================================================

export const RELOAD_TRIGGER_ERROR_CODES = new Set([
  "REVISION_CONFLICT",
  "SCHEDULE_LOCKED",
  "SCHEDULE_LOCKED_INDIRECT",
  "FORBIDDEN",
  "FORBIDDEN_UNIT",
]);

/**
 * Aplica tombstones de exclusão na partição de domínio correspondente (INC-02).
 */
export function applyTombstonesToDraft(draft, { module, action, entityId, targetUnit }) {
  if (!entityId) return;
  const actionStr = String(action || "");
  if (!actionStr.includes("EXCLUIR") && !actionStr.includes("REMOVER")) return;

  if (module === "ESTRUTURA_ORGANIZACIONAL") {
    const tombstones = new Set(draft.deletedEntityIds || []);
    tombstones.add(String(entityId));
    draft.deletedEntityIds = Array.from(tombstones);
    return;
  }
  if (module === "MOTOR_DE_REGRAS") {
    const ruleTombs = new Set(draft.deletedRuleEntityIds || []);
    ruleTombs.add(String(entityId));
    draft.deletedRuleEntityIds = Array.from(ruleTombs);
    return;
  }
  if (targetUnit) {
    const kindMap = {
      QUADRO_DE_VAGAS: "positions",
      COLABORADORES: "employees",
      DISPONIBILIDADE_FERIAS: "availability",
      CALENDARIO_MERCADO: "calendar",
    };
    const partKind = kindMap[module];
    if (partKind) {
      const partKey = `${targetUnit}|${partKind}`;
      if (!draft.deletedIdsByPartition) draft.deletedIdsByPartition = {};
      const curTombs = new Set(draft.deletedIdsByPartition[partKey] || []);
      curTombs.add(String(entityId));
      draft.deletedIdsByPartition[partKey] = Array.from(curTombs);
    }
  }
}

function applySpecToBaseDb(baseDb, spec) {
  const nextDb = structuredClone(baseDb);
  spec.updater(nextDb);
  protectSundays(baseDb,nextDb,spec);
  nextDb.schemaRevision = Number(nextDb.schemaRevision || 1) + 1;
  applyTombstonesToDraft(nextDb, spec);
  return nextDb;
}

/**
 * Cria o controlador serializado de mutações otimistas com reconciliação segura.
 */
export function createMutationQueueController({
  persistMutation,
  onDbChange = null,
  onSyncStateChange = null,
  onMutationSuccess = null,
  onMutationError = null,
  onReloadRequired = null,
  onSessionExpired = null,
}) {
  let confirmedDb = null;
  let optimisticDb = null;
  let confirmedPartitionsMap = new Map();
  let confirmedRevisionsByKey = new Map();
  let confirmedSeq = 0;
  let epoch = 0;
  let nextOpId = 1;
  let draining = false;
  let syncState = { status: "idle", pendingCount: 0, lastError: null };
  /** @type {Array<{ id: number, epoch: number, spec: any, baseConfirmedSeq: number, initialCandidateDb: any, status: string, resolve: Function, reject: Function }>} */
  let pendingOps = [];

  const emitSyncState = (next) => {
    syncState = { ...next };
    onSyncStateChange?.(syncState);
  };

  const emitDb = (nextDb) => {
    optimisticDb = nextDb;
    onDbChange?.(nextDb);
  };

  const abortQueuedOps = (code, message) => {
    if (pendingOps.length === 0) return;
    const toAbort = pendingOps;
    pendingOps = [];
    for (const queued of toAbort) {
      const abortErr = new Error(message);
      abortErr.code = code;
      queued.reject(abortErr);
    }
  };

  const hydrate = ({ db, partitionsMap, revisionsByKey }) => {
    epoch += 1;
    abortQueuedOps(
      "QUEUE_RESET_ON_RELOAD",
      "Operação pendente cancelada porque a base foi recarregada a partir do servidor."
    );
    confirmedDb = db || null;
    confirmedPartitionsMap = partitionsMap || new Map();
    confirmedRevisionsByKey = revisionsByKey || new Map();
    confirmedSeq += 1;
    emitDb(confirmedDb);
    emitSyncState({ status: "idle", pendingCount: 0, lastError: null });
  };

  const clear = () => {
    epoch += 1;
    abortQueuedOps("QUEUE_CLEARED", "Sessão encerrada antes da conclusão da gravação.");
    confirmedDb = null;
    confirmedPartitionsMap = new Map();
    confirmedRevisionsByKey = new Map();
    confirmedSeq += 1;
    emitDb(null);
    emitSyncState({ status: "idle", pendingCount: 0, lastError: null });
  };

  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      while (pendingOps.length > 0) {
        const op = pendingOps[0];
        if (op.epoch !== epoch) {
          pendingOps.shift();
          const abortErr = new Error(
            "Operação cancelada automaticamente porque uma gravação anterior falhou. Recarregando estado atualizado."
          );
          abortErr.code = "QUEUE_ABORTED_AFTER_ERROR";
          op.reject(abortErr);
          continue;
        }

        op.status = "in_flight";
        const opEpoch = op.epoch;

        let sentDb;
        try {
          if (op.baseConfirmedSeq === confirmedSeq && op.initialCandidateDb) {
            sentDb = op.initialCandidateDb;
          } else {
            sentDb = applySpecToBaseDb(confirmedDb, op.spec);
          }
        } catch (applyErr) {
          pendingOps.shift();
          epoch += 1;
          abortQueuedOps(
            "QUEUE_ABORTED_AFTER_ERROR",
            "Operação cancelada automaticamente porque uma gravação anterior falhou."
          );
          emitDb(confirmedDb);
          emitSyncState({
            status: "error",
            pendingCount: 0,
            lastError: applyErr?.message || "Falha ao preparar alteração local.",
          });
          onMutationError?.(applyErr, op.spec);
          op.reject(applyErr);
          break;
        }

        try {
          const saved = await persistMutation({
            prevPartitionsMap: confirmedPartitionsMap,
            nextDb: sentDb,
            revisionsByKey: confirmedRevisionsByKey,
            spec: op.spec,
          });

          // Se houve reload ou clear durante a RPC em voo, descarta resposta obsoleta
          if (epoch !== opEpoch) {
            const staleErr = new Error(
              "Resposta descartada porque a base local foi recarregada durante a gravação."
            );
            staleErr.code = "QUEUE_RESET_ON_RELOAD";
            op.reject(staleErr);
            break;
          }

          // Remove a operação concluída da cabeça da fila
          if (pendingOps[0] === op) {
            pendingOps.shift();
          }

          confirmedPartitionsMap = saved.partitionsMap || confirmedPartitionsMap;
          confirmedRevisionsByKey = saved.revisionsByKey || confirmedRevisionsByKey;
          if (!saved.noOp) {
            confirmedDb = saved.reconciledDb || sentDb;
          }
          confirmedSeq += 1;

          if (pendingOps.length === 0) {
            // Fila drenada: sincroniza exatamente o estado confirmado (incluindo mutações server-side)
            emitDb(confirmedDb);
            emitSyncState({ status: "saved", pendingCount: 0, lastError: null });
          } else {
            // Ainda existem alterações otimistas pendentes:
            // faz rebase ordenado sobre o novo confirmedDb sem JAMAIS reverter edições pendentes.
            let rebasedDb = confirmedDb;
            for (const queued of pendingOps) {
              rebasedDb = applySpecToBaseDb(rebasedDb, queued.spec);
            }
            emitDb(rebasedDb);
            emitSyncState({
              status: "saving",
              pendingCount: pendingOps.length,
              lastError: null,
            });
          }

          onMutationSuccess?.(saved, op.spec);
          op.resolve(saved);
        } catch (saveErr) {
          if (epoch !== opEpoch) {
            op.reject(saveErr);
            break;
          }

          if (pendingOps[0] === op) {
            pendingOps.shift();
          }

          if (saveErr?.code !== "QUEUE_ABORTED_AFTER_ERROR") {
            epoch += 1;
          }

          const abortedCount = pendingOps.length;
          abortQueuedOps(
            "QUEUE_ABORTED_AFTER_ERROR",
            "Operação cancelada automaticamente porque uma gravação anterior falhou. Recarregando estado atualizado."
          );

          // Restaura rigorosamente o último estado confirmado pelo servidor (nunca um otimista falho)
          emitDb(confirmedDb);
          emitSyncState({
            status: "error",
            pendingCount: 0,
            lastError: saveErr?.message || "Falha ao sincronizar com o servidor.",
            abortedCount,
          });

          onMutationError?.(saveErr, op.spec, { abortedCount });

          if (saveErr?.code === "UNAUTHENTICATED") {
            onSessionExpired?.(saveErr);
          } else if (RELOAD_TRIGGER_ERROR_CODES.has(saveErr?.code)) {
            onReloadRequired?.(saveErr);
          }

          op.reject(saveErr);
          break;
        }
      }
    } finally {
      draining = false;
      // Caso novas operações tenham sido enfileiradas no limite do finally
      if (pendingOps.length > 0 && pendingOps[0].epoch === epoch) {
        drain();
      }
    }
  };

  const enqueue = (spec) => {
    if (!optimisticDb || !confirmedDb) {
      const err = new Error("Base operacional não carregada.");
      const p = Promise.reject(err);
      p.catch(() => {});
      return p;
    }

    const wasEmpty = pendingOps.length === 0;
    const baseSeqAtEnqueue = confirmedSeq;
    let nextOptimistic;
    try {
      nextOptimistic = applySpecToBaseDb(optimisticDb, spec);
    } catch (err) {
      onMutationError?.(err,spec);
      const rejected = Promise.reject(err);
      rejected.catch(() => {});
      return rejected;
    }

    let resolveMutation;
    let rejectMutation;
    const mutationPromise = new Promise((resolve, reject) => {
      resolveMutation = resolve;
      rejectMutation = reject;
    });
    // Evita UnhandledPromiseRejection em chamadores síncronos que não usam await
    mutationPromise.catch(() => {});

    const op = {
      id: nextOpId++,
      epoch,
      spec,
      baseConfirmedSeq: baseSeqAtEnqueue,
      initialCandidateDb: wasEmpty ? nextOptimistic : null,
      status: "queued",
      resolve: resolveMutation,
      reject: rejectMutation,
    };

    pendingOps.push(op);
    emitDb(nextOptimistic);
    emitSyncState({
      status: "saving",
      pendingCount: pendingOps.length,
      lastError: null,
    });

    drain();
    return mutationPromise;
  };

  const getState = () => ({
    confirmedDb,
    optimisticDb,
    partitionsMap: confirmedPartitionsMap,
    revisionsByKey: confirmedRevisionsByKey,
    pendingCount: pendingOps.length,
    epoch,
    syncState,
  });

  return {
    hydrate,
    clear,
    enqueue,
    getState,
  };
}
