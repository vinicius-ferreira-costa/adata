/**
 * popup.js — lógica da interface (popup e painel lateral).
 *
 * Lê chrome.storage.local (preenchido pelo background), calcula tudo com os
 * módulos puros (AdataNormalize / AdataNotas / AdataCaptura / AdataExport) e
 * desenha as abas. Nenhuma conta mora aqui.
 *
 * Duas fontes no storage, com donos diferentes de propósito:
 *   capturas, secoes, historico, novidades → escritas pelo BACKGROUND;
 *   preferencias                           → escrita só por ESTE arquivo.
 * Assim uma captura chegando nunca desfaz uma escolha do aluno.
 */

"use strict";

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------

const PREFERENCIAS_PADRAO = {
  simulacoes: {},    // turma → uuid → { valor, base } (ver restaurarSimulacao)
  metas: {},         // turma → nota desejada
  participacao: {},  // turma → faixa A–E
  feitos: {},        // uuid → { valor, base } (ver estaFeito em normalize.js)
  ocultas: [],       // turmas fora do seletor
};

const estado = {
  capturas: {},         // { [sectionUuid]: { rotulo, atividades, statusAluno, ultimaCaptura } }
  secoes: {},           // catálogo /sections: uuid → { rotulo, status, data }
  historico: null,      // { cra, modulos } de /student-record
  novidades: [],        // notas novas mostradas NESTA abertura
  preferencias: PREFERENCIAS_PADRAO,
  turmaAtiva: null,     // decidida uma vez por abertura
  autoestudos: [],      // cards normalizados da turma ativa
  avaliacoes: [],       // avaliações normalizadas da turma ativa
  enriquecidas: [],     // avaliações + link/descrição/eixo do card
  simulacao: {},        // uuid → nota hipotética
  // Filtros guardam o que foi DESMARCADO: um eixo ou tipo que só apareça na
  // próxima captura já nasce marcado.
  filtros: { eixos: new Set(), tipos: new Set(), semana: "" },
};

const $ = (id) => document.getElementById(id);

/** Cria um elemento: el("li", { className: "x" }, "texto", outroElemento). */
function el(tag, props = {}, ...filhos) {
  const no = Object.assign(document.createElement(tag), props);
  no.append(...filhos);
  return no;
}

function turmaAtual() {
  return estado.capturas[estado.turmaAtiva] || null;
}

function cardsDaTurma() {
  const turma = turmaAtual();
  return turma ? Object.values(turma.atividades || {}) : [];
}

/** A API classifica por `type`; a tela usa o vocabulário da ficha do aluno. */
const NOME_CATEGORIA = {
  Ponderada: "Autoestudos",
  Artefato: "Projeto",
  Prova: "Prova",
  Outros: "Outros",
};

const CHECKINS_POR_DIA = 3;

function formatarMedia(valor, casas = 2) {
  return valor === null || valor === undefined ? "—" : valor.toFixed(casas).replace(".", ",");
}

/** "3 dias", "1 dia" — plural sem gambiarra de "(s)" na interface. */
function plural(quantidade, singular, pluralPalavra) {
  return `${quantidade} ${quantidade === 1 ? singular : pluralPalavra}`;
}

function nomeDaSemana(semana) {
  return Number.isFinite(semana) ? `Semana ${semana}` : "Sem semana";
}

/** Agrupa por semana preservando a ordem (as listas já chegam ordenadas). */
function porSemana(itens) {
  const grupos = new Map();
  for (const item of itens) {
    if (!grupos.has(item.semana)) grupos.set(item.semana, []);
    grupos.get(item.semana).push(item);
  }
  return [...grupos.entries()];
}

function trilho(fracao) {
  const preenchido = el("div");
  preenchido.style.width = `${Math.max(0, Math.min(1, fracao)) * 100}%`;
  return el("div", { className: "trilho" }, preenchido);
}

function salvarPreferencias() {
  chrome.storage.local.set({ preferencias: estado.preferencias });
}

// ---------------------------------------------------------------------------
// Abas, tema e painel lateral
// ---------------------------------------------------------------------------

const ABAS = ["resumo", "notas", "estudos", "evolucao", "exportar"];
let abaAtiva = "resumo";

function trocarAba(alvo) {
  abaAtiva = alvo;
  const semDados = !turmaAtual();
  $("vazio-geral").classList.toggle("oculto", !semDados);
  for (const nome of ABAS) {
    const ehAtiva = nome === alvo;
    const botao = $(`aba-${nome}`);
    botao.setAttribute("aria-selected", String(ehAtiva));
    botao.tabIndex = ehAtiva ? 0 : -1;
    $(`painel-${nome}`).classList.toggle("oculto", !ehAtiva || semDados);
  }
}

ABAS.forEach((nome, indice) => {
  const botao = $(`aba-${nome}`);
  botao.addEventListener("click", () => {
    trocarAba(nome);
    document.querySelector(".conteudo").scrollTop = 0;
  });
  // Padrão de abas acessíveis: setas andam entre elas, Tab entra no conteúdo.
  botao.addEventListener("keydown", (evento) => {
    const passo = { ArrowRight: 1, ArrowLeft: -1 }[evento.key];
    if (!passo) return;
    const proxima = ABAS[(indice + passo + ABAS.length) % ABAS.length];
    trocarAba(proxima);
    $(`aba-${proxima}`).focus();
  });
});

$("botao-tema").addEventListener("click", () => {
  const raiz = document.documentElement;
  raiz.dataset.tema = raiz.dataset.tema === "escuro" ? "claro" : "escuro";
  localStorage.setItem("tema", raiz.dataset.tema);
});

/**
 * O painel lateral fica aberto enquanto o aluno navega. sidePanel.open() só
 * funciona dentro do clique, então o id da janela é buscado ANTES: um await
 * no meio faria o Chrome considerar o gesto expirado.
 */
async function prepararPainelLateral() {
  const jaEhPainel = document.documentElement.dataset.modo === "painel";
  if (jaEhPainel || !chrome.sidePanel || !chrome.sidePanel.open) return;
  const { id } = await chrome.windows.getCurrent();
  $("botao-painel").classList.remove("oculto");
  $("botao-painel").addEventListener("click", () => {
    chrome.sidePanel.open({ windowId: id }).then(
      () => window.close(),
      (erro) => console.warn("[Adata] Painel lateral indisponível:", erro)
    );
  });
}

