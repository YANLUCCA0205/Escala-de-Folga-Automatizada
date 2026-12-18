// =============================================================================
// TESTES AUTOMATIZADOS PÓS-HOMOLOGAÇÃO — REPRESENTAÇÃO VISUAL DA ESCALA IMPRESSA
// (PADRÃO OPERACIONAL UNIÃO) E CONTROLE ÚNICO DA BARRA LATERAL
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import {
  PRINT_GEOMETRY_MM,
  buildSchedulePrintDocument,
  buildSchedulePdfFilename,
  listPrintableUnitSectors,
  resolveFallbackDayStatus,
  wrapTextLines,
} from "../domain/schedulePrintDocument.js";
import {
  calculateEmployeeMonthlyWorkload,
  computeEmployeeRotationRanks,
  generateEmployeeScheduleForMonth,
} from "../domain/scheduleEngine.js";
import { sortSectorsPtBr } from "../domain/sectorSort.js";
import {
  CALENDAR_COLOR_OPTIONS,
  isOperationalSundayOrHolidayDay,
  resolveCalendarDayVisual,
} from "../domain/calendarVisuals.js";
import { generateSchedulePdfBytes } from "../domain/schedulePdfExporter.js";
import { NAV_GROUPS, filterNavGroupsByPermissions } from "../layout/navigation.js";

export function createFictitiousScheduleTestDb({
  unitId = "LOJA_02",
  yearMonth = "2026-11",
  scheduleStatus = "PUBLISHED",
  versionNumber = 2,
  employeesPerSector = [14, 18, 12, 10],
  vacantPerSector = 3,
} = {}) {
  const companies = [
    {
      id: "COMP_UNIAO",
      legalName: "Grupo União Supermercados Ltda.",
      tradeName: "União Supermercados",
      cnpj: "00.000.000/0001-00",
    },
  ];
  const units = [
    { id: "LOJA_01", code: "LJ01", name: "LOJA 01 - CENTRO", city: "Fortaleza/CE" },
    { id: "LOJA_02", code: "LJ02", name: "LOJA 02 - ALDEOTA", city: "Fortaleza/CE" },
    { id: "LOJA_03", code: "LJ03", name: "LOJA 03 - JOAQUIM TÁVORA", city: "Fortaleza/CE" },
  ];
  const sectors = [
    { id: "SEC_CAIXA", name: "Frente de Loja / Caixas", minDailyCoverage: 4 },
    { id: "SEC_MERCEARIA", name: "Mercearia e Reposição", minDailyCoverage: 4 },
    { id: "SEC_ACOUGUE", name: "Açougue e Frios", minDailyCoverage: 3 },
    { id: "SEC_PADARIA", name: "Padaria e Confeitaria", minDailyCoverage: 2 },
  ];
  const workShifts = [
    {
      id: "SH_MANHA",
      name: "Manhã Comercial",
      shiftPeriod: "MANHÃ",
      entryTime: "07:00",
      effectiveExitTime: "15:20",
      breakStartTime: "11:00",
      breakEndTime: "12:00",
    },
    {
      id: "SH_TARDE",
      name: "Fechamento Loja",
      shiftPeriod: "TARDE",
      entryTime: "13:40",
      effectiveExitTime: "22:00",
      breakStartTime: "17:00",
      breakEndTime: "18:00",
    },
  ];
  const scheduleRules = [
    { id: "RL_6X1_FLEX", code: "6X1_FLEX", name: "Escala 6x1 Flexível" },
    { id: "RL_5X2", code: "5X2", name: "Escala 5x2" },
  ];

  const workPositions = [];
  const employees = [];
  const allocations = [];
  const unavailabilityEvents = [];
  const dailyEntries = [];

  const [y, m] = yearMonth.split("-").map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();

  let globalEmpCounter = 1;

  sectors.forEach((sec, sIdx) => {
    const filledCount = employeesPerSector[sIdx] ?? 0;

    for (let i = 1; i <= filledCount; i++) {
      const empId = `EMP_${unitId}_${sIdx + 1}_${i}`;
      const posId = `POS_${unitId}_${sIdx + 1}_${i}`;
      const isLongName = i === 1 || i === 7;
      const isOnVacation = i === 2;
      const isOnInss = i === 3;
      const isOnMaternity = i === 4 && sIdx === 0;

      const fullName = isLongName
        ? `FRANCISCO WELLINGTON NASCIMENTO DE ALBUQUERQUE E OLIVEIRA FILHO ${globalEmpCounter}`
        : `COLABORADOR FICTÍCIO OPERACIONAL ${String(globalEmpCounter).padStart(2, "0")} SILVA`;

      globalEmpCounter += 1;

      workPositions.push({
        id: posId,
        unitId,
        sectorId: sec.id,
        code: `P${String(sIdx + 1)}${String(i).padStart(2, "0")}`,
        title: sIdx === 0 ? "Operador(a) de Caixa" : sIdx === 1 ? "Repositor(a)" : "Atendente",
        status: "FILLED",
        defaultShiftId: i % 2 === 0 ? "SH_TARDE" : "SH_MANHA",
        defaultRuleId: i % 5 === 0 ? "RL_5X2" : "RL_6X1_FLEX",
      });

      employees.push({
        id: empId,
        fullName,
        homeUnitId: unitId,
        hireDate: "2024-01-10",
      });

      allocations.push({
        id: `ALLOC_${posId}`,
        employeeId: empId,
        workPositionId: posId,
        unitId,
        sectorId: sec.id,
        workShiftId: i % 2 === 0 ? "SH_TARDE" : "SH_MANHA",
        scheduleRuleId: i % 5 === 0 ? "RL_5X2" : "RL_6X1_FLEX",
        startDate: "2024-01-10",
        endDate: null,
      });

      for (let d = 1; d <= daysInMonth; d++) {
        const isoDate = `${yearMonth}-${String(d).padStart(2, "0")}`;
        const dow = new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).getUTCDay();
        let status = "T";
        let lunchSlot = null;

        if (isOnInss) {
          status = "INSS";
        } else if (isOnMaternity) {
          status = "LM";
        } else if (isOnVacation && d >= 5 && d <= 24) {
          status = "V";
        } else if ((d + i) % 7 === 0) {
          status = i % 3 === 0 ? "A" : "F";
        } else if (dow === 0 || d === 2 || d === 15) {
          status = "T";
          lunchSlot = String(((i - 1) % 4) + 1);
        }

        dailyEntries.push({
          id: `EN_${empId}_${isoDate}`,
          employeeId: empId,
          unitId,
          workDate: isoDate,
          status,
          lunchSlot,
          origin: "AUTO_GENERATED",
        });
      }
    }

    const vacantStatuses = ["OPEN_AUTHORIZED", "OPEN_UNPLANNED", "FROZEN", "DEACTIVATED"];
    for (let v = 1; v <= vacantPerSector; v++) {
      const st = vacantStatuses[(v - 1) % vacantStatuses.length];
      workPositions.push({
        id: `POS_VAC_${unitId}_${sIdx + 1}_${v}`,
        unitId,
        sectorId: sec.id,
        code: `V${sIdx + 1}${v}`,
        title: `VAGA ${st} SETOR ${sIdx + 1}`,
        status: st,
        defaultShiftId: "SH_MANHA",
        defaultRuleId: "RL_6X1_FLEX",
      });
    }
  });

  return {
    companies,
    units,
    sectors,
    workShifts,
    scheduleRules,
    workPositions,
    employees,
    allocations,
    unavailabilityEvents,
    marketCalendarDays: [
      {
        id: `CAL_${unitId}_02`,
        unitId,
        calendarDate: `${yearMonth}-02`,
        dayType: "HOLIDAY",
        description: "Finados",
        openingMode: "FULL_DAY",
      },
      {
        id: `CAL_${unitId}_07`,
        unitId,
        calendarDate: `${yearMonth}-07`,
        dayType: "PAYDAY",
        description: "Dia de Pagamento Salarial / Maior Movimento",
        openingMode: "FULL_DAY",
      },
      {
        id: `CAL_${unitId}_15`,
        unitId,
        calendarDate: `${yearMonth}-15`,
        dayType: "HOLIDAY",
        description: "Proclamação da República",
        openingMode: "HALF_DAY",
      },
    ],
    monthlySchedules: [
      {
        id: `MS_${unitId}_${yearMonth}`,
        unitId,
        yearMonth,
        status: scheduleStatus,
        versionNumber,
        versionHistory: [],
      },
    ],
    dailyEntriesByMonth: {
      [yearMonth]: dailyEntries,
    },
  };
}

