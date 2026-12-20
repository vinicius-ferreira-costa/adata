/**
 * background.js — service worker da extensão (MV3).
 *
 * Papel: receber os payloads capturados pelo content script, extrair as
 * atividades de forma defensiva, classificar (autoestudos × notas) e
 * persistir em chrome.storage.local. O snapshot completo do módulo
 * (/sections/{uuid}/userdata) SUBSTITUI os cards da turma; demais endpoints
 * fazem MERGE, para não perder o que já foi capturado em outras telas.
 *
 * Formato do storage:
 *   autoestudos : { [studentActivityUuid]: objetoBrutoDaAPI, ... }
 *   notas       : { [studentActivityUuid]: objetoBrutoDaAPI, ... }
 *   urlsCapturadas : [ "https://apiv2...", ... ]  (únicas)
 *   ultimaCaptura  : timestamp (ms)
 *
 * Guardamos os objetos BRUTOS da API. A normalização (dedupe, eixo, semana)
 * acontece no popup via normalize.js/notas.js. Motivo: o formato exato do
 * payload ainda é desconhecido; guardar o dado cru permite evoluir a camada
 * de normalização sem perder capturas antigas.
 */

"use strict";

// Service worker clássico (não-module): importScripts carrega o módulo puro
// e expõe globalThis.AdataCaptura. Caminho relativo a este arquivo.
// ATENÇÃO: importScripts compartilha o escopo global — as function de
// captura.js já viram globais aqui. Desestruturar em const de mesmo nome
// dá "Identifier has already been declared" e derruba o worker; por isso
// usamos o namespace.
importScripts("captura.js");
const Captura = globalThis.AdataCaptura;