// ---------------------------------------------------------------------------
// Aba Resumo
// ---------------------------------------------------------------------------

function renderizarNovidades() {
  // Todas as turmas (a atual primeiro) e sem corte: como o aviso aparece uma
  // única vez, esconder uma nota seria perdê-la. Lista longa rola (popup.css).
  const daqui = (n) => n.turmaUuid === estado.turmaAtiva;
  const novidades = [
    ...estado.novidades.filter(daqui),
    ...estado.novidades.filter((n) => !daqui(n)),
  ];

  $("cartao-novidades").classList.toggle("oculto", novidades.length === 0);
  $("lista-novidades").replaceChildren(
    ...novidades.map((n) => {
      const origem = daqui(n) ? "" : `, em ${rotuloDaTurma(n.turmaUuid)}`;
      const titulo = `${n.titulo || "Sem título"}${origem}`;
      return el("li", {}, el("span", { title: titulo }, titulo), el("strong", {}, formatarMedia(n.nota, 1)));
    })
  );
}

/**
 * Junta os avisos do storage aos desta abertura e avisa o background de que
 * foram vistos. O storage é limpo já, mas o cartão permanece na tela até o
 * popup fechar: carregar() roda de novo a cada captura, e reler só o storage
 * faria o aviso sumir enquanto o aluno ainda está lendo.
 */
function receberNovidades(pendentes) {
  const chaves = new Set(estado.novidades.map(AdataCaptura.chaveDaNovidade));
  const ineditas = pendentes.filter((n) => !chaves.has(AdataCaptura.chaveDaNovidade(n)));
  if (ineditas.length === 0) return;

  estado.novidades = [...ineditas, ...estado.novidades];
  chrome.runtime.sendMessage(
    { type: "ADATA_NOVIDADES_VISTAS", chaves: ineditas.map(AdataCaptura.chaveDaNovidade) },
    () => void chrome.runtime.lastError
  );
}

function renderizarFaixaDaNota() {
  const faixa = AdataNotas.faixaDaNota(avaliacoesComSimulacao());
  $("cartao-nota").classList.toggle("oculto", !faixa);
  if (!faixa) return;

  $("nota-atual").textContent = formatarMedia(faixa.atual);
  $("nota-minima").textContent = formatarMedia(faixa.pessimista);
  $("nota-maxima").textContent = formatarMedia(faixa.otimista);

  $("faixa-garantida").style.width = `${faixa.pessimista * 10}%`;
  $("faixa-em-jogo").style.width = `${(faixa.otimista - faixa.pessimista) * 10}%`;
  $("marcador-atual").classList.toggle("oculto", faixa.atual === null);
  $("marcador-atual").style.left = `${(faixa.atual || 0) * 10}%`;
  $("regua").setAttribute(
    "aria-label",
    `Entre ${formatarMedia(faixa.pessimista)} e ${formatarMedia(faixa.otimista)}`
  );

  const simulando = Object.keys(estado.simulacao).length > 0 ? "Com suas notas simuladas. " : "";
  $("nota-detalhe").textContent =
    simulando +
    (faixa.pesoRestante <= 0
      ? "Todas as avaliações têm nota."
      : `${Math.round(faixa.percentualDefinido)}% da nota está definida e ` +
        `${formatarMedia(faixa.pontosEmJogo, 1)} pontos ainda estão em jogo.`);
}

function renderizarFrequencia() {
  const freq = AdataNotas.calcularFrequencia(cardsDaTurma());
  $("cartao-frequencia").classList.toggle("oculto", !freq);
  if (!freq) return;

  // Risco pela fração da MARGEM já consumida, não pela presença absoluta: 95%
  // de presença parece confortável, mas com limite de 20% pode ser muito.
  const nivel =
    freq.estourou || freq.margemUsada >= 0.8 ? "risco" : freq.margemUsada >= 0.5 ? "alerta" : "ok";

  $("freq-frase").className = `frase ${nivel}`;
  $("freq-frase").textContent = freq.estourou
    ? `Você passou do limite de ${freq.limite} faltas`
    : freq.restantes === 0
      ? "Você não pode faltar a mais nenhum check-in"
      : `Você ainda pode perder ${plural(freq.restantes, "check-in", "check-ins")}`;

  // Um quadro por falta permitida, em grupos de um dia de aula: a margem
  // vira algo contável, em vez de uma porcentagem.
  const quadros = $("freq-quadros");
  quadros.className = `quadros ${nivel}`;
  quadros.setAttribute("aria-label", `${freq.faltas} de ${freq.limite} faltas usadas`);
  const dias = [];
  for (let i = 0; i < freq.limite; i++) {
    if (i % CHECKINS_POR_DIA === 0) dias.push(el("span"));
    dias[dias.length - 1].append(el("i", { className: i < freq.faltas ? "usado" : "" }));
  }
  quadros.replaceChildren(...dias);

  $("freq-detalhe").textContent =
    `${plural(freq.faltas, "falta", "faltas")} de ${freq.limite} permitidas.` +
    (freq.estourou
      ? ""
      : ` Sobram ${formatarMedia(freq.diasRestantes, 1)} dias de aula, com ${CHECKINS_POR_DIA} check-ins cada.`);
}

function renderizarComposicao() {
  const composicao = AdataNotas.composicaoDaNota(avaliacoesComSimulacao());
  $("cartao-composicao").classList.toggle("oculto", composicao.length === 0);

  $("composicao-barra").replaceChildren(
    ...composicao.map((parte) => {
      const preenchido = el("i");
      preenchido.style.width = `${(parte.media || 0) * 10}%`;
      const bloco = el("div", {}, preenchido);
      bloco.style.flex = `${parte.peso} 0 0`;
      return bloco;
    })
  );
  $("lista-composicao").replaceChildren(
    ...composicao.map((parte) =>
      el(
        "li",
        {},
        el("strong", {}, NOME_CATEGORIA[parte.categoria] || parte.categoria),
        el("span", { className: "lateral" },
          `vale ${Math.round(parte.percentual)}%, ${parte.lancadas} de ${plural(parte.total, "nota", "notas")}`),
        el("span", { className: "valor" }, formatarMedia(parte.media, 1))
      )
    )
  );
}