test("PRT-01: Meses com 28, 29, 30 e 31 dias cabem 100% em 281mm horizontais com largura uniforme de dias", () => {
  const testMonths = [
    { ym: "2026-02", expectedDays: 28 },
    { ym: "2028-02", expectedDays: 29 },
    { ym: "2026-11", expectedDays: 30 },
    { ym: "2026-12", expectedDays: 31 },
  ];

  for (const { ym, expectedDays } of testMonths) {
    for (const includeJourneyDetails of [false, true]) {
      const db = createFictitiousScheduleTestDb({
        unitId: "LOJA_02",
        yearMonth: ym,
        employeesPerSector: [3, 2, 0, 0],
      });
      const doc = buildSchedulePrintDocument({
        db,
        unitId: "LOJA_02",
        yearMonth: ym,
        includeJourneyDetails,
      });

      assert.equal(doc.days.length, expectedDays);
      const totalCalculatedWidth =
        doc.geometry.collabColWidthMm +
        doc.geometry.journeyColWidthMm +
        doc.days.length * doc.geometry.dayColWidthMm;

      assert.ok(
        Math.abs(totalCalculatedWidth - PRINT_GEOMETRY_MM.usableWidthMm) < 0.05
      );
      assert.ok(doc.geometry.dayColWidthMm >= 6.4);
    }
  }
});

