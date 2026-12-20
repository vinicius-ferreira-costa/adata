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
