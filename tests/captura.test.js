/**
 * Testes de captura.js — regra snapshot × merge (bug das ponderadas que
 * continuavam aparecendo depois de removidas na Adalove).
 */

"use strict";

const {
  chaveDoItem,
  notaDoItem,
  ehSnapshotCompleto,
  aplicarAtividades,
  atualizarNovidades,
  chaveDaNovidade,
  removerVistas,
  extrairHistorico,
} = require("../src/captura");

const URL_USERDATA = "https://apiv2.inteli.edu.br/sections/3f2a9c10-aaaa-bbbb-cccc-1234567890ab/userdata";

// Fábrica de card fictício — só os campos que a regra usa.
const card = (uuid, extra = {}) => ({
  studentActivityUuid: uuid,
  caption: `Card ${uuid}`,
  gradeWeight: 0,
  gradeResult: "-1",
  ...extra,
});

describe("ehSnapshotCompleto", () => {
  test("userdata + activities na raiz → snapshot", () => {
    expect(ehSnapshotCompleto(URL_USERDATA, "payload.activities")).toBe(true);
    expect(ehSnapshotCompleto(`${URL_USERDATA}?x=1`, "payload.activities")).toBe(true);
  });

  test("userdata, mas lista achada em outro caminho → merge (conservador)", () => {
    expect(ehSnapshotCompleto(URL_USERDATA, "payload.data.foo")).toBe(false);
    expect(ehSnapshotCompleto(URL_USERDATA, "(raiz)")).toBe(false);
  });

  test("outros endpoints → merge", () => {
    expect(ehSnapshotCompleto("https://apiv2.inteli.edu.br/sections", "payload.activities")).toBe(false);
    expect(
      ehSnapshotCompleto(`${URL_USERDATA}/extra`, "payload.activities")
    ).toBe(false);
  });
});

describe("aplicarAtividades — snapshot", () => {
  test("ponderada ausente no snapshot é REMOVIDA e reportada", () => {
    const anteriores = {
      a: card("a"),
      p1: card("p1", { gradeWeight: 2 }),
      p2: card("p2", { gradeWeight: 3 }),
    };
    const { atividades, mudancas } = aplicarAtividades(
      anteriores,
      [card("a"), card("p1", { gradeWeight: 2 })],
      { snapshot: true }
    );
    expect(Object.keys(atividades).sort()).toEqual(["a", "p1"]);
    expect(mudancas.removidas.map(chaveDoItem)).toEqual(["p2"]);
  });

  test("não muta o mapa anterior (função pura)", () => {
    const anteriores = { a: card("a"), b: card("b") };
    aplicarAtividades(anteriores, [card("a")], { snapshot: true });
    expect(Object.keys(anteriores)).toEqual(["a", "b"]);
  });

  test("snapshot sem nenhum item identificável não apaga a turma", () => {
    const anteriores = { a: card("a") };
    const { atividades, descartados, mudancas } = aplicarAtividades(
      anteriores,
      [{ caption: "sem uuid" }],
      { snapshot: true }
    );
    expect(Object.keys(atividades)).toEqual(["a"]);
    expect(descartados).toBe(1);
    expect(mudancas.removidas).toEqual([]);
  });
});

describe("aplicarAtividades — merge", () => {
  test("recorte parcial NÃO remove nada", () => {
    const anteriores = { a: card("a"), b: card("b") };
    const { atividades, mudancas } = aplicarAtividades(anteriores, [card("c")], {
      snapshot: false,
    });
    expect(Object.keys(atividades).sort()).toEqual(["a", "b", "c"]);
    expect(mudancas.adicionadas).toEqual(["c"]);
    expect(mudancas.removidas).toEqual([]);
  });

  test("captura mais recente vence", () => {
    const { atividades } = aplicarAtividades(
      { a: card("a", { caption: "velho" }) },
      [card("a", { caption: "novo" })],
      { snapshot: false }
    );
    expect(atividades.a.caption).toBe("novo");
  });
});

describe("aplicarAtividades — notas lançadas", () => {
  test("nota que sai de -1 para valor é reportada", () => {
    const { mudancas } = aplicarAtividades(
      { p: card("p", { gradeWeight: 2, gradeResult: "-1" }) },
      [card("p", { gradeWeight: 2, gradeResult: "8.5" })],
      { snapshot: true }
    );
    expect(mudancas.notasLancadas).toEqual([{ uuid: "p", anterior: null, atual: 8.5 }]);
  });

  test("nota alterada é reportada; nota igual não", () => {
    const anteriores = {
      p: card("p", { gradeWeight: 2, gradeResult: "7" }),
      q: card("q", { gradeWeight: 2, gradeResult: "9" }),
    };
    const { mudancas } = aplicarAtividades(
      anteriores,
      [
        card("p", { gradeWeight: 2, gradeResult: "7.5" }),
        card("q", { gradeWeight: 2, gradeResult: "9" }),
      ],
      { snapshot: true }
    );
    expect(mudancas.notasLancadas).toEqual([{ uuid: "p", anterior: 7, atual: 7.5 }]);
  });

  test("card novo com nota não conta como 'nota lançada' (primeira captura)", () => {
    const { mudancas } = aplicarAtividades(
      {},
      [card("p", { gradeWeight: 2, gradeResult: "8" })],
      { snapshot: true }
    );
    expect(mudancas.notasLancadas).toEqual([]);
    expect(mudancas.adicionadas).toEqual(["p"]);
  });

  test("card sem peso nunca gera aviso de nota", () => {
    const { mudancas } = aplicarAtividades(
      { a: card("a", { gradeResult: "-1" }) },
      [card("a", { gradeResult: "10" })],
      { snapshot: true }
    );
    expect(mudancas.notasLancadas).toEqual([]);
  });
});