test("PRT-02: Nova representação visual das células (Trabalho branco sem T, Folga 100% preta sem F/A, Domingo/Feriado apenas número 1..4 sem I-, Férias/Afastamentos agrupados em faixa horizontal e zero postos vagos)", () => {
  const db = createFictitiousScheduleTestDb({
    unitId: "LOJA_02",
    yearMonth: "2026-11",
    employeesPerSector: [5, 4, 0, 0],
    vacantPerSector: 4,
  });

  const doc = buildSchedulePrintDocument({
    db,
    unitId: "LOJA_02",
    yearMonth: "2026-11",
  });

  assert.equal(doc.totalEmployees, 9);
  const allRows = doc.pages.flatMap((p) => p.blocks.flatMap((b) => b.rows));

  let checkedNormalWorkWhite = false;
  let checkedRestBlack = false;
  let checkedSimpleIntervalNumber = false;
  let checkedVacationSpan = false;
  let checkedInssSpan = false;

  for (const row of allRows) {
    assert.equal(row.fullName.includes("VAGA"), false);

    for (const cell of row.cells) {
      // Nenhuma célula jamais exibe prefixo "I-" ou letras "T" / "F" / "A"
      assert.equal(cell.displayText.startsWith("I-"), false, "Proibido prefixo I- nos intervalos");
      assert.notEqual(cell.displayText, "T", "Dia de trabalho nunca exibe letra T");
      assert.notEqual(cell.displayText, "F", "Dia de folga nunca exibe letra F");
      assert.notEqual(cell.displayText, "A", "Folga adicional nunca exibe letra A");

      if (cell.status === "T" && !cell.lunchSlot) {
        assert.equal(cell.bgHex, "#FFFFFF");
        assert.equal(cell.displayText, "");
        checkedNormalWorkWhite = true;
      }
      if (cell.status === "F" || cell.status === "A") {
        assert.equal(cell.isBlackRest, true);
        assert.equal(cell.bgHex, "#000000", "Folga é representada por célula 100% preta");
        assert.equal(cell.displayText, "");
        checkedRestBlack = true;
      }
      if (cell.status === "T" && cell.lunchSlot) {
        assert.equal(cell.bgHex, "#FFFFFF", "Domingo/feriado trabalhado mantém célula branca");
        assert.match(cell.displayText, /^[1-4]$/, "Exibe somente o número simples do intervalo (1 a 4)");
        checkedSimpleIntervalNumber = true;
      }
    }

    for (const seg of row.cellSpans) {
      if (seg.isSpan && seg.status === "V") {
        assert.equal(seg.spanLength, 20);
        assert.equal(seg.displayText, "FÉRIAS — 05/11 A 24/11");
        checkedVacationSpan = true;
      }
      if (seg.isSpan && seg.status === "INSS") {
        assert.equal(seg.spanLength, 30);
        assert.equal(seg.displayText, "AFASTAMENTO INSS — 01/11 A 30/11");
        checkedInssSpan = true;
      }
    }
  }

  assert.equal(checkedNormalWorkWhite, true);
  assert.equal(checkedRestBlack, true);
  assert.equal(checkedSimpleIntervalNumber, true);
  assert.equal(checkedVacationSpan, true);
  assert.equal(checkedInssSpan, true);

  // Classificação das datas concentrada nos cabeçalhos (Seção 1.3)
  const day01Sun = doc.days.find((d) => d.dayNumber === "01");
  const day02Hol = doc.days.find((d) => d.dayNumber === "02");
  const day03Wk = doc.days.find((d) => d.dayNumber === "03");
  const day07Peak = doc.days.find((d) => d.dayNumber === "07");
  const day15Half = doc.days.find((d) => d.dayNumber === "15");

  assert.equal(day01Sun.headerTone, "sunday");
  assert.equal(day02Hol.headerTone, "holiday");
  assert.equal(day03Wk.headerTone, "normal");
  assert.equal(day07Peak.headerTone, "special_peak");
  assert.equal(day15Half.headerTone, "holiday");
  assert.equal(day15Half.headerSubTag, "1/2");
});

test("PRT-03: Paginação vertical com 54 colaboradores distribui em múltiplas páginas, repete cabeçalhos, marca '(continuação)' e nunca divide linhas ou deixa setor órfão", () => {
  const db = createFictitiousScheduleTestDb({
    unitId: "LOJA_02",
    yearMonth: "2026-11",
    employeesPerSector: [14, 22, 10, 8],
  });

  const doc = buildSchedulePrintDocument({
    db,
    unitId: "LOJA_02",
    yearMonth: "2026-11",
  });

  assert.equal(doc.totalEmployees, 54);
  assert.ok(doc.totalPages >= 3);
  assert.equal(
    doc.pages.reduce((acc, p) => acc + p.pageEmployeeCount, 0),
    54
  );

  let foundContinuationBlock = false;
  doc.pages.forEach((page, idx) => {
    assert.equal(page.pageNumber, idx + 1);
    assert.ok(page.usedHeightMm <= PRINT_GEOMETRY_MM.bodyMaxHeightMm + 0.01);
    for (const block of page.blocks) {
      assert.ok(block.rows.length >= 1);
      if (block.isContinuation) {
        foundContinuationBlock = true;
        assert.ok(block.displayTitle.includes("(continuação)"));
      }
    }
  });
  assert.equal(foundContinuationBlock, true);
});

test("PRT-04: Nomes extensos quebram em múltiplas linhas sem truncamento e opções de setores específicos / unidades / rascunho funcionam", () => {
  const longName =
    "FRANCISCO WELLINGTON NASCIMENTO DE ALBUQUERQUE E OLIVEIRA FILHO";
  const wrapped = wrapTextLines(longName, 30, 4);
  assert.ok(wrapped.length >= 2);
  assert.equal(wrapped.join(" "), longName);

  const db = createFictitiousScheduleTestDb({
    unitId: "LOJA_01",
    yearMonth: "2026-10",
    scheduleStatus: "DRAFT",
    versionNumber: 1,
    employeesPerSector: [4, 5, 3, 2],
  });

  const unitSectors = listPrintableUnitSectors({ db, unitId: "LOJA_01", yearMonth: "2026-10" });
  assert.equal(unitSectors.length, 4);

  const partialDoc = buildSchedulePrintDocument({
    db,
    unitId: "LOJA_01",
    yearMonth: "2026-10",
    sectorScope: "SELECTED",
    selectedSectorIds: ["SEC_CAIXA", "SEC_ACOUGUE"],
    includeJourneyDetails: true,
  });

  assert.equal(partialDoc.totalSectors, 2);
  assert.equal(partialDoc.totalEmployees, 7);
  assert.equal(partialDoc.fileName, "Escala_Mensal_Loja_01_2026-10_Setores_Selecionados.pdf");

  const stdName = buildSchedulePdfFilename({
    unit: { name: "LOJA 02 - ALDEOTA" },
    unitId: "LOJA_02",
    yearMonth: "2026-11",
    sectorScope: "ALL",
  });
  assert.equal(stdName, "Escala_Mensal_Loja_02_2026-11.pdf");
});