const MAX_PENDENCIAS = 4;

function renderizarPendencias() {
  const pendentes = AdataNotas.pendentes(estado.enriquecidas);
  $("cartao-pendencias").classList.toggle("oculto", pendentes.length === 0);
  $("contador-pendencias").textContent = String(pendentes.length);
  // As de maior peso: são as que mais mexem na nota. A lista toda está em Notas.
  const maiores = [...pendentes].sort((a, b) => b.peso - a.peso).slice(0, MAX_PENDENCIAS);
  $("lista-pendencias").replaceChildren(
    ...maiores.map((a) =>
      el(
        "li",
        {},
        el("span", { className: "titulo", title: a.titulo }, a.titulo || "Sem título"),
        el("span", { className: "lateral" }, `peso ${a.peso}`)
      )
    )
  );
}

$("botao-simular").addEventListener("click", () => {
  trocarAba("notas");
  const vazio = [...document.querySelectorAll(".item-nota")].find((campo) => campo.value === "");
  if (vazio) vazio.focus();
});

// ---------------------------------------------------------------------------
// Aba Notas
// ---------------------------------------------------------------------------

/** Avaliações com as notas hipotéticas aplicadas, sem mutar as originais. */
function avaliacoesComSimulacao() {
  return estado.avaliacoes.map((a) =>
    a.uuid in estado.simulacao ? { ...a, nota: estado.simulacao[a.uuid] } : a
  );
}

/**
 * Máscara de nota sobre um <input type="text">.
 *
 * Por que NÃO type="number": o input numérico do Chrome ignora a tecla de
 * vírgula em várias combinações de locale (o aluno não conseguia digitar
 * "8,7") e a validação anterior clampava "11" para 10 no meio da digitação.
 *
 * Regras da máscara, aplicadas a cada tecla:
 *   - só dígitos e UMA vírgula (ponto vira vírgula);
 *   - no máximo 1 casa decimal — nota real tem formato "8,7";
 *   - se o número passar de 10, DERRUBA o último caractere digitado em vez
 *     de saltar para 10: quem digitou "8" e depois "7" sem vírgula vê "8"
 *     de volta e entende que faltou a vírgula.
 *
 * @returns {number|null} nota válida (0–10, 1 casa) ou null (campo vazio).
 */
function lerNotaDoCampo(campo) {
  let texto = campo.value.replace(/\./g, ",").replace(/[^\d,]/g, "");

  // Uma vírgula só: da segunda em diante, descarta.
  const primeiraVirgula = texto.indexOf(",");
  if (primeiraVirgula !== -1) {
    texto =
      texto.slice(0, primeiraVirgula + 1) +
      texto.slice(primeiraVirgula + 1).replace(/,/g, "").slice(0, 1); // 1 casa decimal
  }

  // Acima de 10: remove do fim até caber (nunca "pula" para 10 sozinho).
  const valorDe = (t) => parseFloat(t.replace(",", "."));
  while (texto && Number.isFinite(valorDe(texto)) && valorDe(texto) > 10) {
    texto = texto.slice(0, -1);
  }

  if (campo.value !== texto) campo.value = texto;

  const nota = valorDe(texto);
  return Number.isFinite(nota) ? Math.min(10, Math.max(0, nota)) : null;
}

function renderizarMedias() {
  const simuladas = avaliacoesComSimulacao();
  const atual = AdataNotas.mediaAteOMomento(simuladas);
  const simulando = Object.keys(estado.simulacao).length > 0;

  $("simulador-titulo").textContent = simulando ? "Média simulada" : "Sua média";
  $("simulador-titulo").classList.toggle("simulando", simulando);
  $("media-momento").textContent = formatarMedia(atual);
  $("media-acumulada").textContent = formatarMedia(AdataNotas.mediaAcumulada(simuladas));
  // A participação incide sobre a NOTA ATUAL. Sobre a acumulada, o meio do
  // módulo mostrava um número sem sentido (tudo que falta contava como zero).
  $("media-participacao").textContent = formatarMedia(
    AdataNotas.aplicarParticipacao(atual, $("faixa-participacao").value)
  );

  // O valor real ao lado deixa medir o efeito da hipótese sem limpar tudo.
  $("antes-momento").textContent = `A real é ${formatarMedia(AdataNotas.mediaAteOMomento(estado.avaliacoes))}`;
  $("antes-momento").classList.toggle("oculto", !simulando);
  $("botao-limpar-simulacao").classList.toggle("oculto", !simulando);
}

function renderizarMeta() {
  const meta = parseFloat($("meta-nota").value);
  $("meta-valor").textContent = formatarMedia(meta, 1);
  const resultado = AdataNotas.mediaNecessariaNoRestante(avaliacoesComSimulacao(), meta);
  $("cartao-meta").classList.toggle("oculto", !resultado);
  if (!resultado) return;

  const saida = $("meta-resultado");
  if (resultado.garantida) {
    saida.className = "frase menor ok";
    saida.textContent = "Já está garantido, mesmo zerando o resto.";
  } else if (!resultado.possivel) {
    saida.className = "frase menor risco";
    saida.textContent = "Não dá mais para chegar nessa nota.";
  } else {
    saida.className = "frase menor";
    saida.textContent = `Você precisa de média ${formatarMedia(resultado.necessaria)} no que falta.`;
  }
}

/** Tudo que reage a uma nota simulada. */
function renderizarSimulacao() {
  renderizarMedias();
  renderizarMeta();
  renderizarFaixaDaNota();
  renderizarComposicao();
}

function aoDigitarNota(campo, avaliacao) {
  const valor = lerNotaDoCampo(campo);
  const salvas = (estado.preferencias.simulacoes[estado.turmaAtiva] ??= {});
  // Campo vazio ou igual à nota real não é hipótese.
  if (valor === null || valor === avaliacao.nota) {
    delete estado.simulacao[avaliacao.uuid];
    delete salvas[avaliacao.uuid];
  } else {
    estado.simulacao[avaliacao.uuid] = valor;
    salvas[avaliacao.uuid] = { valor, base: avaliacao.nota };
  }
  campo.classList.toggle("simulada", avaliacao.uuid in estado.simulacao);
  salvarPreferencias();
  renderizarSimulacao();
}