// O mesmo popup.html serve de painel lateral; a query avisa a interface para
// ocupar a largura disponível em vez do tamanho fixo do popup.
if (chrome.sidePanel && chrome.sidePanel.setOptions) {
  chrome.sidePanel.setOptions({ path: "src/popup.html?painel" }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Extração defensiva
// ---------------------------------------------------------------------------

/**
 * Procura a lista de atividades dentro de um payload de formato desconhecido.
 *
 * Por quê tão defensivo? Nesta fase não temos o contrato da API apiv2 — só
 * sabemos que em algum lugar do JSON existe um array de objetos com a chave
 * studentActivityUuid. Testamos primeiro os caminhos mais comuns em APIs REST
 * e, se nada casar, fazemos uma varredura recursiva. O caminho que funcionou
 * é logado para facilitar o diagnóstico ao vivo (abrir o console do service
 * worker e ver qual formato a API realmente usa).
 *
 * @param {*} payload JSON cru vindo da API.
 * @returns {{ atividades: object[], caminho: string }} lista (possivelmente
 *          vazia) e o caminho que a encontrou.
 */
function extrairAtividades(payload) {
  // A presença de studentActivityUuid é OBRIGATÓRIA em todos os caminhos:
  // a Adalove chama vários endpoints que devolvem arrays de objetos que NÃO
  // são atividades (/sections devolve a lista de turmas, /posts o feed,
  // /notifications os avisos). Sem essa exigência, as turmas entravam no
  // storage como se fossem cards — bug observado ao vivo.
  const ehListaDeAtividades = (valor) =>
    Array.isArray(valor) &&
    valor.length > 0 &&
    valor.every((item) => item && typeof item === "object") &&
    valor.some((item) => "studentActivityUuid" in item);

  // Caminhos comuns, do mais provável ao menos provável.
  const candidatos = [
    ["(raiz)", payload],
    ["payload.data", payload && payload.data],
    ["payload.data.activities", payload && payload.data && payload.data.activities],
    ["payload.activities", payload && payload.activities],
    ["payload.results", payload && payload.results],
    ["payload.content", payload && payload.content],
  ];

  for (const [caminho, valor] of candidatos) {
    if (ehListaDeAtividades(valor)) {
      return { atividades: valor, caminho };
    }
  }

  // Último recurso: varredura recursiva atrás do primeiro array de objetos
  // que contenham studentActivityUuid. Limitamos a profundidade para não
  // travar o worker com payloads patológicos (ciclos não existem em JSON,
  // mas payloads gigantes existem).
  const PROFUNDIDADE_MAX = 6;

  function varrer(no, caminho, profundidade) {
    if (!no || typeof no !== "object" || profundidade > PROFUNDIDADE_MAX) return null;

    if (ehListaDeAtividades(no)) {
      return { atividades: no, caminho };
    }

    const filhos = Array.isArray(no) ? no.entries() : Object.entries(no);
    for (const [chave, valor] of filhos) {
      const achado = varrer(valor, `${caminho}.${chave}`, profundidade + 1);
      if (achado) return achado;
    }
    return null;
  }

  const achado = varrer(payload, "payload", 0);
  if (achado) return achado;

  return { atividades: [], caminho: "(nenhum)" };
}

/**
 * Extrai o catálogo de turmas do payload de GET /sections.
 *
 * Contrato observado ao vivo:
 *   { uuid, caption: "2026-2A-T29", projectCaption: "GRAD IN03 - 2026-2A",
 *     date: "2026-08-03", status: "open" | "closed", orientation, profile }
 *
 * Duas coisas que só existem aqui e que o resto da extensão precisa:
 *
 *   1. NOME LEGÍVEL. Sem ele o popup caía em `uuid.slice(0, 8)` e o aluno via
 *      "8d8e02b9" como nome do módulo.
 *   2. `status: "open"` — a ÚNICA fonte confiável de qual módulo está em
 *      curso. A URL da Adalove (`/academic-life`) não carrega o uuid da
 *      turma, e a própria página busca o userdata de TODAS as turmas a cada
 *      carregamento, então nem a ordem das capturas diz qual está na tela.
 *
 * @param {*} payload JSON cru.
 * @returns {Object<string,{rotulo:string,status:string,data:string}>}
 *          vazio quando o payload não é o /sections.
 */
function extrairSecoes(payload) {
  const lista = Array.isArray(payload)
    ? payload
    : Array.isArray(payload && payload.data)
      ? payload.data
      : null;
  if (!lista) return {};

  const texto = (valor) => (typeof valor === "string" ? valor.trim() : "");
  const secoes = {};

  for (const secao of lista) {
    if (!secao || typeof secao !== "object" || typeof secao.uuid !== "string") continue;
    // Um item de /sections nunca é um card; se tiver studentActivityUuid,
    // estamos no payload errado e é melhor não gravar nada.
    if ("studentActivityUuid" in secao) return {};

    // projectCaption ("GRAD IN03 - 2026-2A") diz o MÓDULO; caption
    // ("2026-2A-T29") diz a turma. O módulo é o que o aluno reconhece.
    const rotulo =
      texto(secao.projectCaption) ||
      texto(secao.display_caption) ||
      texto(secao.caption) ||
      texto(secao.name);
    if (!rotulo) continue;

    secoes[secao.uuid] = {
      rotulo,
      status: texto(secao.status),
      data: texto(secao.date),
    };
  }
  return secoes;
}

// ---------------------------------------------------------------------------
// Classificação autoestudos × notas
// ---------------------------------------------------------------------------

// valeNota (gradeWeight > 0 por item, não por payload) e chaveDoItem vivem
// em captura.js, junto da regra de snapshot × merge.

// ---------------------------------------------------------------------------
// Persistência com merge
// ---------------------------------------------------------------------------

/**
 * Fila de escrita: chrome.storage.local.get/set são assíncronos, e duas
 * mensagens processadas em paralelo fariam read-modify-write concorrente
 * (a segunda escrita apagaria a primeira). Serializar via encadeamento de
 * Promise resolve sem precisar de locks.
 */
let filaDeEscrita = Promise.resolve();

/**
 * Descobre a que TURMA (section) o payload pertence. Sem essa separação as
 * atividades de módulos diferentes se misturam num pool único e a média
 * calculada sai errada ao trocar de turma — bug observado ao vivo.
 * Fontes, em ordem: sectionUuid dos próprios itens; uuid na URL
 * (/sections/{uuid}/userdata); "desconhecida" como último recurso (melhor
 * agrupar num balde visível do que perder a captura).
 */
function turmaDoPayload(url, atividades) {
  const doItem = atividades.find((a) => a.sectionUuid)?.sectionUuid;
  if (doItem) return doItem;
  const daUrl = /sections\/([0-9a-f-]+)/i.exec(String(url));
  if (daUrl) return daUrl[1];
  return "desconhecida";
}

/**
 * Badge no ícone: nº de NOTAS NOVAS ainda não vistas.
 *
 * Antes mostrava a contagem de cards capturados — um número grande e
 * permanente que não pedia nenhuma ação. Notas novas é o único evento que
 * justifica chamar o aluno de volta à extensão.
 */
function atualizarBadge(qtd) {
  // setBadgeText falha silenciosamente se a API não existir (testes/futuro).
  if (chrome.action && chrome.action.setBadgeText) {
    chrome.action.setBadgeText({ text: qtd > 0 ? String(Math.min(qtd, 99)) : "" });
    chrome.action.setBadgeBackgroundColor({ color: "#7c5cff" });
  }
}

function processarPayload(url, payload, origem) {
  filaDeEscrita = filaDeEscrita
    .then(async () => {
      const { atividades, caminho } = extrairAtividades(payload);

      // studentStatus vem no MESMO payload das atividades e traz as métricas
      // oficiais já calculadas pela Adalove (médias, faltas, status). Guardar
      // a fonte oficial evita divergência entre o nosso cálculo e o da
      // plataforma — o nosso vira ferramenta de simulação, não de verdade.
      const statusAluno =
        payload && typeof payload === "object" && payload.studentStatus &&
        typeof payload.studentStatus === "object"
          ? payload.studentStatus
          : null;

      const historico = Captura.extrairHistorico(payload);
      if (historico) {
        await chrome.storage.local.set({ historico });
        return;
      }

      if (atividades.length === 0) {
        // Pode ser o /sections: dali vem o NOME de cada turma, que o popup usa
        // no lugar do uuid. Guardamos e seguimos.
        const novasSecoes = extrairSecoes(payload);
        if (Object.keys(novasSecoes).length > 0) {
          // Substitui em vez de mesclar: `status` muda quando um módulo fecha,
          // e um "open" antigo grudado no storage faria o popup abrir sempre
          // no módulo errado.
          await chrome.storage.local.set({ secoes: novasSecoes });
          console.log(`[Adata] catálogo de ${Object.keys(novasSecoes).length} turma(s) atualizado.`);
          return;
        }
        console.debug(`[Adata] Payload sem atividades (${url})`);
        return;
      }

      const armazenado = await chrome.storage.local.get({
        capturas: {},
        urlsCapturadas: [],
        secoes: {},
        novidades: [],
      });

      // Uma entrada por TURMA: atividades, status oficial e rótulo juntos.
      const turmaUuid = turmaDoPayload(url, atividades);
      const turma = armazenado.capturas[turmaUuid] || { atividades: {}, statusAluno: null, rotulo: "" };

      // Snapshot (userdata) SUBSTITUI o conjunto da turma — é o que faz uma
      // ponderada removida na Adalove sumir daqui também. Outros endpoints
      // seguem com MERGE (podem trazer só um recorte). Regra em captura.js.
      const snapshot = Captura.ehSnapshotCompleto(url, caminho);
      const { atividades: novas, descartados, mudancas } = Captura.aplicarAtividades(
        turma.atividades,
        atividades,
        { snapshot }
      );
      turma.atividades = novas;
      if (descartados > 0) {
        console.warn(`[Adata] ${descartados} itens sem studentActivityUuid/uuid/id descartados.`);
      }
      const comNota = Object.values(novas).filter(Captura.valeNota).length;

      // Guardamos o último diff relevante para futuras notificações
      // ("nota nova lançada", "ponderada removida"). Só sobrescreve quando
      // houve mudança, para o popup não perder o aviso na próxima captura.
      const removidasComNota = mudancas.removidas.filter(Captura.valeNota);
      if (mudancas.notasLancadas.length > 0 || removidasComNota.length > 0) {
        turma.ultimasMudancas = {
          em: Date.now(),
          notasLancadas: mudancas.notasLancadas,
          removidas: removidasComNota.map((item) => ({
            uuid: Captura.chaveDoItem(item),
            titulo: item.caption || item.title || "",
          })),
        };
        console.log(
          `[Adata] Mudanças: ${mudancas.notasLancadas.length} nota(s) lançada(s), ${removidasComNota.length} ponderada(s) removida(s).`
        );
      }

      if (statusAluno) {
        turma.statusAluno = Captura.semDadosSensiveis(statusAluno);
        if (statusAluno.sectionCaption) turma.rotulo = String(statusAluno.sectionCaption).trim();
      }
      // Cascata do rótulo: nome do /sections → status oficial → uuid. O
      // /sections vem primeiro por ser o nome do MÓDULO ("GRAD IN03 -
      // 2026-2A"), que é como o aluno se refere a ele.
      const catalogo = armazenado.secoes[turmaUuid];
      if (catalogo && catalogo.rotulo) turma.rotulo = catalogo.rotulo;
      if (!turma.rotulo) turma.rotulo = turmaUuid.slice(0, 8);
      turma.ultimaCaptura = Date.now();
      // ultimaVisita ≠ ultimaCaptura: só a captura PASSIVA significa que o
      // aluno estava olhando esta turma. A varredura ativa passa por todas as
      // turmas a cada recarga e deixaria a última varrida como "mais recente"
      // — era isso que fazia o popup abrir num módulo que não estava aberto.
      if (origem !== "ativa") turma.ultimaVisita = Date.now();
      armazenado.capturas[turmaUuid] = turma;

      console.log(
        `[Adata] ${atividades.length} itens via "${caminho}" (${snapshot ? "snapshot" : "merge"}, ${comNota} valem nota) → turma ${turma.rotulo} (${url})`
      );

      const urls = new Set(armazenado.urlsCapturadas);
      urls.add(url);

      // Fila de avisos ainda não vistos. Só cresce com nota nova e só encolhe
      // quando o popup confirma que mostrou (ADATA_NOVIDADES_VISTAS).
      const novidades = Captura.atualizarNovidades(armazenado.novidades, {
        turmaUuid,
        atividades: novas,
        notasLancadas: mudancas.notasLancadas,
        agora: Date.now(),
      });

      const gravacao = {
        capturas: armazenado.capturas,
        urlsCapturadas: [...urls],
        ultimaCaptura: Date.now(),
        novidades,
      };
      // turmaAtiva segue a NAVEGAÇÃO do aluno: só a captura passiva (a
      // própria Adalove pediu esses dados — a turma está aberta na tela)
      // move o ponteiro. A varredura ativa cobre todas as turmas em
      // sequência e apontaria para a última varrida, não para a aberta.
      if (origem !== "ativa") gravacao.turmaAtiva = turmaUuid;

      await chrome.storage.local.set(gravacao);
      // Chaves do formato antigo (pool único) — removidas para não confundir
      // diagnóstico; o formato por turma é a única fonte a partir daqui.
      // Chaves mortas de formatos anteriores (pool único e o antigo mapa
      // só-de-nomes, substituído pelo catálogo `secoes`).
      await chrome.storage.local.remove([
        "autoestudos", "notas", "statusAluno", "rotulosTurmas",
      ]);

      atualizarBadge(novidades.length);
    })
    .catch((erro) => console.error("[Adata] Erro ao processar payload:", erro));

  return filaDeEscrita;
}

// ---------------------------------------------------------------------------
// Migração do formato antigo (pool único → por turma)
// ---------------------------------------------------------------------------

/**
 * Versões anteriores guardavam todos os itens num pool único (chaves
 * "autoestudos"/"notas"). Se o aluno atualizou a extensão sem recapturar,
 * esses dados ainda existem — reagrupamos por sectionUuid (cada item bruto
 * carrega o da sua turma) para dentro de "capturas", sem perder nada.
 * Roda a cada início do service worker; sem dado antigo, é no-op.
 */
async function migrarFormatoAntigo() {
  const antigo = await chrome.storage.local.get(["autoestudos", "notas", "capturas"]);
  const poolAntigo = { ...(antigo.notas || {}), ...(antigo.autoestudos || {}) };
  if (Object.keys(poolAntigo).length === 0) return;

  const capturas = antigo.capturas || {};
  let migrados = 0;
  for (const [chave, item] of Object.entries(poolAntigo)) {
    const turmaUuid = (item && item.sectionUuid) || "desconhecida";
    const turma = capturas[turmaUuid] || { atividades: {}, statusAluno: null, rotulo: "" };
    // Merge conservador: captura nova (formato atual) vence a migrada.
    if (!(chave in turma.atividades)) {
      turma.atividades[chave] = item;
      migrados++;
    }
    if (!turma.rotulo) turma.rotulo = turmaUuid.slice(0, 8);
    turma.ultimaCaptura = turma.ultimaCaptura || Date.now();
    capturas[turmaUuid] = turma;
  }

  await chrome.storage.local.set({ capturas });
  await chrome.storage.local.remove(["autoestudos", "notas", "statusAluno"]);
  console.log(`[Adata] Migração: ${migrados} itens do formato antigo reagrupados por turma.`);
}

/**
 * Até a 4.2 o card era gravado inteiro, com dados de abono e feedback. Turmas
 * encerradas podem não ser recapturadas, então limpamos o que já está salvo.
 * Sem nada a limpar, não escreve.
 */
async function limparDadosSensiveis() {
  const { capturas } = await chrome.storage.local.get({ capturas: {} });
  const limpas = Captura.limparCapturas(capturas);
  if (limpas) await chrome.storage.local.set({ capturas: limpas });
}

// Entra na fila de escrita para não competir com capturas simultâneas.
filaDeEscrita = filaDeEscrita
  .then(migrarFormatoAntigo)
  .then(limparDadosSensiveis)
  .catch((erro) => console.error("[Adata] Erro na migração:", erro));

// ---------------------------------------------------------------------------
// Mensagens
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((mensagem, _remetente, sendResponse) => {
  if (!mensagem) return false;

  // Autodiagnóstico: o popup pergunta se o worker desta versão está de pé e
  // o que há no storage. Serve para o aluno (e para o suporte) distinguir
  // "não capturou" de "worker antigo rodando após atualização sem reload".
  if (mensagem.type === "ADATA_PING") {
    chrome.storage.local
      .get({ capturas: {}, urlsCapturadas: [], ultimaCaptura: null })
      .then((dados) =>
        sendResponse({
          ok: true,
          versao: chrome.runtime.getManifest().version,
          turmas: Object.keys(dados.capturas).length,
          urls: dados.urlsCapturadas.length,
          ultimaCaptura: dados.ultimaCaptura,
        })
      );
    return true;
  }

  // O popup informa quais avisos acabou de mostrar: eles saem do storage e o
  // badge passa a contar só o que sobrou. Antes só o badge zerava; como a
  // lista continuava guardada, o cartão voltava a cada abertura e o próximo
  // payload recolocava o número antigo no ícone.
  // Entra na fila de escrita para não ser desfeito por uma captura simultânea.
  if (mensagem.type === "ADATA_NOVIDADES_VISTAS") {
    filaDeEscrita = filaDeEscrita
      .then(async () => {
        const { novidades } = await chrome.storage.local.get({ novidades: [] });
        const restantes = Captura.removerVistas(novidades, mensagem.chaves);
        await chrome.storage.local.set({ novidades: restantes });
        atualizarBadge(restantes.length);
      })
      .catch((erro) => console.error("[Adata] Erro ao marcar notas vistas:", erro));
    filaDeEscrita.then(() => sendResponse({ ok: true }));
    return true;
  }

  if (mensagem.type !== "ADATA_PAYLOAD") return false;

  processarPayload(mensagem.url, mensagem.payload, mensagem.origem).then(() =>
    sendResponse({ ok: true })
  );
  // true = resposta assíncrona; mantém o canal aberto até o sendResponse.
  return true;
});