test("PRT-05: Exportador PDF gera documento PDF-1.4 A4 Paisagem válido com células pretas de folga, faixas de férias e sem prefixos I-", () => {
  const db = createFictitiousScheduleTestDb({
    unitId: "LOJA_02",
    yearMonth: "2026-11",
    employeesPerSector: [14, 18, 12, 10],
  });

  const doc = buildSchedulePrintDocument({
    db,
    unitId: "LOJA_02",
    yearMonth: "2026-11",
  });

  const pdfBytes = generateSchedulePdfBytes(doc);
  assert.ok(pdfBytes instanceof Uint8Array);
  assert.ok(pdfBytes.byteLength > 15000);

  const pdfLatin1 = Buffer.from(pdfBytes).toString("latin1");
  assert.ok(pdfLatin1.startsWith("%PDF-1.4\n"));
  assert.ok(pdfLatin1.trimEnd().endsWith("%%EOF"));
  assert.ok(pdfLatin1.includes("/MediaBox [0 0 841.89 595.276]"));
  assert.ok(pdfLatin1.includes(`/Count ${doc.totalPages}`));
  assert.ok(pdfLatin1.includes("0.000 0.000 0.000 rg"), "PDF desenha retângulos pretos sólidos nas folgas");
  assert.ok(pdfLatin1.includes("05/11 A 24/11"), "PDF renderiza faixa horizontal agrupada de férias");
  assert.equal(pdfLatin1.includes("(I-1)"), false, "PDF não utiliza prefixos I-1..I-4");
  assert.ok(pdfLatin1.includes("(COLABORADOR)"), "PDF usa cabeçalho privativo COLABORADOR");
  assert.equal(pdfLatin1.includes("COLABORADOR / FUN"), false, "PDF não exibe FUNÇÃO no cabeçalho");
  assert.equal(pdfLatin1.includes("Operador(a) de Caixa"), false, "PDF não exibe cargo abaixo do nome");
  assert.equal(pdfLatin1.includes("Repositor(a)"), false, "PDF não exibe função abaixo do nome");
  assert.equal(pdfLatin1.includes("P101 "), false, "PDF não exibe código do posto abaixo do nome");
});

test("SDB-01: Existe EXCLUSIVAMENTE UM controle de alternância da barra lateral (#erp-sidebar-toggle-btn) no layout global", async () => {
  const vite = await createServer({
    cacheDir: path.join(os.tmpdir(), "uniao-erp-vite-print-sidebar-test"),
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: "custom",
    logLevel: "silent",
  });

  try {
    const { default: AppShell } = await vite.ssrLoadModule("/src/layout/AppShell.jsx");
    const { SchedulePrintSheet } = await vite.ssrLoadModule(
      "/src/modules/schedule/SchedulePrintPreviewModal.jsx"
    );

    const navGroups = filterNavGroupsByPermissions(NAV_GROUPS, "MANAGER");

    const html = renderToStaticMarkup(
      createElement(
        AppShell,
        {
          navGroups,
          activeItemId: "schedules",
          onNavigate: () => {},
          units: [{ id: "LOJA_03", code: "LJ03", name: "LOJA 03", city: "Fortaleza" }],
          selectedUnitId: "LOJA_03",
          onSelectUnit: () => {},
          selectedYearMonth: "2026-11",
          user: { fullName: "Gestor Fictício", email: "gestor@exemplo.invalid", role: "MANAGER" },
          themeId: "uniao_institucional",
          onSignOut: () => {},
        },
        createElement("div", null, "Grade de Escalas")
      )
    );

    // Conta todos os botões que controlam aria-controls="erp-primary-sidebar"
    const toggleMatches = html.match(/aria-controls="erp-primary-sidebar"/g) || [];
    assert.equal(
      toggleMatches.length,
      1,
      "Deve existir EXCLUSIVAMENTE UM controle funcional para expandir/recolher a barra lateral em todo o layout"
    );
    assert.ok(html.includes('id="erp-sidebar-toggle-btn"'));
    assert.equal(html.includes("erp-sidebar-collapse-inline-btn"), false);
    assert.equal(html.includes("erp-sidebar-toggle-mobile"), false);

    // Verifica que a folha documental HTML usa células pretas de folga, faixas colSpan de férias e legenda gráfica
    const db = createFictitiousScheduleTestDb({
      unitId: "LOJA_02",
      yearMonth: "2026-11",
      employeesPerSector: [4, 0, 0, 0],
    });
    const doc = buildSchedulePrintDocument({ db, unitId: "LOJA_02", yearMonth: "2026-11" });
    const sheetHtml = renderToStaticMarkup(
      createElement(SchedulePrintSheet, { doc, page: doc.pages[0] })
    );

    assert.ok(sheetHtml.includes("erp-print-day-cell--rest-black"), "Células de folga usam classe preta sólida");
    assert.ok(/colspan="20"/i.test(sheetHtml), "Período de férias consecutivo usa colSpan horizontal");
    assert.ok(sheetHtml.includes("FÉRIAS — 05/11 A 24/11"));
    assert.ok(sheetHtml.includes("AFASTAMENTO INSS — 01/11 A 30/11"));
    assert.equal(sheetHtml.includes("I-1"), false);
    assert.ok(sheetHtml.includes(">COLABORADOR<"), "Impressão HTML usa cabeçalho COLABORADOR");
    assert.equal(sheetHtml.includes("COLABORADOR / FUNÇÃO"), false);
    assert.equal(sheetHtml.includes("erp-print-collab-role"), false);
    assert.equal(sheetHtml.includes("Operador(a) de Caixa"), false);
  } finally {
    await vite.close();
  }
});