function linhaDeAvaliacao(avaliacao) {
  const simulada = avaliacao.uuid in estado.simulacao;
  const nota = simulada ? estado.simulacao[avaliacao.uuid] : avaliacao.nota;
  const campo = el("input", {
    type: "text",
    inputMode: "decimal",
    maxLength: 4,
    className: `item-nota${simulada ? " simulada" : ""}`,
    placeholder: "—",
    value: nota === null ? "" : String(nota).replace(".", ","),
    ariaLabel: `Nota de ${avaliacao.titulo}`,
  });
  campo.dataset.uuid = avaliacao.uuid;
  campo.addEventListener("input", () => aoDigitarNota(campo, avaliacao));
  campo.addEventListener("focus", () => campo.select());
  // Saiu com o campo vazio: volta a mostrar a nota real, se houver.
  campo.addEventListener("blur", () => {
    if (campo.value === "" && avaliacao.nota !== null) {
      campo.value = String(avaliacao.nota).replace(".", ",");
    }
  });

  const detalhe = `${NOME_CATEGORIA[avaliacao.categoria] || avaliacao.categoria}, ${avaliacao.eixo || "sem eixo"}`;
  const dica = `${avaliacao.titulo}\n${detalhe}` +
    (avaliacao.descricao ? `\n\n${avaliacao.descricao.slice(0, 400)}` : "");
  return el(
    "li",
    {},
    el("span", { className: "titulo", title: dica }, avaliacao.titulo || "Sem título"),
    el("span", { className: "lateral" }, `peso ${avaliacao.peso}`),
    campo
  );
}

function renderizarAvaliacoes() {
  // Uma captura pode chegar no meio da digitação: guardamos o foco.
  const emFoco = document.activeElement && document.activeElement.dataset.uuid;

  $("vazio-notas").classList.toggle("oculto", estado.avaliacoes.length > 0);
  $("notas-colunas").classList.toggle("oculto", estado.avaliacoes.length === 0);
  $("lista-avaliacoes").replaceChildren(
    ...porSemana(estado.enriquecidas).map(([semana, itens]) =>
      el("section", { className: "semana" },
        el("h3", {}, nomeDaSemana(semana)),
        el("ul", {}, ...itens.map(linhaDeAvaliacao)))
    )
  );

  if (emFoco) {
    const campo = [...document.querySelectorAll(".item-nota")].find((c) => c.dataset.uuid === emFoco);
    if (campo) campo.focus();
  }
}

$("faixa-participacao").addEventListener("change", (evento) => {
  estado.preferencias.participacao[estado.turmaAtiva] = evento.target.value;
  salvarPreferencias();
  renderizarMedias();
});

$("meta-nota").addEventListener("input", (evento) => {
  estado.preferencias.metas[estado.turmaAtiva] = parseFloat(evento.target.value);
  salvarPreferencias();
  renderizarMeta();
});

$("botao-limpar-simulacao").addEventListener("click", () => {
  estado.simulacao = {};
  delete estado.preferencias.simulacoes[estado.turmaAtiva];
  salvarPreferencias();
  renderizarAvaliacoes();
  renderizarSimulacao();
});

// ---------------------------------------------------------------------------
// Aba Estudos
// ---------------------------------------------------------------------------

/** Regra em normalize.js: a marca vale até o card mudar de coluna na Adalove. */
function estaFeito(atividade) {
  return AdataNormalize.estaFeito(
    atividade.bruto.status,
    estado.preferencias.feitos[atividade.uuid]
  );
}

function linhaDeEstudo(atividade) {
  const feito = estaFeito(atividade);
  const caixa = el("input", { type: "checkbox", checked: feito });
  const linha = el(
    "li",
    { className: feito ? "feito" : "" },
    el("label", {}, caixa,
      el("span", { className: "titulo", title: `${atividade.titulo}\n${atividade.eixo}` }, atividade.titulo || "Sem título")),
    el("span", { className: "lateral" }, atividade.tipo === "Autoestudo" ? atividade.eixo : atividade.tipo)
  );
  // Só http(s): o link vem da API e não deve poder executar nada.
  if (/^https?:\/\//i.test(atividade.link)) {
    linha.append(el("a", { href: atividade.link, target: "_blank", rel: "noopener" }, "Abrir"));
  }
  caixa.addEventListener("change", () => {
    estado.preferencias.feitos[atividade.uuid] = {
      valor: caixa.checked,
      base: atividade.bruto.status ?? null,
    };
    salvarPreferencias();
    // Atualiza só a linha e o progresso: refazer a lista tiraria o foco do
    // teclado e, com "só o que falta", sumiria com o item sob o cursor.
    linha.className = caixa.checked ? "feito" : "";
    renderizarProgresso();
  });
  return linha;
}

function estudosDaTurma() {
  return estado.autoestudos.filter((a) => ["Autoestudo", "Ponderada", "Artefato"].includes(a.tipo));
}

function renderizarProgresso() {
  const estudos = estudosDaTurma();
  const feitos = estudos.filter(estaFeito).length;
  $("estudos-progresso").textContent =
    feitos === estudos.length
      ? `Tudo feito: ${plural(feitos, "atividade", "atividades")}`
      : `${feitos} de ${estudos.length} atividades feitas`;
  $("estudos-barra").style.width = `${estudos.length ? (feitos / estudos.length) * 100 : 0}%`;
}

function renderizarEstudos() {
  const estudos = estudosDaTurma();
  const soPendentes = $("estudos-pendentes").checked;
  const visiveis = soPendentes ? estudos.filter((a) => !estaFeito(a)) : estudos;

  renderizarProgresso();
  $("lista-estudos").replaceChildren(
    ...porSemana(visiveis).map(([semana, itens]) => {
      const daSemana = estudos.filter((a) => a.semana === semana);
      return el("section", { className: "semana" },
        el("h3", {}, nomeDaSemana(semana),
          el("span", {}, `${daSemana.filter(estaFeito).length} de ${daSemana.length}`)),
        el("ul", {}, ...itens.map(linhaDeEstudo)));
    })
  );
  $("vazio-estudos").classList.toggle("oculto", visiveis.length > 0);
  $("vazio-estudos").textContent = estudos.length
    ? "Nada pendente neste módulo."
    : "Este módulo não tem autoestudos nem artefatos.";
}

