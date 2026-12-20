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

/**
 * Campos que a Adalove manda e a extensão não usa, mas que falam demais do
 * aluno: motivo e protocolo de abono (podem revelar dado de saúde), feedback
 * dos professores, respostas e anotações. Nunca chegam ao storage.
 */
const CAMPOS_SENSIVEIS =
  /^(absenceAllowance|allowancePeriod|absencePeriod|ticketNumber|activityFeedback|activityPositivePoints|activityNegativePoints|activityRating|activityNotes|activityTags|studyAnswer|statusComments|details$)/;

/** Cópia do objeto sem os campos sensíveis (o próprio objeto, se não houver). */
function semDadosSensiveis(objeto) {
  if (!objeto || typeof objeto !== "object") return objeto;
  const campos = Object.entries(objeto);
  const permitidos = campos.filter(([campo]) => !CAMPOS_SENSIVEIS.test(campo));
  return permitidos.length === campos.length ? objeto : Object.fromEntries(permitidos);
}

/**
 * Limpa capturas gravadas por versões que guardavam o card inteiro.
 *
 * @returns {object|null} capturas limpas, ou null se não havia o que limpar.
 */
function limparCapturas(capturas) {
  let mudou = false;
  const limpar = (objeto) => {
    const limpo = semDadosSensiveis(objeto);
    if (limpo !== objeto) mudou = true;
    return limpo;
  };
  const limpas = Object.fromEntries(
    Object.entries(capturas || {}).map(([uuid, turma]) => [
      uuid,
      {
        ...turma,
        statusAluno: limpar(turma.statusAluno),
        atividades: Object.fromEntries(
          Object.entries(turma.atividades || {}).map(([chave, item]) => [chave, limpar(item)])
        ),
      },
    ])
  );
  return mudou ? limpas : null;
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
    resultado[chave] = semDadosSensiveis(item);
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

/** Máximo de notas novas guardadas à espera de o aluno abrir o popup. */
const MAX_NOVIDADES = 30;

/**
 * Atualiza a fila de "notas novas" ainda NÃO vistas depois de uma captura.
 *
 *   - nota lançada entra na frente; se a mesma avaliação já estava na fila,
 *     o aviso antigo é substituído (um aviso por avaliação);
 *   - aviso de card que não existe mais na turma sai: avisar a nota de uma
 *     ponderada removida seria outro tipo de card fantasma.
 *
 * @param {object[]} fila avisos pendentes no storage.
 * @param {object} captura
 * @param {string} captura.turmaUuid
 * @param {Object<string, object>} captura.atividades mapa já atualizado.
 * @param {{uuid, anterior, atual}[]} captura.notasLancadas
 * @param {number} captura.agora timestamp (injetado para testar sem relógio).
 * @returns {object[]} nova fila, mais recentes primeiro.
 */
function atualizarNovidades(fila, { turmaUuid, atividades, notasLancadas, agora }) {
  const novas = notasLancadas.map(({ uuid, anterior, atual }) => ({
    uuid,
    titulo: String(atividades[uuid].caption || atividades[uuid].title || "").trim(),
    nota: atual,
    notaAnterior: anterior,
    turmaUuid,
    quando: agora,
  }));
  const substituidas = new Set(novas.map((n) => n.uuid));

  const mantidas = (fila || []).filter(
    (n) => !substituidas.has(n.uuid) && (n.turmaUuid !== turmaUuid || n.uuid in atividades)
  );
  return [...novas, ...mantidas].slice(0, MAX_NOVIDADES);
}

/** Identidade de um AVISO: a mesma avaliação pode gerar outro no futuro. */
function chaveDaNovidade(novidade) {
  return `${novidade.uuid}|${novidade.quando}`;
}

/**
 * Remove da fila os avisos que o popup acabou de mostrar. Recebe as chaves
 * exatas em vez de esvaziar tudo: uma nota capturada entre o popup desenhar
 * a tela e esta remoção rodar não pode sumir sem ter sido vista.
 */
function removerVistas(fila, chavesVistas) {
  const vistas = new Set(chavesVistas || []);
  return (fila || []).filter((n) => !vistas.has(chaveDaNovidade(n)));
}

/**
 * Extrai o histórico oficial de GET /student-curriculums/student-record.
 *
 * Guardamos só o que a tela usa: o payload traz também orientador, grupo e
 * instrutores, que não servem para nada aqui e são dado pessoal de terceiros.
 *
 * ATENÇÃO: o campo `absence` desse endpoint guarda a PRESENÇA em %, apesar do
 * nome (a tela da Adalove exibe 100 − absence). Ver docs/ficha-do-aluno.md.
 *
 * @param {*} payload JSON cru.
 * @returns {{cra: number|null, modulos: object[]}|null} null se não for o
 *          payload esperado; módulos em ordem cronológica.
 */
function extrairHistorico(payload) {
  if (!payload || !Array.isArray(payload.programs)) return null;

  const numero = (valor) => {
    const n = valor === null || valor === undefined || valor === "" ? NaN : Number(valor);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };

  const modulos = payload.programs
    .flatMap((programa) => (Array.isArray(programa.modules) ? programa.modules : []))
    .map((modulo) => {
      const regular = modulo.regularInfo || {};
      const final = modulo.finalInfo || {};
      return {
        sectionUuid: regular.sectionUuid || null,
        nome: String(modulo.caption || "").trim(),
        inicio: modulo.startDate || regular.date || "",
        nota: numero(final.grade),
        presenca: numero(final.absence),
        status: modulo.status || null,
      };
    })
    .filter((modulo) => modulo.nome)
    .sort((a, b) => String(a.inicio).localeCompare(String(b.inicio)));

  return { cra: numero((payload.programs[0] || {}).cra), modulos };
}

const API_CAPTURA = {
  chaveDoItem,
  valeNota,
  notaDoItem,
  ehSnapshotCompleto,
  aplicarAtividades,
  atualizarNovidades,
  chaveDaNovidade,
  removerVistas,
  extrairHistorico,
  semDadosSensiveis,
  limparCapturas,
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = API_CAPTURA;
} else {
  globalThis.AdataCaptura = API_CAPTURA;
}