test("PRT-06: Coluna Jornada · Regra exibe regra em azul, entrada-saída padrão e saída c/ H.E. entre parênteses em âmbar escuro na visualização, impressão e PDF (omitindo parênteses sem H.E.)", async () => {
  const db = createFictitiousScheduleTestDb({
    unitId: "LOJA_02",
    yearMonth: "2026-11",
    employeesPerSector: [2, 0, 0, 0],
    vacantPerSector: 0,
  });

  db.workShifts = [
    {
      id: "SH_LIDER",
      name: "Líder c/ H.E.",
      shiftPeriod: "MANHÃ",
      entryTime: "08:00",
      exitBaseTime: "20:00",
      extensionWorkload: "00:04",
      effectiveExitTime: "20:04",
    },
    {
      id: "SH_SEM_HE",
      name: "Normal sem H.E.",
      shiftPeriod: "MANHÃ",
      entryTime: "07:00",
      exitBaseTime: "16:20",
      extensionWorkload: "00:00",
      effectiveExitTime: "16:20",
    },
  ];
  db.scheduleRules = [
    { id: "RL_LIDER", code: "LÍDER", name: "Escala Líder" },
    { id: "RL_PADRAO", code: "6X1_DOM", name: "Escala 6x1 Domingo" },
  ];

  // Emp 1 -> SH_LIDER + RL_LIDER (com H.E. 20:04)
  // Emp 2 -> SH_SEM_HE + RL_PADRAO (sem H.E.)
  db.allocations[0].workShiftId = "SH_LIDER";
  db.allocations[0].scheduleRuleId = "RL_LIDER";
  db.allocations[1].workShiftId = "SH_SEM_HE";
  db.allocations[1].scheduleRuleId = "RL_PADRAO";

  const doc = buildSchedulePrintDocument({
    db,
    unitId: "LOJA_02",
    yearMonth: "2026-11",
    includeJourneyDetails: true,
  });

  const rows = doc.pages[0].blocks[0].rows;
  assert.equal(rows[0].ruleLabel, "LÍDER");
  assert.equal(rows[0].shiftBaseRange, "08:00 – 20:00");
  assert.equal(rows[0].shiftOvertimeText, "(20:04)");
  assert.equal(rows[0].shiftHasOvertime, true);

  assert.equal(rows[1].ruleLabel, "6X1_DOM");
  assert.equal(rows[1].shiftBaseRange, "07:00 – 16:20");
  assert.equal(rows[1].shiftOvertimeText, "");
  assert.equal(rows[1].shiftHasOvertime, false);

  const vite = await createServer({
    cacheDir: path.join(os.tmpdir(), "uniao-erp-vite-print-journey-test"),
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: "custom",
    logLevel: "silent",
  });
  try {
    const { SchedulePrintSheet } = await vite.ssrLoadModule(
      "/src/modules/schedule/SchedulePrintPreviewModal.jsx"
    );
    const sheetHtml = renderToStaticMarkup(
      createElement(SchedulePrintSheet, { doc, page: doc.pages[0] })
    );
    assert.ok(sheetHtml.includes("LÍDER"));
    assert.ok(sheetHtml.includes("08:00 – 20:00"));
    assert.ok(sheetHtml.includes("(20:04)"));
    assert.ok(sheetHtml.includes("color:#92400E") || sheetHtml.includes("color:#92400e"));
    assert.ok(sheetHtml.includes("color:#1E3A8A") || sheetHtml.includes("color:#1e3a8a"));
    assert.ok(sheetHtml.includes("07:00 – 16:20"));
    assert.equal(sheetHtml.includes("(16:20)"), false, "Sem H.E. não deve exibir parênteses");
    assert.ok(sheetHtml.includes("(Saída c/ H.E.)"), "Legenda discreta de jornada deve aparecer");
  } finally {
    await vite.close();
  }

  const pdfBytes = generateSchedulePdfBytes(doc);
  const pdfLatin1 = Buffer.from(pdfBytes).toString("latin1");
  assert.ok(pdfLatin1.startsWith("%PDF-1.4\n"));
  assert.ok(pdfLatin1.includes("0.573 0.251 0.055 rg"), "PDF usa âmbar escuro #92400E para H.E.");
  assert.ok(pdfLatin1.includes("(\\(20:04\\)) Tj"), "PDF renderiza saída c/ H.E. entre parênteses");
  assert.ok(pdfLatin1.includes("(07:00 \\226 16:20) Tj"), "PDF renderiza faixa normal quando não há H.E.");
  assert.equal(pdfLatin1.includes("(\\(16:20\\))"), false, "PDF omite parênteses quando não há H.E.");
});