$("estudos-pendentes").addEventListener("change", renderizarEstudos);

// ---------------------------------------------------------------------------
// Aba Evolução
// ---------------------------------------------------------------------------

function renderizarHistorico() {
  const historico = estado.historico || { cra: null, modulos: [] };
  $("historico-cra").textContent = historico.cra === null ? "" : `CRA ${formatarMedia(historico.cra)}`;
  $("vazio-historico").classList.toggle("oculto", historico.modulos.length > 0);
  $("lista-historico").replaceChildren(
    ...historico.modulos.map((modulo) => {
      // Módulo em curso ainda não tem nota fechada no registro oficial: a
      // conta ao vivo, dos próprios cards, é mais atual.
      const captura = estado.capturas[modulo.sectionUuid];
      const emCurso = !modulo.status;
      const aoVivo = emCurso && captura
        ? AdataNotas.mediaAteOMomento(AdataNotas.normalizarAvaliacoes(Object.values(captura.atividades)))
        : null;
      const nota = aoVivo ?? modulo.nota;
      const situacao = emCurso
        ? "em curso"
        : modulo.presenca === null ? modulo.status.toLowerCase() : `${Math.round(modulo.presenca)}% presença`;
      return el("li", {},
        el("span", { className: "titulo", title: modulo.nome }, modulo.nome),
        trilho((nota || 0) / 10),
        el("span", { className: "valor" }, formatarMedia(nota)),
        el("span", { className: "lateral" }, situacao));
    })
  );
}

function renderizarEixos() {
  const eixos = AdataNotas.desempenhoPorEixo(estado.enriquecidas);
  // Com um eixo só não há comparação a fazer.
  $("cartao-eixos").classList.toggle("oculto", eixos.length < 2);
  $("lista-eixos").replaceChildren(
    ...eixos.map((eixo) =>
      el("li", {},
        el("span", {}, eixo.eixo, el("small", {}, plural(eixo.quantidade, "nota", "notas"))),
        el("span", { className: "valor" }, formatarMedia(eixo.media, 1)),
        trilho(eixo.media / 10))
    )
  );
}

const SVG_NS = "http://www.w3.org/2000/svg";

function svg(tag, atributos, texto) {
  const no = document.createElementNS(SVG_NS, tag);
  for (const [nome, valor] of Object.entries(atributos)) no.setAttribute(nome, String(valor));
  if (texto !== undefined) no.textContent = texto;
  return no;
}

/**
 * Barras = média das notas daquela semana; linha = média até ali.
 *
 * SVG puro, sem biblioteca. Escala fixa 0–10, porque a régua de notas é essa e
 * uma escala automática exageraria variações pequenas. Eixo X categórico: só
 * há coluna para semana com nota lançada. A ordem do DOM é a ordem de pintura:
 * barras, linha, pontos e, por cima de tudo, os valores.
 */
function renderizarGrafico() {
  const acumulada = AdataNotas.evolucaoPorSemana(estado.avaliacoes);
  const daSemana = AdataNotas.mediasDaSemana(estado.avaliacoes);
  $("bloco-grafico").classList.toggle("oculto", acumulada.length < 2);
  if (acumulada.length < 2) return;

  const L = 300;
  const A = 190;
  const base = A - 20;
  const topo = 16;
  const esquerda = 20;
  const passo = (L - esquerda) / daSemana.length;
  const largura = Math.min(24, passo * 0.62);
  const x = (i) => esquerda + passo * (i + 0.5);
  const y = (media) => base - (media / 10) * (base - topo);

  const desenho = svg("svg", { viewBox: `0 0 ${L} ${A}`, role: "img", "aria-label": "Média por semana" });
  for (const nivel of [0, 5, 10]) {
    desenho.append(
      svg("line", { class: "grade", x1: esquerda, x2: L, y1: y(nivel), y2: y(nivel) }),
      svg("text", { class: "rotulo", x: 0, y: y(nivel) + 4 }, String(nivel))
    );
  }
  daSemana.forEach((p, i) => {
    const barra = svg("rect", {
      class: "barra-grafico", x: x(i) - largura / 2, y: y(p.media),
      width: largura, height: Math.max(2, base - y(p.media)), rx: 5,
    });
    barra.append(svg("title", {}, `Semana ${p.semana}: ${formatarMedia(p.media)} na semana`));
    desenho.append(barra, svg("text", { class: "rotulo", x: x(i), y: A - 4, "text-anchor": "middle" }, `S${p.semana}`));
  });
  desenho.append(
    svg("polyline", { class: "linha-grafico", points: acumulada.map((p, i) => `${x(i)},${y(p.media)}`).join(" ") })
  );
  acumulada.forEach((p, i) => {
    const ponto = svg("circle", { class: "ponto", cx: x(i), cy: y(p.media), r: 4.5 });
    ponto.append(svg("title", {}, `Média até a semana ${p.semana}: ${formatarMedia(p.media)}`));
    desenho.append(ponto);
  });
  // O valor da semana fica no pé da barra, longe da linha, que anda no alto.
  daSemana.forEach((p, i) => {
    desenho.append(
      svg("text", { class: "rotulo valor-barra", x: x(i), y: base - 7, "text-anchor": "middle" }, formatarMedia(p.media, 1))
    );
  });
  $("grafico-evolucao").replaceChildren(desenho);
}

// ---------------------------------------------------------------------------
// Aba Exportar
// ---------------------------------------------------------------------------

function atividadesFiltradas() {
  const { eixos, tipos, semana } = estado.filtros;
  const termo = $("busca").value.trim().toLowerCase();
  return estado.autoestudos.filter(
    (a) =>
      !eixos.has(a.eixo) &&
      !tipos.has(a.tipo) &&
      (semana === "" || String(a.semana) === semana) &&
      (!termo || a.titulo.toLowerCase().includes(termo) || a.descricao.toLowerCase().includes(termo))
  );
}