describe("notaDoItem", () => {
  test("string numérica, -1 e ausente", () => {
    expect(notaDoItem({ gradeResult: "9.2" })).toBe(9.2);
    expect(notaDoItem({ gradeResult: "-1" })).toBeNull();
    expect(notaDoItem({})).toBeNull();
  });
});

describe("novidades — fila de notas ainda não vistas", () => {
  const aviso = (uuid, extra = {}) => ({ uuid, turmaUuid: "T1", nota: 8, quando: 1, ...extra });

  test("nota lançada entra na frente com título e valores", () => {
    const fila = atualizarNovidades([aviso("velha")], {
      turmaUuid: "T1",
      atividades: { velha: card("velha"), p: card("p") },
      notasLancadas: [{ uuid: "p", anterior: null, atual: 9 }],
      agora: 5,
    });
    expect(fila.map((n) => n.uuid)).toEqual(["p", "velha"]);
    expect(fila[0]).toMatchObject({ titulo: "Card p", nota: 9, notaAnterior: null, quando: 5 });
  });

  test("a mesma avaliação não acumula avisos", () => {
    const fila = atualizarNovidades([aviso("p")], {
      turmaUuid: "T1",
      atividades: { p: card("p") },
      notasLancadas: [{ uuid: "p", anterior: 8, atual: 9 }],
      agora: 5,
    });
    expect(fila).toHaveLength(1);
    expect(fila[0].nota).toBe(9);
  });

  test("aviso de ponderada removida sai; de outra turma fica", () => {
    const fila = atualizarNovidades([aviso("removida"), aviso("x", { turmaUuid: "T2" })], {
      turmaUuid: "T1",
      atividades: {},
      notasLancadas: [],
      agora: 5,
    });
    expect(fila.map((n) => n.uuid)).toEqual(["x"]);
  });

  test("removerVistas tira só o que foi mostrado", () => {
    const vista = aviso("a");
    const chegouDepois = aviso("a", { quando: 2 });
    expect(removerVistas([chegouDepois, vista], [chaveDaNovidade(vista)])).toEqual([chegouDepois]);
  });
});

describe("extrairHistorico — /student-record", () => {
  const modulo = (caption, startDate, grade, absence, status) => ({
    caption, startDate, status,
    regularInfo: { sectionUuid: `s-${caption}`, advisor: "Fulana", instructors: [{ name: "X" }] },
    finalInfo: { grade, absence },
  });

  test("ordena por início, converte números e não guarda dados de terceiros", () => {
    const h = extrairHistorico({
      programs: [{ cra: "8.1", modules: [
        modulo("M2", "2026-04-01T00:00:00Z", "9.0", 98, null),
        modulo("M1", "2026-02-01T00:00:00Z", "7.2", 100, "APROVADO"),
      ] }],
    });
    expect(h.cra).toBe(8.1);
    expect(h.modulos.map((m) => m.nome)).toEqual(["M1", "M2"]);
    expect(h.modulos[0]).toMatchObject({ nota: 7.2, presenca: 100, status: "APROVADO" });
    expect(JSON.stringify(h)).not.toMatch(/Fulana|instructors/);
  });

  test("outros payloads devolvem null", () => {
    expect(extrairHistorico([{ uuid: "a" }])).toBeNull();
    expect(extrairHistorico({ activities: [] })).toBeNull();
    expect(extrairHistorico(null)).toBeNull();
  });
});

describe("dados sensíveis", () => {
  const { semDadosSensiveis, limparCapturas } = require("../src/captura");
  const sensiveis = {
    absenceAllowanceReason: "x", absenceAllowanceUuid: "x", ticketNumber: "x",
    allowancePeriod1: { absenceAllowanceReason: "x" }, allowancePeriodnull: {}, absencePeriod: 1,
    activityFeedback: "x", activityFeedbackGroup: "x", studyAnswer: "x", activityNotes: "x",
    statusComments: "x", details: "x",
  };
  const uteis = {
    uuid: "a", caption: "Card", description: "d", gradeWeight: 4, gradeResult: "8",
    attendance1: 10, status: 3, date: null, studyQuestion: "q",
  };

  test("remove só os sensíveis e não altera a entrada", () => {
    const entrada = { ...uteis, ...sensiveis };
    expect(semDadosSensiveis(entrada)).toEqual(uteis);
    expect(entrada.ticketNumber).toBe("x");
    expect(semDadosSensiveis(null)).toBeNull();
  });

  test("limparCapturas limpa cards e status, e devolve null se não há nada", () => {
    const sujas = { T: { rotulo: "M", statusAluno: { active: 1, details: "x" }, atividades: { a: { ...uteis, ...sensiveis } } } };
    const limpas = limparCapturas(sujas);
    expect(limpas).toEqual({ T: { rotulo: "M", statusAluno: { active: 1 }, atividades: { a: uteis } } });
    expect(limparCapturas(limpas)).toBeNull();
    expect(limparCapturas({})).toBeNull();
  });
});