test("PRT-07: Férias atravessando competências (05/01/2027 a 04/02/2027), virada de ano, fracionadas adjacentes, fallback eventType e fidelidade de versão publicada", async () => {
  const buildCrossMonthDb = (yearMonth, { scheduleStatus = "DRAFT", extraEvents = [] } = {}) => {
    const db = createFictitiousScheduleTestDb({
      unitId: "LOJA_02",
      yearMonth,
      scheduleStatus,
      employeesPerSector: [3, 0, 0, 0],
      vacantPerSector: 0,
    });
    const empVac = db.employees[0];
    const empFrac = db.employees[1];
    const empYearTurn = db.employees[2];

    db.unavailabilityEvents = [
      {
        id: "UNAV_VAC_JAN_FEV",
        employeeId: empVac.id,
        eventType: "VACATION",
        startDate: "2027-01-05",
        endDate: "2027-02-04",
      },
      {
        id: "UNAV_FRAC_1",
        employeeId: empFrac.id,
        eventType: "VACATION",
        startDate: "2027-01-05",
        endDate: "2027-01-14",
      },
      {
        id: "UNAV_FRAC_2",
        employeeId: empFrac.id,
        eventType: "VACATION",
        startDate: "2027-01-15",
        endDate: "2027-01-24",
      },
      {
        id: "UNAV_YEAR_TURN",
        employeeId: empYearTurn.id,
        eventType: "VACATION",
        startDate: "2026-12-20",
        endDate: "2027-01-18",
      },
      ...extraEvents,
    ];

    // Ajusta entradas do mês conforme os eventos reais
    db.dailyEntriesByMonth[yearMonth] = db.dailyEntriesByMonth[yearMonth].map((en) => {
      const ev = db.unavailabilityEvents.find(
        (u) =>
          u.employeeId === en.employeeId &&
          u.scheduleSyncStatus !== "PENDING_SCHEDULE_REVISION" &&
          u.startDate <= en.workDate &&
          u.endDate >= en.workDate
      );
      if (ev && ev.eventType === "VACATION") {
        return { ...en, status: "V", lunchSlot: null };
      }
      return { ...en, status: en.status === "V" || en.status === "INSS" ? "T" : en.status };
    });

    return { db, empVac, empFrac, empYearTurn };
  };

  // 1) Janeiro/2027: faixa gráfica limitada a 05/01..31/01 (27 dias), texto exibe período integral 05/01/2027 A 04/02/2027
  const jan = buildCrossMonthDb("2027-01");
  const janDoc = buildSchedulePrintDocument({ db: jan.db, unitId: "LOJA_02", yearMonth: "2027-01" });
  const janRows = janDoc.pages.flatMap((p) => p.blocks.flatMap((b) => b.rows));

  const janVacRow = janRows.find((r) => r.employeeId === jan.empVac.id);
  const janVacSpan = janVacRow.cellSpans.find((s) => s.status === "V");
  assert.equal(janVacSpan.spanLength, 27, "Faixa gráfica de janeiro deve permanecer limitada aos 27 dias visíveis");
  assert.equal(janVacSpan.startIsoDate, "2027-01-05");
  assert.equal(janVacSpan.endIsoDate, "2027-01-31");
  assert.equal(janVacSpan.realStartIso, "2027-01-05");
  assert.equal(janVacSpan.realEndIso, "2027-02-04");
  assert.equal(janVacSpan.displayText, "FÉRIAS — 05/01/2027 A 04/02/2027");

  // Virada de ano (20/12/2026 a 18/01/2027) em janeiro/2027 (18 dias visíveis)
  const janTurnRow = janRows.find((r) => r.employeeId === jan.empYearTurn.id);
  const janTurnSpan = janTurnRow.cellSpans.find((s) => s.status === "V");
  assert.equal(janTurnSpan.spanLength, 18);
  assert.equal(janTurnSpan.displayText, "FÉRIAS — 20/12/2026 A 18/01/2027");

  // Férias fracionadas adjacentes (05..14 e 15..24) NÃO podem ser fundidas em um único span
  const janFracRow = janRows.find((r) => r.employeeId === jan.empFrac.id);
  const janFracSpans = janFracRow.cellSpans.filter((s) => s.status === "V");
  assert.equal(janFracSpans.length, 2, "Duas frações adjacentes com IDs distintos não podem ser mescladas");
  assert.equal(janFracSpans[0].displayText, "FÉRIAS — 05/01 A 14/01");
  assert.equal(janFracSpans[1].displayText, "FÉRIAS — 15/01 A 24/01");

  const janPdf = Buffer.from(generateSchedulePdfBytes(janDoc)).toString("latin1");
  assert.ok(janPdf.includes("05/01/2027 A 04/02/2027"), "PDF de janeiro exibe período integral cadastrado");
  assert.ok(janPdf.includes("20/12/2026 A 18/01/2027"), "PDF de janeiro exibe virada de ano");

  // 2) Fevereiro/2027: faixa gráfica limitada a 01/02..04/02 (4 dias) + rótulo compacto sem overflow + nota impressa visível com 05/01/2027 a 04/02/2027
  const feb = buildCrossMonthDb("2027-02");
  const febDoc = buildSchedulePrintDocument({ db: feb.db, unitId: "LOJA_02", yearMonth: "2027-02" });
  const febRows = febDoc.pages.flatMap((p) => p.blocks.flatMap((b) => b.rows));
  const febVacRow = febRows.find((r) => r.employeeId === feb.empVac.id);
  const febVacSpan = febVacRow.cellSpans.find((s) => s.status === "V");
  assert.equal(febVacSpan.spanLength, 4, "Faixa gráfica de fevereiro limitada aos 4 dias visíveis");
  assert.equal(febVacSpan.realStartIso, "2027-01-05");
  assert.equal(febVacSpan.realEndIso, "2027-02-04");
  assert.equal(febVacSpan.fullRangeLabel, "05/01/2027 a 04/02/2027");
  assert.equal(febVacSpan.needsFootnote, true);
  assert.ok(febVacSpan.displayText.includes("05/01") && febVacSpan.displayText.includes("04/02"));
  assert.ok(
    febDoc.pages[0].absenceNotes.some((n) => n.text.includes("05/01/2027 a 04/02/2027")),
    "Página de fevereiro traz nota visível com o período integral 05/01/2027 a 04/02/2027"
  );

  const febPdf = Buffer.from(generateSchedulePdfBytes(febDoc)).toString("latin1");
  assert.ok(febPdf.includes("05/01/2027 a 04/02/2027"), "PDF de fevereiro inclui nota impressa com período integral");

  const vite = await createServer({
    cacheDir: path.join(os.tmpdir(), "uniao-erp-vite-print-vac-test"),
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: "custom",
    logLevel: "silent",
  });
  try {
    const { SchedulePrintSheet } = await vite.ssrLoadModule(
      "/src/modules/schedule/SchedulePrintPreviewModal.jsx"
    );
    const febHtml = renderToStaticMarkup(
      createElement(SchedulePrintSheet, { doc: febDoc, page: febDoc.pages[0] })
    );
    assert.ok(febHtml.includes("erp-print-absence-notes"));
    assert.ok(febHtml.includes("05/01/2027 a 04/02/2027"));
  } finally {
    await vite.close();
  }

  // 3) Fidelidade de versão PUBLISHED: evento alterado posteriormente (divergente das células congeladas) NÃO distorce o documento publicado
  const pub = buildCrossMonthDb("2027-01", { scheduleStatus: "PUBLISHED" });
  pub.db.unavailabilityEvents[0] = {
    ...pub.db.unavailabilityEvents[0],
    startDate: "2027-01-10",
    endDate: "2027-01-20", // divergente das células congeladas 05/01..31/01
  };
  const pubDoc = buildSchedulePrintDocument({ db: pub.db, unitId: "LOJA_02", yearMonth: "2027-01" });
  const pubVacSpan = pubDoc.pages[0].blocks[0].rows
    .find((r) => r.employeeId === pub.empVac.id)
    .cellSpans.find((s) => s.status === "V");
  assert.equal(pubVacSpan.displayText, "FÉRIAS — 05/01 A 31/01", "Snapshot PUBLISHED não deve ser reconstruído com evento atual divergente");

  // 4) resolveFallbackDayStatus lê eventType corretamente (VACATION -> V, MEDICAL_CERTIFICATE -> AT, NOTICE_PERIOD -> T)
  const dummyEmp = { id: "E_FB", hireDate: "2025-01-01" };
  assert.equal(
    resolveFallbackDayStatus({
      emp: dummyEmp,
      isoDate: "2027-01-10",
      marketDay: null,
      unavailabilityEvents: [{ id: "U1", employeeId: "E_FB", eventType: "VACATION", startDate: "2027-01-05", endDate: "2027-01-15" }],
    }),
    "V"
  );
  assert.equal(
    resolveFallbackDayStatus({
      emp: dummyEmp,
      isoDate: "2027-01-10",
      marketDay: null,
      unavailabilityEvents: [{ id: "U2", employeeId: "E_FB", eventType: "MEDICAL_CERTIFICATE", startDate: "2027-01-10", endDate: "2027-01-12" }],
    }),
    "AT"
  );
  assert.equal(
    resolveFallbackDayStatus({
      emp: dummyEmp,
      isoDate: "2027-01-10",
      marketDay: null,
      unavailabilityEvents: [{ id: "U3", employeeId: "E_FB", eventType: "NOTICE_PERIOD", startDate: "2027-01-01", endDate: "2027-01-30" }],
    }),
    "T"
  );
});