/** Fichas liga/desliga; o estado mora em `desmarcados`, não no DOM. */
function montarFichas(idContainer, opcoes, desmarcados) {
  $(idContainer).replaceChildren(
    ...opcoes.map((valor) => {
      const caixa = el("input", { type: "checkbox", checked: !desmarcados.has(valor) });
      caixa.addEventListener("change", () => {
        if (caixa.checked) desmarcados.delete(valor);
        else desmarcados.add(valor);
        renderizarExportacao();
      });
      return el("label", {}, caixa, el("span", {}, valor));
    })
  );
}

function montarFiltros() {
  const presentes = (todos, campo) => todos.filter((v) => estado.autoestudos.some((a) => a[campo] === v));
  const { EIXOS_VALIDOS, EIXO_SEM_EIXO, TIPOS_CARD } = AdataNormalize;
  montarFichas("filtro-eixos", presentes([...EIXOS_VALIDOS, EIXO_SEM_EIXO], "eixo"), estado.filtros.eixos);
  montarFichas("filtro-tipos", presentes(TIPOS_CARD, "tipo"), estado.filtros.tipos);

  const semanas = [...new Set(estado.autoestudos.map((a) => a.semana))]
    .filter(Number.isFinite)
    .sort((a, b) => a - b)
    .map(String);
  if (!semanas.includes(estado.filtros.semana)) estado.filtros.semana = "";
  $("filtro-semana").replaceChildren(
    el("option", { value: "" }, "Todas"),
    ...semanas.map((semana) => el("option", { value: semana }, `Semana ${semana}`))
  );
  $("filtro-semana").value = estado.filtros.semana;
}

$("filtro-semana").addEventListener("change", (evento) => {
  estado.filtros.semana = evento.target.value;
  renderizarExportacao();
});
$("busca").addEventListener("input", () => renderizarExportacao());

function renderizarExportacao() {
  const filtradas = atividadesFiltradas();
  const total = estado.autoestudos.length;
  $("resumo-selecao").textContent =
    filtradas.length === total
      ? `Exportar os ${total} cards do módulo`
      : `Exportar ${filtradas.length} de ${total} cards`;
  for (const botao of $("acoes-exportar").children) botao.disabled = filtradas.length === 0;

  // Só monta a prévia quando aberta: são centenas de linhas.
  $("lista-atividades").replaceChildren(
    ...($("bloco-previa").open ? filtradas : []).map((a) =>
      el("li", {},
        el("span", { className: "titulo", title: a.titulo }, a.titulo || "Sem título"),
        el("span", { className: "lateral" }, `${a.tipo}, ${nomeDaSemana(a.semana).toLowerCase()}`))
    )
  );
}

$("bloco-previa").addEventListener("toggle", renderizarExportacao);

