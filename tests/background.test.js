/**
 * Teste de integração do service worker: roda o background.js de verdade com
 * um chrome.* mínimo em memória. Os módulos puros já têm testes próprios; aqui
 * verificamos a LIGAÇÃO entre captura, storage, badge e mensagens do popup.
 */

"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SRC = path.join(__dirname, "..", "src");
const TURMA = "aaaaaaaabbbbccccdddd111122223333";
const URL_USERDATA = `https://apiv2.inteli.edu.br/sections/${TURMA}/userdata`;

function criarWorker(dados = {}) {
  const badge = { texto: "" };
  let aoReceber;
  const copia = (v) => JSON.parse(JSON.stringify(v));

  const chrome = {
    storage: {
      local: {
        get: async (chaves) =>
          Array.isArray(chaves)
            ? copia(Object.fromEntries(chaves.filter((k) => k in dados).map((k) => [k, dados[k]])))
            : copia({ ...chaves, ...Object.fromEntries(Object.keys(chaves).filter((k) => k in dados).map((k) => [k, dados[k]])) }),
        set: async (novo) => void Object.assign(dados, copia(novo)),
        remove: async (chaves) => chaves.forEach((k) => delete dados[k]),
      },
    },
    action: {
      setBadgeText: ({ text }) => void (badge.texto = text),
      setBadgeBackgroundColor: () => {},
    },
    runtime: {
      getManifest: () => ({ version: "teste" }),
      onMessage: { addListener: (fn) => void (aoReceber = fn) },
    },
  };

  const mudo = { log() {}, debug() {}, warn() {}, error: console.error };
  const contexto = vm.createContext({ chrome, console: mudo });
  const carregar = (nome) => vm.runInContext(fs.readFileSync(path.join(SRC, nome), "utf8"), contexto);
  contexto.importScripts = carregar;
  carregar("background.js");

  const enviar = (mensagem) => new Promise((resolve) => aoReceber(mensagem, {}, resolve));
  const capturar = (activities) =>
    enviar({ type: "ADATA_PAYLOAD", url: URL_USERDATA, payload: { activities }, origem: "ativa" });
  return { dados, badge, enviar, capturar };
}

const ponderada = (uuid, gradeResult) => ({
  studentActivityUuid: uuid,
  sectionUuid: TURMA,
  caption: `Card ${uuid}`,
  type: 11,
  gradeWeight: 2,
  gradeResult,
});

test("nota vista não volta: nem no cartão, nem no badge da próxima captura", async () => {
  const w = criarWorker();
  await w.capturar([ponderada("p", "-1")]);
  expect(w.badge.texto).toBe("");

  await w.capturar([ponderada("p", "9")]);
  expect(w.badge.texto).toBe("1");
  expect(w.dados.novidades).toHaveLength(1);

  const [n] = w.dados.novidades;
  await w.enviar({ type: "ADATA_NOVIDADES_VISTAS", chaves: [`${n.uuid}|${n.quando}`] });
  expect(w.badge.texto).toBe("");
  expect(w.dados.novidades).toEqual([]);

  await w.capturar([ponderada("p", "9")]); // recarregou a Adalove
  expect(w.badge.texto).toBe("");
  expect(w.dados.novidades).toEqual([]);
});

test("ponderada removida some do storage e leva o aviso junto", async () => {
  const w = criarWorker();
  await w.capturar([ponderada("a", "8"), ponderada("b", "-1")]);
  await w.capturar([ponderada("a", "8"), ponderada("b", "7")]);
  expect(w.badge.texto).toBe("1");

  await w.capturar([ponderada("a", "8")]);
  expect(Object.keys(w.dados.capturas[TURMA].atividades)).toEqual(["a"]);
  expect(w.badge.texto).toBe("");
});

test("dados de abono não são gravados, e os já salvos são apagados", async () => {
  const salvo = { ...ponderada("velho", "8"), ticketNumber: "SEGREDO" };
  const w = criarWorker({
    capturas: { antiga: { rotulo: "M1", statusAluno: null, atividades: { velho: salvo } } },
  });
  await w.enviar({
    type: "ADATA_PAYLOAD",
    url: URL_USERDATA,
    origem: "ativa",
    payload: {
      activities: [{ ...ponderada("p", "9"), absenceAllowanceReason: "SEGREDO", activityFeedback: "SEGREDO" }],
      studentStatus: { studentStatus: "ok", statusComments: "SEGREDO" },
    },
  });

  expect(JSON.stringify(w.dados)).not.toContain("SEGREDO");
  expect(w.dados.capturas.antiga.atividades.velho.gradeResult).toBe("8");
  expect(w.dados.capturas[TURMA].atividades.p.gradeResult).toBe("9");
  expect(w.dados.capturas[TURMA].statusAluno).toEqual({ studentStatus: "ok" });
});