test("PRT-08: Atestado médico (AT) é exibido como faixa de afastamento (nunca trabalho) na impressão, PDF e carga horária, sem expor dados sensíveis", async () => {
  const db = createFictitiousScheduleTestDb({
    unitId: "LOJA_02",
    yearMonth: "2027-01",
    employeesPerSector: [2, 0, 0, 0],
    vacantPerSector: 0,
  });
  const empAt = db.employees[0];
  db.unavailabilityEvents = [
    {
      id: "UNAV_AT_1",
      employeeId: empAt.id,
      eventType: "MEDICAL_CERTIFICATE",
      startDate: "2027-01-10",
      endDate: "2027-01-12",
      notes: "CID-CONFIDENCIAL-NAO-IMPRIMIR",
    },
  ];
  db.dailyEntriesByMonth["2027-01"] = db.dailyEntriesByMonth["2027-01"].map((en) =>
    en.employeeId === empAt.id && en.workDate >= "2027-01-10" && en.workDate <= "2027-01-12"
      ? { ...en, status: "AT", lunchSlot: null }
      : en
  );

  const empEntries = db.dailyEntriesByMonth["2027-01"].filter((e) => e.employeeId === empAt.id);
  const wl = calculateEmployeeMonthlyWorkload({
    employeeEntries: empEntries,
    allocations: db.allocations,
    shiftsById: Object.fromEntries(db.workShifts.map((s) => [s.id, s])),
  });
  assert.equal(wl.absenceOrVacationDaysCount, 3, "Os 3 dias de AT devem contar como ausência, nunca como trabalhados");

  const doc = buildSchedulePrintDocument({ db, unitId: "LOJA_02", yearMonth: "2027-01" });
  const row = doc.pages[0].blocks[0].rows.find((r) => r.employeeId === empAt.id);
  const atSpan = row.cellSpans.find((s) => s.status === "AT");
  assert.ok(atSpan, "Faixa de AT deve existir na impressão");
  assert.equal(atSpan.variant, "SPECIAL_ABSENCE");
  assert.equal(atSpan.isGroupableAbsence, true);
  assert.equal(atSpan.spanLength, 3);
  assert.equal(atSpan.displayText.includes("CID-CONFIDENCIAL"), false);

  const pdfText = Buffer.from(generateSchedulePdfBytes(doc)).toString("latin1");
  assert.ok(pdfText.includes("Atestado \\(AT\\)"), "Legenda do PDF inclui Atestado (AT)");
  assert.equal(pdfText.includes("CID-CONFIDENCIAL"), false, "PDF nunca expõe notas médicas sensíveis");
});

test("PRT-09: Ordenação alfabética pt-BR dos setores é estritamente visual e preserva db.sectors e ranks de rotação", () => {
  const db = createFictitiousScheduleTestDb({
    unitId: "LOJA_02",
    yearMonth: "2026-11",
    employeesPerSector: [2, 2, 2, 2],
    vacantPerSector: 0,
  });
  const originalOrder = db.sectors.map((s) => s.id);
  // Adiciona setor com acento para validar collation pt-BR ("Açougue" < "Água" < "Frente" < "Mercearia" < "Padaria")
  const ranksBefore = computeEmployeeRotationRanks({
    employees: db.employees,
    allocations: db.allocations,
    workPositions: db.workPositions,
    rulesById: Object.fromEntries(db.scheduleRules.map((r) => [r.id, r])),
    unitId: "LOJA_02",
    yearMonth: "2026-11",
  });

  const sortedHelper = sortSectorsPtBr([
    { id: "S1", name: "Padaria" },
    { id: "S2", name: "Hortifrúti" },
    { id: "S3", name: "Água e Bebidas" },
    { id: "S4", name: "Açougue" },
    { id: "S5", name: "Caixa" },
  ]);
  assert.deepEqual(
    sortedHelper.map((s) => s.name),
    ["Açougue", "Água e Bebidas", "Caixa", "Hortifrúti", "Padaria"]
  );

  const printableSectors = listPrintableUnitSectors({ db, unitId: "LOJA_02", yearMonth: "2026-11" });
  assert.deepEqual(
    printableSectors.map((s) => s.id),
    ["SEC_ACOUGUE", "SEC_CAIXA", "SEC_MERCEARIA", "SEC_PADARIA"]
  );

  const doc = buildSchedulePrintDocument({ db, unitId: "LOJA_02", yearMonth: "2026-11" });
  assert.deepEqual(
    doc.pages.flatMap((p) => p.blocks.map((b) => b.sectorId)),
    ["SEC_ACOUGUE", "SEC_CAIXA", "SEC_MERCEARIA", "SEC_PADARIA"]
  );
  // Ordem original em db.sectors e ranks de rotação permanecem intactos
  assert.deepEqual(db.sectors.map((s) => s.id), originalOrder);
  const ranksAfter = computeEmployeeRotationRanks({
    employees: db.employees,
    allocations: db.allocations,
    workPositions: db.workPositions,
    rulesById: Object.fromEntries(db.scheduleRules.map((r) => [r.id, r])),
    unitId: "LOJA_02",
    yearMonth: "2026-11",
  });
  assert.deepEqual(ranksAfter, ranksBefore);
});