/** Download por <a download> temporário: dispensa a permissão "downloads". */
function baixarArquivo(nome, conteudo, mime) {
  const url = URL.createObjectURL(new Blob([conteudo], { type: mime }));
  el("a", { href: url, download: nome }).click();
  // O clique só AGENDA o download. Revogar na hora pode cancelá-lo.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Nome de arquivo com o rótulo da turma — exportações de módulos não se sobrescrevem. */
function nomeArquivo(extensao) {
  const turma = turmaAtual();
  const rotulo = (turma && turma.rotulo ? turma.rotulo : "adata").replace(/[^\w-]+/g, "-");
  return `adata-${rotulo}.${extensao}`;
}

const FORMATOS = {
  "botao-csv": ["csv", AdataExport.paraCSV, "text/csv"],
  "botao-markdown": ["md", AdataExport.paraMarkdown, "text/markdown"],
  "botao-json": ["json", AdataExport.paraJSON, "application/json"],
};
for (const [id, [extensao, gerar, mime]] of Object.entries(FORMATOS)) {
  $(id).addEventListener("click", () =>
    baixarArquivo(nomeArquivo(extensao), gerar(atividadesFiltradas()), mime)
  );
}

$("botao-copiar").addEventListener("click", async () => {
  const aviso = $("aviso-copiado");
  const original = "O mesmo conteúdo do Markdown";
  try {
    await navigator.clipboard.writeText(AdataExport.paraMarkdown(atividadesFiltradas()));
    aviso.textContent = "Copiado";
  } catch (erro) {
    aviso.textContent = "Não foi possível copiar";
    console.error("[Adata] Falha ao copiar:", erro);
  }
  setTimeout(() => (aviso.textContent = original), 1800);
});

$("botao-xlsx").addEventListener("click", () => {
  // O xlsx.js só formata; os números saem daqui, calculados pelos módulos
  // puros — a planilha reflete os dados REAIS (sem a simulação em curso,
  // que é hipótese, não registro).
  const turma = turmaAtual();
  const statusAluno = turma && turma.statusAluno;
  const freq = AdataNotas.calcularFrequencia(cardsDaTurma());

  const bytes = AdataXLSX.planilhaDeNotas(estado.enriquecidas, {
    turma: turma && turma.rotulo,
    mediaAteOMomento: AdataNotas.mediaAteOMomento(estado.avaliacoes),
    mediaAcumulada: AdataNotas.mediaAcumulada(estado.avaliacoes),
    mediaComFator:
      statusAluno && statusAluno.doneEvaluateResultFactor
        ? parseFloat(statusAluno.doneEvaluateResultFactor)
        : null,
    categorias: AdataNotas.desempenhoPorCategoria(estado.avaliacoes),
    frequencia: freq
      ? {
          presencaPct: Math.round(freq.percentualPresenca * 10) / 10,
          faltas: freq.faltas,
          limite: freq.limite,
          restantes: freq.restantes,
        }
      : null,
  });

  baixarArquivo(
    nomeArquivo("xlsx").replace("adata-", "adata-notas-"),
    bytes,
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );
});

/**
 * Ocultar em vez de excluir: a captura ativa varre todas as turmas a cada
 * carga da Adalove e traria de volta qualquer módulo apagado.
 */
function renderizarModulos() {
  const turmas = turmasOrdenadas(estado.capturas, estado.secoes);
  $("lista-modulos").replaceChildren(
    ...turmas.map(([uuid]) => {
      const caixa = el("input", {
        type: "checkbox",
        checked: !estado.preferencias.ocultas.includes(uuid),
        disabled: uuid === estado.turmaAtiva, // o módulo na tela não some
      });
      caixa.addEventListener("change", () => {
        const outras = estado.preferencias.ocultas.filter((o) => o !== uuid);
        estado.preferencias.ocultas = caixa.checked ? outras : [...outras, uuid];
        salvarPreferencias();
        montarSeletorTurma();
      });
      return el("label", {}, caixa, el("span", { className: "titulo" }, rotuloDaTurma(uuid)));
    })
  );
}

// Apagar pede um segundo clique no próprio botão, que desarma sozinho.
let apagarArmado = null;
$("botao-apagar").addEventListener("click", async () => {
  const botao = $("botao-apagar");
  if (!apagarArmado) {
    botao.textContent = "Clique de novo para apagar tudo, sem volta";
    apagarArmado = setTimeout(() => {
      apagarArmado = null;
      botao.textContent = "Apagar todos os dados";
    }, 4000);
    return;
  }
  const { versaoVista } = await chrome.storage.local.get({ versaoVista: null });
  await chrome.storage.local.clear();
  await chrome.storage.local.set({ versaoVista }); // não reexibir as novidades
  location.reload();
});

// ---------------------------------------------------------------------------
// Turma ativa
// ---------------------------------------------------------------------------

/**
 * Ordena as turmas capturadas da "mais atual" para a mais antiga.
 *
 * O critério é o `status` do catálogo /sections: o módulo em curso vem com
 * `"open"` e todos os anteriores com `"closed"`. Empate (ou catálogo ausente)
 * cai na data de início e, por último, na recência da captura.
 *
 * POR QUE NÃO PELA URL DA ABA: a Adalove é uma SPA cuja rota de turmas é
 * `/academic-life`, sem nenhum uuid — a turma é escolhida num seletor dentro
 * da página. E POR QUE NÃO PELA ORDEM DAS CAPTURAS: ao abrir a Vida
 * Acadêmica, a própria página busca o `userdata` das CINCO turmas de uma vez,
 * então "a última capturada" é só a última da lista, não a que está na tela.
 * Era exatamente esse o bug do popup abrir num módulo fechado.
 */
function turmasOrdenadas(capturas, secoes) {
  const peso = (uuid) => ((secoes[uuid] || {}).status === "open" ? 1 : 0);
  return Object.entries(capturas).sort(
    (a, b) =>
      peso(b[0]) - peso(a[0]) ||
      String((secoes[b[0]] || {}).data || "").localeCompare(String((secoes[a[0]] || {}).data || "")) ||
      (b[1].ultimaCaptura || 0) - (a[1].ultimaCaptura || 0)
  );
}

/** Turma a exibir ao abrir: a primeira visível da ordenação acima. */
function escolherTurma() {
  const uuids = turmasOrdenadas(estado.capturas, estado.secoes).map(([uuid]) => uuid);
  return uuids.find((uuid) => !estado.preferencias.ocultas.includes(uuid)) || uuids[0] || null;
}

function montarSeletorTurma() {
  const visiveis = turmasOrdenadas(estado.capturas, estado.secoes)
    .map(([uuid]) => uuid)
    .filter((uuid) => uuid === estado.turmaAtiva || !estado.preferencias.ocultas.includes(uuid));

  // Com um módulo só, um seletor de uma opção seria um controle inútil.
  $("seletor-turma").classList.toggle("oculto", visiveis.length < 2);
  $("turma-nome").classList.toggle("oculto", visiveis.length >= 2);
  $("turma-nome").textContent = turmaAtual() ? rotuloDaTurma(estado.turmaAtiva) : "Nenhum módulo capturado";
  $("seletor-turma").replaceChildren(
    ...visiveis.map((uuid) => el("option", { value: uuid }, rotuloDaTurma(uuid)))
  );
  $("seletor-turma").value = estado.turmaAtiva;
}

$("seletor-turma").addEventListener("change", (evento) => {
  estado.turmaAtiva = evento.target.value;
  renderizarTudo();
});

/**
 * Nome legível da turma. O histórico oficial vem primeiro por trazer o título
 * do módulo ("Módulo 03: ..."); o catálogo traz só o código ("GRAD IN03").
 * Um rótulo que é só o começo do uuid não informa nada.
 */
function rotuloDaTurma(uuid) {
  const oficial = ((estado.historico || {}).modulos || []).find((m) => m.sectionUuid === uuid);
  const rotulo =
    (oficial || {}).nome || (estado.secoes[uuid] || {}).rotulo || (estado.capturas[uuid] || {}).rotulo || "";
  return rotulo && !/^[0-9a-f]{8}$/i.test(rotulo) ? rotulo : "Módulo sem nome";
}

// ---------------------------------------------------------------------------
// Novidades da versão
// ---------------------------------------------------------------------------

/**
 * Aviso exibido uma única vez depois de cada atualização: a extensão se
 * atualiza sozinha e a interface muda sem explicação. Só entra o que muda o
 * que o aluno vê; detalhe técnico vai para o README.
 */
const NOVIDADES_DA_VERSAO = {
  "4.3.0": {
    titulo: "O Adata mudou de cara",
    itens: [
      ["Mais espaço, claro ou escuro", "A janela ficou maior. O tema se troca no botão do canto direito."],
      ["Aberto ao lado da Adalove", "O botão de painel deixa o Adata fixo enquanto você navega."],
      ["Estudos e Evolução", "Marque o que já fez, semana a semana, e compare sua nota entre os módulos."],
      ["Suas escolhas ficam salvas", "Simulação, meta e módulos ocultos continuam lá quando você volta."],
      ["Nota nova avisa uma vez só", "E as ponderadas que a Adalove apagou saem da média e do gráfico."],
    ],
  },
};

const VERSAO_ATUAL = chrome.runtime.getManifest().version;

/**
 * Trava de sessão: `carregar()` roda de novo a cada gravação do background (a
 * Adalove captura as cinco turmas por carregamento), e sem isto uma captura
 * chegando logo depois do clique em "Entendi" podia reabrir o painel — a
 * leitura do storage da segunda chamada acontecia antes da escrita da
 * primeira terminar.
 */
let novidadesJaTratadas = false;

/**
 * A versão é marcada como vista quando o painel aparece, não no clique: fechar
 * sem ler não o traz de volta. Em instalação nova só registramos em silêncio,
 * porque não há com o que comparar.
 */
async function mostrarNovidadesDaVersao() {
  if (novidadesJaTratadas) return;
  novidadesJaTratadas = true; // síncrono, antes de qualquer await

  const { versaoVista } = await chrome.storage.local.get({ versaoVista: null });
  if (versaoVista === VERSAO_ATUAL) return;
  const instalacaoNova = !versaoVista && Object.keys(estado.capturas).length === 0;
  await chrome.storage.local.set({ versaoVista: VERSAO_ATUAL });

  const novidades = NOVIDADES_DA_VERSAO[VERSAO_ATUAL];
  if (!novidades || instalacaoNova) return;
  $("novidades-versao-numero").textContent = `Versão ${VERSAO_ATUAL}`;
  $("novidades-versao-titulo").textContent = novidades.titulo;
  $("novidades-versao-itens").replaceChildren(
    ...novidades.itens.map(([titulo, texto]) => el("li", {}, el("strong", {}, titulo), el("p", {}, texto)))
  );
  $("painel-novidades-versao").classList.remove("oculto");
  $("botao-fechar-novidades").focus();
}

$("botao-fechar-novidades").addEventListener("click", () => {
  $("painel-novidades-versao").classList.add("oculto");
});

// ---------------------------------------------------------------------------
// Carga e render geral
// ---------------------------------------------------------------------------

function renderizarCarimbo() {
  const quando = (turmaAtual() || {}).ultimaCaptura;
  $("ultima-captura").textContent = quando
    ? "Atualizado em " + new Date(quando).toLocaleString("pt-BR", {
        day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
      })
    : "";
}

function renderizarTudo() {
  const cruas = cardsDaTurma();
  const turma = estado.turmaAtiva;
  const { preferencias } = estado;

  estado.autoestudos = AdataNormalize.normalizarAtividades(cruas);
  estado.avaliacoes = AdataNotas.normalizarAvaliacoes(cruas);
  estado.enriquecidas = AdataNotas.juntarComInstrucoes(
    estado.avaliacoes,
    estado.autoestudos,
    AdataNormalize.chaveJuncao
  );
  estado.simulacao = AdataNotas.restaurarSimulacao(preferencias.simulacoes[turma], estado.avaliacoes);
  $("meta-nota").value = String(preferencias.metas[turma] ?? 7);
  $("faixa-participacao").value = preferencias.participacao[turma] ?? "B";

  montarSeletorTurma();
  renderizarCarimbo();
  renderizarNovidades();
  renderizarFrequencia();
  renderizarPendencias();
  renderizarAvaliacoes();
  renderizarSimulacao();
  renderizarEstudos();
  renderizarHistorico();
  renderizarEixos();
  renderizarGrafico();
  montarFiltros();
  renderizarExportacao();
  renderizarModulos();
  trocarAba(abaAtiva);
}

/**
 * Autodiagnóstico. Dois problemas que o aluno não consegue distinguir
 * sozinho ("a extensão não puxa nada"):
 *   1. Worker de versão ANTIGA ainda rodando após atualizar os arquivos sem
 *      recarregar a extensão — grava no formato velho, popup lê o novo.
 *   2. Worker novo de pé, mas nenhuma captura ainda (falta navegar na
 *      Adalove).
 * O ping ao worker + a detecção de chaves do formato antigo separam os dois
 * casos e dizem exatamente o que fazer.
 */
async function diagnosticar() {
  const saida = $("diagnostico");
  // Chaves do formato antigo = um worker antigo escreveu depois da atualização
  // dos arquivos (o atual as removeria na migração).
  const legado = await chrome.storage.local.get(["autoestudos", "notas"]);
  const temLegado = Object.values(legado).some((v) => Object.keys(v || {}).length > 0);
  const pong = await new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "ADATA_PING" }, (resposta) => {
      void chrome.runtime.lastError;
      resolve(resposta || null);
    });
  });

  const desatualizada = !pong || !pong.ok || temLegado;
  saida.classList.toggle("alerta", desatualizada);
  saida.textContent = desatualizada
    ? "Recarregue o Adata em chrome://extensions e depois a página da Adalove."
    : `Versão ${pong.versao}`;
}

