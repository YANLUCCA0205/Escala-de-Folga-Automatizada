# Roteiro de Homologação Operacional — Evolução Operacional e Integridade V2

Este roteiro destina-se à validação funcional assistida com as equipes de **RH**, **Diretoria de RH**, **DP**, **Gerência** e **Colaboradores** após publicação controlada. **Testes automatizados não substituem a homologação operacional descrita abaixo.**

---

## 1. Governança de Publicação e Reabertura (REV-01)

| # | Perfil | Cenário | Resultado Esperado | Status |
|---|---|---|---|---|
| H-01 | `HR` | Tentar alterar uma competência `PUBLISHED` diretamente | Operação bloqueada na grade e no servidor (`SCHEDULE_LOCKED`) | [ ] |
| H-02 | `HR` | Solicitar reabertura formal com justificativa (`>= 10` caracteres) | Solicitação registrada como `PENDING` e notificada à Diretoria de RH | [ ] |
| H-03 | `HR_DIRECTOR` | Recusar uma solicitação de reabertura | Solicitação passa a `REJECTED`; escala permanece `PUBLISHED` sem incremento de versão | [ ] |
| H-04 | `HR_DIRECTOR` | Aprovar uma solicitação de reabertura | Escala passa a `DRAFT` (`v+1`); versão anterior preservada como snapshot oficial | [ ] |
| H-05 | `EMPLOYEE` | Consultar a própria escala enquanto a `v+1` está em `DRAFT` | Colaborador continua visualizando a versão oficial `PUBLISHED` anterior | [ ] |
| H-06 | `HR_DIRECTOR` | Ativar e depois revogar delegação de `REOPEN_SCHEDULE` para `HR` | Permissões efetivas do `HR` refletem imediatamente; `HR` continua proibido de publicar (`PUBLISH_SCHEDULE`) | [ ] |

---

## 2. Afastamentos Emergenciais e Atestados Médicos (REV-06 e P1)

| # | Perfil | Cenário | Resultado Esperado | Status |
|---|---|---|---|---|
| H-07 | `HR` / `DP` | Lançar atestado médico (`AT`) em competência `PUBLISHED` | Registro aceito com status `PENDING_SCHEDULE_REVISION` e alerta de revisão criado | [ ] |
| H-08 | `HR` | Tentar encerrar o alerta como `INCORPORATED` antes de reabrir | Bloqueado (`SCHEDULE_STILL_PUBLISHED`) | [ ] |
| H-09 | `HR` + `HR_DIRECTOR` | Reabrir a escala, aplicar o atestado na grade e encerrar o alerta | Alerta marcado como `INCORPORATED`; célula `AT` exibida na grade, pré-visualização e PDF sem contar como dia trabalhado | [ ] |
| H-10 | `HR` | Conferir impressão e PDF contendo colaborador com `AT` | Exibe badge `AT` e legenda `Atestado (AT)` sem expor CID ou dados clínicos sensíveis | [ ] |

---

## 3. Impressão de Férias e Ordenação Alfabética (P1)

| # | Perfil | Cenário | Resultado Esperado | Status |
|---|---|---|---|---|
| H-11 | `HR` | Imprimir janeiro e fevereiro para férias de `05/01/2027` a `04/02/2027` | Janeiro exibe `05/01/2027 A 04/02/2027`; fevereiro mantém faixa limitada aos dias visíveis (01–04) e nota visível no rodapé com o período integral `05/01/2027 a 04/02/2027` | [ ] |
| H-12 | `HR` | Imprimir férias fracionadas adjacentes (dois períodos seguidos) | Faixas não se fundem indevidamente e exibem seus respectivos períodos | [ ] |
| H-13 | `HR` | Conferir grade, Estrutura Organizacional — Setores, filtros e PDF | Setores listados em ordem alfabética `pt-BR` sem alterar a ordem dos colaboradores ou rotação de folgas | [ ] |

---

## 4. Calendário Operacional — Cores e Multiunidade (P2)

| # | Perfil | Cenário | Resultado Esperado | Status |
|---|---|---|---|---|
| H-14 | `HR` | Cadastrar evento escolhendo cor (`Automática`, `Azul`, `Vermelho`, `Verde`, `Amarelo`, `Roxo`) | Mesma cor exibida na grade, pré-visualização e PDF; legenda atualizada; sem alteração de folgas ou almoços de oferta | [ ] |
| H-15 | `HR` | Cadastrar feriado simultaneamente em 3 unidades com checkboxes | Gravação atômica única com auditoria por unidade | [ ] |
| H-16 | `HR` | Repetir cadastro em data já existente em 1 das unidades | Modal exige decisão explícita: **Sobrescrever** ou **Preservar existentes e cadastrar só nas demais** | [ ] |
| H-17 | `HR` | Tentar alterar apenas a cor de um evento em competência `PUBLISHED` | Operação bloqueada; exige reabertura formal da competência | [ ] |

---

## 5. Planejamento Isolado por Setor (P3)

| # | Perfil | Cenário | Resultado Esperado | Status |
|---|---|---|---|---|
| H-18 | `HR` | Executar cada uma das 7 operações selecionando **Somente 1 setor** (Limpar, Escala manual vazia, Copiar, Converter em rascunho, Recalcular do zero, Recalcular com continuidade, Balancear almoços de domingo) | Somente o setor selecionado é alterado; demais setores, edições manuais externas e férias/atestados/afastamentos permanecem intactos | [ ] |
| H-19 | `HR` | Recalcular setor com colaborador transferido no meio do mês | Dias no setor anterior permanecem como âncoras imutáveis; conflitos de fronteira são informados sem ampliar o escopo automaticamente | [ ] |
| H-20 | `MANAGER` | Verificar botões de planejamento por setor | Gerente e Líder continuam sem permissão de edição/recalculo da escala | [ ] |

---

## 6. Edição Manual Rápida, Modo Pincel e Rateio (P4 / REV-02)

| # | Perfil | Cenário | Resultado Esperado | Status |
|---|---|---|---|---|
| H-21 | `HR` | Clicar rapidamente em 6+ células seguidas na grade mensal | Indicador `Sincronizando (N pendentes)...` visível; zero reversão visual; após recarregar a página, todas as 6+ alterações permanecem salvas | [ ] |
| H-22 | `HR` | Arrastar o Modo Pincel sobre 5+ células | Pré-visualização imediata durante o arraste e gravação em lote único ao soltar o mouse | [ ] |
| H-23 | `HR` | Editar colaborador em posto rateado visualizando a unidade compartilhada | Alteração salva na unidade proprietária sem reverter após sincronização e sem duplicar registros | [ ] |
| H-24 | `HR` (2 abas) | Editar a mesma escala em duas abas simultaneamente | Segunda aba recebe aviso de conflito de revisão e recarrega o estado mais recente sem sobrescrita silenciosa | [ ] |

---

## 7. Assinatura de Homologação

- **Responsável RH:** ____________________________ Data: ___/___/_____
- **Diretoria de RH:** ___________________________ Data: ___/___/_____
- **Engenharia / TI:** ___________________________ Data: ___/___/_____
