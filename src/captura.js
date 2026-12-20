/**
 * captura.js — regra de atualização de uma turma a partir de um payload.
 *
 * Módulo PURO (sem Chrome API): o background.js o carrega via importScripts
 * e os testes Jest via require. Fica separado do service worker exatamente
 * para que a regra mais sensível da extensão — "o que entra e o que SAI do
 * storage" — possa ser testada sem simular chrome.storage.
 *
 * Duas estratégias:
 *
 *   SNAPSHOT (substituição): GET /sections/{uuid}/userdata devolve TODOS os
 *   cards do módulo de uma vez, com a lista em `activities` na raiz. Se um
 *   card não está nesse payload, ele não existe mais na Adalove (ex.: a
 *   coordenação removeu uma ponderada). Fazer merge aqui é o bug: o card
 *   removido ficaria no storage para sempre, contando peso na média.
 *
 *   MERGE (acúmulo): qualquer outro endpoint pode trazer só um RECORTE dos
 *   cards (um card avulso, uma página). Ausência ali não prova remoção, então
 *   mantemos o comportamento antigo: itens novos entram, conhecidos são
 *   atualizados, nada sai.
 */

"use strict";

/** Extrai a chave de identidade de um item, com fallbacks. */
function chaveDoItem(item) {
  if (!item || typeof item !== "object") return null;
  return item.studentActivityUuid || item.uuid || item.id || null;
}

/** Item vale nota quando o VALOR do peso é > 0 (todo card tem a chave). */
function valeNota(item) {
  const peso = Number(item.gradeWeight ?? item.weight ?? item.peso ?? 0);
  return Number.isFinite(peso) && peso > 0;
}

/**
 * Nota lançada de um item bruto, ou null. gradeResult vem como string
 * ("9.2") e usa -1 para "sem nota" — mesma convenção de notas.js.
 */
function notaDoItem(item) {
  for (const campo of ["gradeResult", "grade", "nota", "gradeValue", "finalGrade", "score"]) {
    const valor = item[campo];
    if (valor === null || valor === undefined || valor === "") continue;
    const n = Number(valor);
    if (Number.isFinite(n)) return n < 0 ? null : n;
  }
  return null;
}

/**
 * O payload é o snapshot completo do módulo?
 *
 * Exigimos as DUAS condições (URL de userdata E lista em `activities` na
 * raiz) de propósito: se a Adalove mudar o formato e a lista passar a ser
 * achada pela varredura recursiva, preferimos cair no merge (pior caso:
 * card fantasma, como antes) do que apagar dados por engano.
 */
function ehSnapshotCompleto(url, caminho) {
  return /\/sections\/[0-9a-f-]+\/userdata(?:[?#]|$)/i.test(String(url)) &&
    caminho === "payload.activities";
}

/**
 * Aplica as atividades de um payload às atividades já guardadas da turma.
 *
 * @param {Object<string, object>} anteriores mapa uuid → item bruto atual.
 * @param {object[]} atividades itens extraídos do payload.
 * @param {{ snapshot: boolean }} opcoes snapshot=true substitui o conjunto.
 * @returns {{
 *   atividades: Object<string, object>,  // novo mapa (não muta `anteriores`)
 *   descartados: number,                 // itens sem chave de identidade
 *   mudancas: {
 *     adicionadas: string[],             // uuids que não existiam
 *     removidas: object[],               // itens brutos que sumiram (só snapshot)
 *     notasLancadas: { uuid, anterior, atual }[], // nota apareceu ou mudou
 *   }
 * }}
 */
function aplicarAtividades(anteriores, atividades, { snapshot }) {
  const antes = anteriores || {};
  // Snapshot parte do zero; merge parte de uma CÓPIA (função pura).
  const resultado = snapshot ? {} : { ...antes };
  const mudancas = { adicionadas: [], removidas: [], notasLancadas: [] };
  let descartados = 0;

  for (const item of atividades) {
    const chave = chaveDoItem(item);
    if (!chave) {
      descartados++;
      continue;
    }
    const velho = antes[chave];
    if (!velho) {
      mudancas.adicionadas.push(chave);
    } else if (valeNota(item)) {
      const anterior = notaDoItem(velho);
      const atual = notaDoItem(item);
      if (atual !== null && atual !== anterior) {
        mudancas.notasLancadas.push({ uuid: chave, anterior, atual });
      }
    }
    resultado[chave] = item;
  }

  // Snapshot que não rendeu NENHUM item identificável é mais provavelmente
  // payload quebrado do que módulo esvaziado: não apagamos nada.
  if (snapshot && Object.keys(resultado).length === 0) {
    return { atividades: { ...antes }, descartados, mudancas };
  }

  if (snapshot) {
    for (const [chave, item] of Object.entries(antes)) {
      if (!(chave in resultado)) mudancas.removidas.push(item);
    }
  }

  return { atividades: resultado, descartados, mudancas };
}

const API_CAPTURA = {
  chaveDoItem,
  valeNota,
  notaDoItem,
  ehSnapshotCompleto,
  aplicarAtividades,
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = API_CAPTURA;
} else {
  globalThis.AdataCaptura = API_CAPTURA;
}