/** Retrato do que aparece na tela, para saber se uma captura mudou algo. */
let retratoAnterior = null;

async function carregar() {
  const dados = await chrome.storage.local.get({
    capturas: {},
    secoes: {},
    historico: null,
    novidades: [],
    preferencias: {},
  });
  estado.capturas = dados.capturas;
  estado.secoes = dados.secoes;
  estado.historico = dados.historico;

  // Preferências só na abertura: depois disso a cópia em memória é a mais
  // nova, e reler o storage poderia desfazer um clique ainda sendo gravado.
  if (retratoAnterior === null) {
    estado.preferencias = { ...structuredClone(PREFERENCIAS_PADRAO), ...dados.preferencias };
  }

  // A turma é decidida uma vez por abertura e só muda se o aluno escolher.
  // Sem essa trava, cada captura refazia a escolha e a tela pulava de módulo.
  if (!turmaAtual()) estado.turmaAtiva = escolherTurma();
  receberNovidades(dados.novidades);

  // A Adalove regrava todas as turmas a cada carga, quase sempre iguais.
  // Redesenhar só quando algo mudou preserva rolagem, foco e listas abertas.
  const retrato = JSON.stringify([
    (turmaAtual() || {}).atividades,
    Object.keys(dados.capturas),
    dados.secoes,
    dados.historico,
    estado.novidades,
  ]);
  if (retrato === retratoAnterior) {
    renderizarCarimbo();
    return;
  }
  retratoAnterior = retrato;
  renderizarTudo();
  mostrarNovidadesDaVersao();
}

chrome.storage.onChanged.addListener((mudancas, area) => {
  if (area === "local" && (mudancas.capturas || mudancas.secoes || mudancas.historico)) carregar();

  // Popup e painel lateral podem estar abertos juntos. Quem está sem foco
  // adota o que o outro gravou; quem tem foco é o autor e já está em dia.
  if (area === "local" && mudancas.preferencias && mudancas.preferencias.newValue && !document.hasFocus()) {
    estado.preferencias = { ...structuredClone(PREFERENCIAS_PADRAO), ...mudancas.preferencias.newValue };
    renderizarTudo();
  }
});

carregar();
diagnosticar();
prepararPainelLateral();