test("PRT-10 (P2): Classificação visual unificada do calendário, seletor de 6 cores sem impacto no motor, ofertas sem intervalo indevido e legenda dinâmica no PDF", () => {
  assert.deepEqual(
    CALENDAR_COLOR_OPTIONS.map((c) => c.key),
    ["AUTO", "BLUE", "RED", "GREEN", "YELLOW", "PURPLE"]
  );

  // Oferta crítica em dia útil sem requiresLunchScale NÃO é tratada como domingo/feriado
  const offerDay = {
    calendarDate: "2027-01-12",
    dayType: "CRITICAL_OFFER",
    openingMode: "FULL_DAY",
    description: "Quarta do Hortifrúti",
    requiresLunchScale: false,
  };
  assert.equal(isOperationalSundayOrHolidayDay({ dow: 2, marketDay: offerDay }), false);
  const offerVis = resolveCalendarDayVisual({ isoDate: "2027-01-12", dow: 2, marketDay: offerDay });
  assert.equal(offerVis.headerTone, "special_peak");
  assert.equal(offerVis.headerBgHex, "#E9403C");
  assert.equal(offerVis.gridBgHex, "#FEE2E2");
  assert.equal(offerVis.isSunOrHoliday, false);

  // Oferta com requiresLunchScale = true respeita a regra operacional
  assert.equal(
    isOperationalSundayOrHolidayDay({ dow: 2, marketDay: { ...offerDay, requiresLunchScale: true } }),
    true
  );

  // Cor personalizada (PURPLE) preserva indicadores FECH e 1/2
  const closedPurple = resolveCalendarDayVisual({
    isoDate: "2027-01-01",
    dow: 5,
    marketDay: { calendarDate: "2027-01-01", dayType: "HOLIDAY", openingMode: "CLOSED", headerColor: "PURPLE" },
  });
  assert.equal(closedPurple.headerBgHex, "#6D28D9");
  assert.equal(closedPurple.headerSubTag, "FECH");
  assert.equal(closedPurple.isClosedMarket, true);

  const halfGreen = resolveCalendarDayVisual({
    isoDate: "2027-01-20",
    dow: 3,
    marketDay: { calendarDate: "2027-01-20", dayType: "CRITICAL_OFFER", openingMode: "HALF_DAY", headerColor: "GREEN" },
  });
  assert.equal(halfGreen.headerBgHex, "#15803D");
  assert.equal(halfGreen.headerSubTag, "1/2");
  assert.equal(halfGreen.isHalfDayMarket, true);

  // Cor visual NÃO altera resultados do motor de geração
  const rulesById = {
    R6X1: { id: "R6X1", code: "6X1", workDaysInCycle: 6, restDaysInCycle: 1, maxConsecutiveWorkDays: 6 },
  };
  const emp = { id: "E_CAL", homeUnitId: "LOJA_02", hireDate: "2025-01-01" };
  const allocs = [{ id: "A1", employeeId: "E_CAL", workPositionId: "P1", unitId: "LOJA_02", sectorId: "S1", scheduleRuleId: "R6X1", startDate: "2025-01-01", endDate: null }];
  const resAuto = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2027-01",
    allocations: allocs,
    rulesById,
    marketCalendarByDate: { "2027-01-12": offerDay },
  });
  const resPurple = generateEmployeeScheduleForMonth({
    employee: emp,
    yearMonth: "2027-01",
    allocations: allocs,
    rulesById,
    marketCalendarByDate: { "2027-01-12": { ...offerDay, headerColor: "PURPLE" } },
  });
  assert.deepEqual(resPurple.entries, resAuto.entries, "Cor visual não pode alterar nenhum lançamento gerado pelo motor");

  // Documento impresso e PDF refletem cor personalizada (GREEN / PURPLE) e legenda dinâmica
  const db = createFictitiousScheduleTestDb({
    unitId: "LOJA_02",
    yearMonth: "2026-11",
    employeesPerSector: [2, 0, 0, 0],
    vacantPerSector: 0,
  });
  db.marketCalendarDays.push({
    id: "CAL_GREEN_10",
    unitId: "LOJA_02",
    calendarDate: "2026-11-10",
    dayType: "CRITICAL_OFFER",
    openingMode: "FULL_DAY",
    description: "Festival Verde",
    requiresLunchScale: false,
    headerColor: "GREEN",
  });
  const doc = buildSchedulePrintDocument({ db, unitId: "LOJA_02", yearMonth: "2026-11" });
  const day10 = doc.days.find((d) => d.isoDate === "2026-11-10");
  assert.equal(day10.headerBgHex, "#15803D");
  assert.equal(day10.isSunOrHoliday, false);
  assert.ok(doc.headerLegendItems.some((it) => it.key === "custom_GREEN"));
  const pdfText = Buffer.from(generateSchedulePdfBytes(doc)).toString("latin1");
  assert.ok(pdfText.includes("Evento \\(Verde\\)"), "Legenda dinâmica do PDF inclui cor personalizada utilizada");
});
