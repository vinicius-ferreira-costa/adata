/**
 * popup.js — lógica da interface.
 *
 * Lê chrome.storage.local (preenchido pelo background), normaliza via os
 * módulos puros (AdataNormalize / AdataNotas / AdataExport, carregados como
 * <script> antes deste arquivo) e renderiza as três abas.
 *
 * TURMA ATIVA (v4.2): a turma é descoberta pelo `status` do catálogo
 * /sections — o módulo em curso é o único com `"open"`. Nem a URL da aba nem
 * a ordem das capturas servem: a rota da Adalove é `/academic-life` (sem uuid
 * nenhum) e a própria página busca o userdata de todas as turmas a cada
 * carregamento. O seletor do cabeçalho virou saída de emergência, escondido
 * quando só há um módulo capturado.
 *
 * Downloads são feitos com Blob + URL.createObjectURL + <a download>
 * temporário: dispensa a permissão "downloads" no manifest, o que reduz o
 * atrito na revisão da Chrome Web Store e a superfície de permissões.
 */

"use strict";

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------

const estado = {
  capturas: {},         // storage cru: { [sectionUuid]: { rotulo, atividades, statusAluno, ultimaCaptura } }
  secoes: {},           // catálogo /sections: uuid → { rotulo, status, data }
  novidades: [],        // notas novas mostradas NESTA abertura do popup
  turmaAtiva: null,     // sectionUuid em exibição; decidido uma vez por abertura
  autoestudos: [],      // cards normalizados da turma ativa (AdataNormalize)
  avaliacoes: [],       // avaliações normalizadas da turma ativa (AdataNotas)
  enriquecidas: [],     // avaliações + link/descrição/eixo do card de instrução
  simulacao: {},        // uuid → nota hipotética digitada pelo aluno
};

const $ = (id) => document.getElementById(id);

/** Dados crus (brutos) da turma ativa; base de tudo que as abas mostram. */
function turmaAtual() {
  return estado.capturas[estado.turmaAtiva] || null;
}

/** Cards brutos da turma ativa. */
function cardsDaTurma() {
  const turma = turmaAtual();
  return turma ? Object.values(turma.atividades || {}) : [];
}

/**
 * Nomes de exibição das categorias. A API classifica por `type`; a Adalove e a
 * ficha do aluno usam outro vocabulário para as MESMAS coisas, e é o
 * vocabulário do aluno que deve aparecer na tela.
 */
const NOME_CATEGORIA = {
  Ponderada: "Autoestudos",
  Artefato: "Projeto",
  Prova: "Prova",
  Outros: "Outros",
};

function formatarMedia(valor, casas = 2) {
  return valor === null || valor === undefined
    ? "—"
    : valor.toFixed(casas).replace(".", ",");
}

/** Check-ins por dia de aula — aparece no texto explicativo da presença. */
const CHECKINS_POR_DIA = 3;

/** "3 dias", "1 dia" — plural sem gambiarra de "(s)" na interface. */
function plural(quantidade, singular, pluralPalavra) {
  return `${quantidade} ${quantidade === 1 ? singular : pluralPalavra}`;
}

// ---------------------------------------------------------------------------
// Abas
// ---------------------------------------------------------------------------

const ABAS = ["resumo", "notas", "exportar"];

function trocarAba(alvo) {
  for (const nome of ABAS) {
    const ehAtiva = nome === alvo;
    const botao = $(`aba-${nome}`);
    botao.classList.toggle("ativa", ehAtiva);
    botao.setAttribute("aria-selected", String(ehAtiva));
    $(`painel-${nome}`).classList.toggle("oculto", !ehAtiva);
  }
  // Cada aba rola do topo: manter a posição da aba anterior desorienta.
  document.querySelector(".conteudo").scrollTop = 0;
}

for (const nome of ABAS) {
  $(`aba-${nome}`).addEventListener("click", () => trocarAba(nome));
}

// ---------------------------------------------------------------------------
// Aba Resumo
// ---------------------------------------------------------------------------

function renderizarNovidades() {
  const cartao = $("cartao-novidades");
  const lista = $("lista-novidades");
  lista.innerHTML = "";

  // Todas as turmas (a atual primeiro) e sem corte: como o aviso aparece uma
  // única vez, esconder uma nota seria perdê-la. Lista longa rola (popup.css).
  const daqui = (n) => n.turmaUuid === estado.turmaAtiva;
  const novidades = [
    ...estado.novidades.filter(daqui),
    ...estado.novidades.filter((n) => !daqui(n)),
  ];

  cartao.classList.toggle("oculto", novidades.length === 0);
  if (novidades.length === 0) return;

  for (const novidade of novidades) {
    const item = document.createElement("li");

    const titulo = document.createElement("span");
    titulo.className = "titulo-novidade";
    titulo.textContent = novidade.titulo || "(sem título)";
    titulo.title = novidade.titulo || "";
    if (!daqui(novidade)) {
      titulo.textContent += ` · ${rotuloDaTurma(novidade.turmaUuid)}`;
      titulo.title = titulo.textContent;
    }

    const nota = document.createElement("span");
    nota.className = "nota-novidade";
    nota.textContent = formatarMedia(novidade.nota, 1);

    item.append(titulo, nota);
    lista.appendChild(item);
  }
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
  const cartao = $("cartao-nota");
  // A faixa acompanha a simulação: é o ponto de digitar uma nota hipotética.
  const simuladas = avaliacoesComSimulacao();
  const faixa = AdataNotas.faixaDaNota(simuladas);

  cartao.classList.toggle("oculto", !faixa);
  if (!faixa) return;

  const fechada = faixa.pesoRestante <= 0;
  $("nota-faixa").textContent = fechada
    ? formatarMedia(faixa.pessimista)
    : `${formatarMedia(faixa.pessimista)} – ${formatarMedia(faixa.otimista)}`;

  // Barra 0–10: trecho sólido = garantido, trecho listrado = ainda em jogo.
  $("faixa-garantida").style.width = `${(faixa.pessimista / 10) * 100}%`;
  $("faixa-em-jogo").style.width = `${((faixa.otimista - faixa.pessimista) / 10) * 100}%`;

  $("nota-detalhe").textContent = fechada
    ? "Módulo fechado: todas as avaliações já têm nota."
    : `${Math.round(faixa.percentualDefinido)}% da nota definida · ` +
      `${formatarMedia(faixa.pontosEmJogo, 1)} pontos ainda em jogo`;

  $("nota-atual").textContent = formatarMedia(faixa.atual);

  // Status oficial da Adalove (studentStatus), quando capturado.
  const statusAluno = (turmaAtual() || {}).statusAluno;
  $("nota-status").textContent =
    statusAluno && statusAluno.studentStatus ? String(statusAluno.studentStatus) : "";
}

function renderizarFrequencia() {
  const cartao = $("cartao-frequencia");
  const freq = AdataNotas.calcularFrequencia(cardsDaTurma());

  cartao.classList.toggle("oculto", !freq);
  if (!freq) return;

  // Nível de risco pela fração da MARGEM já consumida, não pela presença
  // absoluta: 95% de presença parece confortável, mas com limite de 20% pode
  // ser três quartos da margem já gastos.
  const nivel =
    freq.estourou || freq.margemUsada >= 0.8 ? "risco" : freq.margemUsada >= 0.5 ? "alerta" : "ok";

  // A frase é o cartão inteiro em uma linha. Tudo abaixo dela é detalhe de
  // quem quiser conferir a conta.
  const frase = $("freq-frase");
  frase.className = `frase-destaque ${nivel}`;
  frase.textContent = freq.estourou
    ? `Você passou do limite: ${plural(freq.faltas, "falta", "faltas")} de ${freq.limite} permitidas`
    : freq.restantes === 0
      ? "Você está no limite — não pode perder mais nenhum check-in"
      : `Você ainda pode perder ${plural(freq.restantes, "check-in", "check-ins")}`;

  const barra = $("freq-barra");
  barra.style.width = `${Math.round(freq.margemUsada * 100)}%`;
  barra.className = `barra-preenchida ${nivel}`;

  // 8,3 dias, não 8: arredondar para baixo esconderia um terço de dia de
  // margem, e é justamente em dias que o aluno pensa.
  $("freq-equivale").textContent = freq.estourou
    ? ""
    : `Isso equivale a ${formatarMedia(freq.diasRestantes, 1)} dias ` +
      `(1 dia = ${CHECKINS_POR_DIA} check-ins)`;
  $("freq-peso").textContent =
    `Cada check-in vale ${formatarMedia(freq.valorCheckin, 2)}% da presença`;

  $("freq-faltas").textContent = String(freq.faltas);
  $("freq-limite").textContent = String(freq.limite);

  const aviso = $("freq-aviso");
  if (freq.estourou) {
    aviso.textContent = "O limite do módulo é 20% de faltas.";
  } else if (freq.margemUsada >= 0.8) {
    aviso.textContent = "Atenção: sua margem de faltas está quase no fim.";
  } else if (freq.margemUsada >= 0.5) {
    aviso.textContent = `Você já usou ${Math.round(freq.margemUsada * 100)}% da margem de faltas.`;
  } else {
    aviso.textContent = "";
  }
  aviso.className = `aviso ${nivel}` + (aviso.textContent === "" ? " oculto" : "");
}

/** Linha com rótulo, barra proporcional e valor — usada por composição e eixos. */
function linhaComBarra(nome, subtitulo, fracao, valorTexto, temValor) {
  const item = document.createElement("li");

  const rotulo = document.createElement("span");
  rotulo.className = "nome-linha";
  rotulo.textContent = nome;
  rotulo.title = nome;
  if (subtitulo) {
    const pequeno = document.createElement("small");
    pequeno.textContent = subtitulo;
    rotulo.appendChild(pequeno);
  }

  const trilho = document.createElement("div");
  trilho.className = "trilho";
  const preenchido = document.createElement("div");
  preenchido.style.width = `${Math.max(0, Math.min(100, fracao * 100))}%`;
  trilho.appendChild(preenchido);

  const valor = document.createElement("span");
  valor.className = `valor-linha${temValor ? "" : " vazio-valor"}`;
  valor.textContent = valorTexto;

  item.append(rotulo, trilho, valor);
  return item;
}

function renderizarComposicao() {
  const composicao = AdataNotas.composicaoDaNota(avaliacoesComSimulacao());
  const cartao = $("cartao-composicao");
  const lista = $("lista-composicao");
  lista.innerHTML = "";

  cartao.classList.toggle("oculto", composicao.length === 0);
  if (composicao.length === 0) return;

  for (const parte of composicao) {
    const nome = NOME_CATEGORIA[parte.categoria] || parte.categoria;
    const temNota = parte.media !== null;
    // A barra mostra a NOTA (0–10), não o peso: o peso já está no subtítulo, e
    // comparar desempenho entre categorias é a pergunta real.
    lista.appendChild(
      linhaComBarra(
        nome,
        `${Math.round(parte.percentual)}% da nota · ${parte.lancadas}/${parte.total}`,
        temNota ? parte.media / 10 : 0,
        temNota ? formatarMedia(parte.media, 1) : "—",
        temNota
      )
    );
  }
}

function renderizarEixos() {
  const eixos = AdataNotas.desempenhoPorEixo(estado.enriquecidas);
  const cartao = $("cartao-eixos");
  const lista = $("lista-eixos");
  lista.innerHTML = "";

  // Com um eixo só não há comparação a fazer — o cartão viraria decoração.
  cartao.classList.toggle("oculto", eixos.length < 2);
  if (eixos.length < 2) return;

  for (const eixo of eixos) {
    lista.appendChild(
      linhaComBarra(
        eixo.eixo,
        plural(eixo.quantidade, "nota", "notas"),
        eixo.media / 10,
        formatarMedia(eixo.media, 1),
        true
      )
    );
  }
}

function renderizarPendencias() {
  const pendentes = AdataNotas.pendentes(estado.enriquecidas);
  const cartao = $("cartao-pendencias");
  const lista = $("lista-pendencias");
  lista.innerHTML = "";

  cartao.classList.toggle("oculto", pendentes.length === 0);
  if (pendentes.length === 0) return;

  $("contador-pendencias").textContent = String(pendentes.length);

  // As cinco primeiras da ordem do módulo: a lista completa é a aba Notas.
  for (const avaliacao of pendentes.slice(0, 5)) {
    const item = document.createElement("li");

    const semana = document.createElement("span");
    semana.className = "badge";
    semana.textContent = Number.isFinite(avaliacao.semana) ? `S${avaliacao.semana}` : "S?";

    const titulo = document.createElement("span");
    titulo.className = "item-titulo";
    titulo.textContent = avaliacao.titulo || "(sem título)";
    titulo.title = avaliacao.titulo || "";

    const peso = document.createElement("span");
    peso.className = "badge";
    peso.textContent = `peso ${avaliacao.peso}`;

    item.append(semana, titulo, peso);
    lista.appendChild(item);
  }

  if (pendentes.length > 5) {
    const resto = document.createElement("li");
    resto.className = "sutil";
    resto.textContent = `+ ${pendentes.length - 5} na aba Notas`;
    lista.appendChild(resto);
  }
}

// ---------------------------------------------------------------------------
// Aba Notas
// ---------------------------------------------------------------------------

/** Avaliações com as notas hipotéticas aplicadas, sem mutar as originais. */
function avaliacoesComSimulacao() {
  return estado.avaliacoes.map((a) =>
    Object.prototype.hasOwnProperty.call(estado.simulacao, a.uuid)
      ? { ...a, nota: estado.simulacao[a.uuid] }
      : a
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
  // A acumulada é o número que RESPONDE a simulação: ela pondera sobre o peso
  // total do módulo, então sobe conforme o aluno preenche as notas que faltam
  // e converge para a nota final. Sem ela na tela, simular mudava a "nota
  // atual" mas não dizia em quanto o módulo ia fechar.
  const acumulada = AdataNotas.mediaAcumulada(simuladas);

  $("media-momento").textContent = formatarMedia(atual);
  $("media-acumulada").textContent = formatarMedia(acumulada);

  // A participação incide sobre a NOTA ATUAL, não sobre a acumulada.
  // Aplicá-la sobre a acumulada produzia números sem sentido no meio do módulo
  // (3,57 "com participação" em quem estava com 8,50).
  $("media-participacao").textContent = formatarMedia(
    AdataNotas.aplicarParticipacao(atual, $("faixa-participacao").value)
  );

  // Com simulação em curso, o valor REAL fica embaixo de cada métrica: é o que
  // deixa medir o efeito da hipótese ("5,05 → 9,19") sem ter que limpar tudo
  // para lembrar de onde partiu. As TRÊS métricas ganham a linha, mesmo a de
  // participação — se só duas tivessem, os números grandes desalinhariam.
  const simulando = Object.keys(estado.simulacao).length > 0;
  const atualReal = AdataNotas.mediaAteOMomento(estado.avaliacoes);
  const mostrarAntes = (idCampo, valorReal) => {
    const campo = $(idCampo);
    campo.textContent = `real ${formatarMedia(valorReal)}`;
    campo.classList.toggle("oculto", !simulando);
  };
  mostrarAntes("antes-momento", atualReal);
  mostrarAntes("antes-acumulada", AdataNotas.mediaAcumulada(estado.avaliacoes));
  mostrarAntes(
    "antes-participacao",
    AdataNotas.aplicarParticipacao(atualReal, $("faixa-participacao").value)
  );

  $("botao-limpar-simulacao").classList.toggle("oculto", !simulando);
}

function renderizarMeta() {
  const cartao = $("cartao-meta");
  const meta = parseFloat($("meta-nota").value);
  const resultado = AdataNotas.mediaNecessariaNoRestante(avaliacoesComSimulacao(), meta);

  cartao.classList.toggle("oculto", !resultado);
  if (!resultado) return;

  const saida = $("meta-resultado");
  saida.classList.remove("impossivel", "garantido");

  if (resultado.garantida) {
    saida.textContent = "Já garantido — mesmo zerando o resto você fecha nessa média.";
    saida.classList.add("garantido");
  } else if (!resultado.possivel) {
    saida.textContent = `Precisaria de ${formatarMedia(resultado.necessaria)} no que falta — fora de alcance.`;
    saida.classList.add("impossivel");
  } else {
    saida.textContent = `Precisa de média ${formatarMedia(resultado.necessaria)} em tudo que ainda falta.`;
  }
}

function renderizarAvaliacoes() {
  const lista = $("lista-avaliacoes");
  lista.innerHTML = "";

  // normalizarAvaliacoes já devolve ordenado por semana — a lista aparece na
  // ordem do módulo, sem o aluno ter que caçar a atividade certa.
  for (const avaliacao of estado.enriquecidas) {
    const item = document.createElement("li");

    const badgeSemana = document.createElement("span");
    badgeSemana.className = "badge";
    badgeSemana.textContent = Number.isFinite(avaliacao.semana) ? `S${avaliacao.semana}` : "S?";

    const titulo = document.createElement("span");
    titulo.className = "item-titulo";
    titulo.textContent = avaliacao.titulo || "(sem título)";
    // A descrição casada vai no tooltip: enunciado à mão sem inchar a lista.
    titulo.title =
      `${avaliacao.titulo} — ${avaliacao.eixo || "?"} · ` +
      `${NOME_CATEGORIA[avaliacao.categoria] || avaliacao.categoria}, peso ${avaliacao.peso}` +
      (avaliacao.descricao ? `\n\n${avaliacao.descricao.slice(0, 400)}` : "");

    const badgePeso = document.createElement("span");
    badgePeso.className = "badge";
    badgePeso.textContent = `peso ${avaliacao.peso}`;

    item.append(badgeSemana, titulo, badgePeso);
    // Sem link clicável aqui de propósito: o único URL que a API expõe
    // (basicActivityURL) aponta para o MATERIAL do autoestudo no site do
    // Inteli, não para o card da ponderada — o card é rota interna da SPA
    // sem URL pública. O material continua disponível nas exportações.

    // Campo editável: valor real quando existe, vazio quando não lançada.
    // Editar cria uma entrada em estado.simulacao (nunca muta a avaliação).
    const campoNota = document.createElement("input");
    campoNota.type = "text";
    campoNota.inputMode = "decimal";
    campoNota.maxLength = 4; // "10," é o maior texto válido no meio da digitação
    campoNota.className = "item-nota";
    campoNota.placeholder = avaliacao.nota === null ? "—" : "";
    campoNota.title = "Digite uma nota hipotética para simular";
    const simulada = Object.prototype.hasOwnProperty.call(estado.simulacao, avaliacao.uuid);
    const notaExibida = simulada ? estado.simulacao[avaliacao.uuid] : avaliacao.nota;
    campoNota.value = notaExibida === null ? "" : String(notaExibida).replace(".", ",");
    campoNota.classList.toggle("nota-simulada", simulada);

    campoNota.addEventListener("input", () => {
      const valor = lerNotaDoCampo(campoNota);
      if (valor !== null) {
        estado.simulacao[avaliacao.uuid] = valor;
      } else {
        delete estado.simulacao[avaliacao.uuid]; // campo esvaziado = desfaz
      }
      campoNota.classList.toggle(
        "nota-simulada",
        Object.prototype.hasOwnProperty.call(estado.simulacao, avaliacao.uuid)
      );
      // A simulação é global: muda média, meta, faixa da nota e composição.
      renderizarMedias();
      renderizarMeta();
      renderizarFaixaDaNota();
      renderizarComposicao();
    });

    item.appendChild(campoNota);
    lista.appendChild(item);
  }

  $("vazio-notas").classList.toggle("oculto", estado.avaliacoes.length > 0);
}

// --- Gráfico de evolução -----------------------------------------------------

const SVG_NS = "http://www.w3.org/2000/svg";

function elementoSVG(tag, atributos) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [nome, valor] of Object.entries(atributos)) el.setAttribute(nome, String(valor));
  return el;
}

/**
 * Gráfico combinado, em SVG puro (sem lib — vanilla por requisito do
 * projeto e para não inchar a extensão):
 *   - BARRAS com gradiente: média ponderada das notas lançadas NAQUELA
 *     semana ("como foi a semana");
 *   - LINHA com pontos: média acumulada até cada semana ("como a média
 *     caminhou").
 *
 * Escala Y fixa 0–10: a régua de notas é essa; escala automática esconderia
 * a distância real até a média mínima. Eixo X categórico (slots com o mesmo
 * espaçamento, não proporcional ao nº da semana): barras precisam de
 * largura constante para ficarem legíveis.
 */
function renderizarGrafico() {
  const acumulada = AdataNotas.evolucaoPorSemana(estado.avaliacoes);
  const daSemana = AdataNotas.mediasDaSemana(estado.avaliacoes);
  const bloco = $("bloco-grafico");
  // Com menos de 2 semanas não há evolução a mostrar; escondemos o bloco.
  bloco.classList.toggle("oculto", acumulada.length < 2);
  const caixa = $("grafico-evolucao");
  caixa.innerHTML = "";
  if (acumulada.length < 2) return;

  const LARGURA = 348;
  const ALTURA = 140;
  const MARGEM = { esquerda: 24, direita: 6, topo: 14, base: 16 };
  const larguraUtil = LARGURA - MARGEM.esquerda - MARGEM.direita;
  const alturaUtil = ALTURA - MARGEM.topo - MARGEM.base;

  // Slots categóricos: semana i ocupa o i-ésimo slot.
  const slot = larguraUtil / daSemana.length;
  const larguraBarra = Math.min(26, slot * 0.55);
  const xCentro = (indice) => MARGEM.esquerda + slot * indice + slot / 2;
  const y = (media) => MARGEM.topo + (1 - media / 10) * alturaUtil;

  const svg = elementoSVG("svg", { viewBox: `0 0 ${LARGURA} ${ALTURA}`, role: "img" });

  // Gradiente das barras (stop-color herda o accent via CSS custom property).
  const defs = document.createElementNS(SVG_NS, "defs");
  const gradiente = elementoSVG("linearGradient", { id: "adata-grad", x1: 0, y1: 0, x2: 0, y2: 1 });
  gradiente.append(
    elementoSVG("stop", { offset: "0%", class: "grad-topo" }),
    elementoSVG("stop", { offset: "100%", class: "grad-base" })
  );
  defs.appendChild(gradiente);
  svg.appendChild(defs);

  // Grade horizontal discreta com rótulos (0, 5, 10) — menos linhas que a
  // versão anterior, que empilhava cinco níveis num gráfico de 140px.
  for (const nivel of [0, 5, 10]) {
    svg.appendChild(
      elementoSVG("line", {
        class: "grade",
        x1: MARGEM.esquerda, y1: y(nivel),
        x2: LARGURA - MARGEM.direita, y2: y(nivel),
      })
    );
    const rotulo = elementoSVG("text", { class: "rotulo", x: 2, y: y(nivel) + 3 });
    rotulo.textContent = String(nivel);
    svg.appendChild(rotulo);
  }

  // Barras: média da semana, topo arredondado. Os rótulos de valor são
  // guardados e desenhados DEPOIS da linha — SVG pinta na ordem do DOM, e
  // desenhá-los agora deixaria a linha da acumulada por cima, escondendo
  // valores que caem perto dela.
  const rotulosDeValor = [];
  daSemana.forEach((ponto, indice) => {
    const barra = elementoSVG("rect", {
      class: "barra-grafico",
      x: xCentro(indice) - larguraBarra / 2,
      y: y(ponto.media),
      width: larguraBarra,
      height: Math.max(2, y(0) - y(ponto.media)),
      rx: 4,
    });
    const dica = document.createElementNS(SVG_NS, "title");
    dica.textContent = `Semana ${ponto.semana} — média da semana: ${formatarMedia(ponto.media)}`;
    barra.appendChild(dica);
    svg.appendChild(barra);

    const valor = elementoSVG("text", {
      class: "rotulo valor-barra",
      x: xCentro(indice),
      y: y(ponto.media) - 5,
      "text-anchor": "middle",
    });
    valor.textContent = ponto.media.toFixed(1).replace(".", ",");
    rotulosDeValor.push(valor);

    const semana = elementoSVG("text", {
      class: "rotulo",
      x: xCentro(indice),
      y: ALTURA - 3,
      "text-anchor": "middle",
    });
    semana.textContent = `S${ponto.semana}`;
    svg.appendChild(semana);
  });

  // Linha da acumulada por cima das barras, com pontos destacados.
  svg.appendChild(
    elementoSVG("polyline", {
      class: "linha",
      points: acumulada.map((p, i) => `${xCentro(i)},${y(p.media)}`).join(" "),
    })
  );
  acumulada.forEach((ponto, indice) => {
    const circulo = elementoSVG("circle", {
      class: "ponto",
      cx: xCentro(indice),
      cy: y(ponto.media),
      r: 3.5,
    });
    const dica = document.createElementNS(SVG_NS, "title");
    dica.textContent = `Semana ${ponto.semana} — média acumulada: ${formatarMedia(ponto.media)}`;
    circulo.appendChild(dica);
    svg.appendChild(circulo);
  });

  // Rótulos de valor por último: ficam acima de tudo, e o halo (stroke da
  // cor do cartão, via CSS paint-order) garante leitura mesmo cruzando a linha.
  for (const rotulo of rotulosDeValor) svg.appendChild(rotulo);

  caixa.appendChild(svg);

  // Legenda em HTML (mais nítida que texto SVG em popup pequeno).
  const legenda = document.createElement("div");
  legenda.className = "legenda-grafico";
  legenda.innerHTML =
    '<span><i class="amostra-barra"></i>média da semana</span>' +
    '<span><i class="amostra-linha"></i>média acumulada</span>';
  caixa.appendChild(legenda);
}

$("faixa-participacao").addEventListener("change", renderizarMedias);
$("meta-nota").addEventListener("change", renderizarMeta);

$("botao-limpar-simulacao").addEventListener("click", () => {
  estado.simulacao = {};
  renderizarAvaliacoes();
  renderizarMedias();
  renderizarMeta();
  renderizarFaixaDaNota();
  renderizarComposicao();
});

// ---------------------------------------------------------------------------
// Aba Exportar
// ---------------------------------------------------------------------------

function valoresMarcados(idContainer) {
  return [...document.querySelectorAll(`#${idContainer} input:checked`)].map((c) => c.value);
}

/** Aplica busca + filtros de eixo, tipo e semana sobre os cards da turma. */
function atividadesFiltradas() {
  const eixos = new Set(valoresMarcados("filtro-eixos"));
  const tipos = new Set(valoresMarcados("filtro-tipos"));
  const semana = $("filtro-semana").value;
  const termo = $("busca").value.trim().toLowerCase();

  return estado.autoestudos.filter((a) => {
    if (!eixos.has(a.eixo)) return false;
    if (!tipos.has(a.tipo)) return false;
    if (semana !== "" && String(a.semana) !== semana) return false;
    if (termo && !(a.titulo.toLowerCase().includes(termo) || a.descricao.toLowerCase().includes(termo))) {
      return false;
    }
    return true;
  });
}

/** Gera checkboxes (todos marcados) num container; qualquer mudança re-renderiza. */
function montarCheckboxes(idContainer, opcoes) {
  const caixa = $(idContainer);
  caixa.innerHTML = "";
  for (const valor of opcoes) {
    const rotulo = document.createElement("label");
    const caixinha = document.createElement("input");
    caixinha.type = "checkbox";
    caixinha.value = valor;
    caixinha.checked = true; // todos marcados por padrão = exporta tudo
    caixinha.addEventListener("change", renderizarExportacao);
    rotulo.append(caixinha, document.createTextNode(valor));
    caixa.appendChild(rotulo);
  }
}

function montarFiltros() {
  // "Orientação" entra junto dos cinco eixos: é o balde dos cards sem
  // axisCaption (sprint review, workshops, encontros com a orientadora).
  montarCheckboxes("filtro-eixos", [...AdataNormalize.EIXOS_VALIDOS, AdataNormalize.EIXO_SEM_EIXO]);
  // Só os tipos presentes na turma — checkbox de tipo inexistente é ruído.
  const tiposPresentes = AdataNormalize.TIPOS_CARD.filter((t) =>
    estado.autoestudos.some((a) => a.tipo === t)
  );
  montarCheckboxes("filtro-tipos", tiposPresentes.length ? tiposPresentes : AdataNormalize.TIPOS_CARD);

  const seletor = $("filtro-semana");
  const semanas = [...new Set(estado.autoestudos.map((a) => a.semana))]
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  seletor.innerHTML = '<option value="">Todas</option>';
  for (const semana of semanas) {
    const opcao = document.createElement("option");
    opcao.value = String(semana);
    opcao.textContent = `Semana ${semana}`;
    seletor.appendChild(opcao);
  }
}

$("filtro-semana").addEventListener("change", () => renderizarExportacao());
$("busca").addEventListener("input", () => renderizarExportacao());

/**
 * A lista de cards deixou de ser o conteúdo principal da aba: a v4.0 despejava
 * ~275 linhas no popup só para o aluno clicar em "CSV". Agora ela é uma prévia
 * recolhida, montada SOB DEMANDA — sem custo de DOM quando ninguém abre.
 */
function renderizarExportacao() {
  const filtradas = atividadesFiltradas();
  const total = estado.autoestudos.length;

  $("resumo-selecao").textContent =
    total === 0
      ? ""
      : filtradas.length === total
        ? `Exportando todos os ${total} cards do módulo.`
        : `Exportando ${filtradas.length} de ${total} cards.`;

  $("vazio-exportar").classList.toggle("oculto", total > 0);
  $("bloco-previa").classList.toggle("oculto", total === 0);
  document.querySelector(".acoes-grade").classList.toggle("oculto", total === 0);

  // Só monta a lista se a prévia estiver aberta.
  const previa = $("bloco-previa");
  const lista = $("lista-atividades");
  if (!previa.open) {
    lista.innerHTML = "";
    return;
  }

  lista.innerHTML = "";
  for (const atividade of filtradas) {
    const item = document.createElement("li");

    const badgeSemana = document.createElement("span");
    badgeSemana.className = "badge";
    badgeSemana.textContent = Number.isFinite(atividade.semana) ? `S${atividade.semana}` : "S?";

    const titulo = document.createElement("span");
    titulo.className = "item-titulo";
    titulo.textContent = atividade.titulo || "(sem título)";
    titulo.title = `${atividade.titulo}\n${atividade.tipo} · ${atividade.eixo}`;

    const badgeTipo = document.createElement("span");
    badgeTipo.className = "badge";
    badgeTipo.textContent = atividade.tipo;

    item.append(badgeSemana, titulo, badgeTipo);
    lista.appendChild(item);
  }
}

$("bloco-previa").addEventListener("toggle", () => renderizarExportacao());

/**
 * Download sem a permissão "downloads": cria um Blob, um object URL e um
 * <a download> temporário. O revokeObjectURL evita vazar memória a cada
 * exportação.
 */
function baixarArquivo(nome, conteudo, mime) {
  const blob = new Blob([conteudo], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = nome;
  link.click();
  URL.revokeObjectURL(url);
}

/** Nome de arquivo com o rótulo da turma — exportações de módulos não se sobrescrevem. */
function nomeArquivo(extensao) {
  const turma = turmaAtual();
  const rotulo = (turma && turma.rotulo ? turma.rotulo : "adata").replace(/[^\w-]+/g, "-");
  return `adata-${rotulo}.${extensao}`;
}

$("botao-csv").addEventListener("click", () => {
  baixarArquivo(nomeArquivo("csv"), AdataExport.paraCSV(atividadesFiltradas()), "text/csv");
});

$("botao-markdown").addEventListener("click", () => {
  baixarArquivo(nomeArquivo("md"), AdataExport.paraMarkdown(atividadesFiltradas()), "text/markdown");
});

$("botao-json").addEventListener("click", () => {
  baixarArquivo(nomeArquivo("json"), AdataExport.paraJSON(atividadesFiltradas()), "application/json");
});

$("botao-copiar").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(AdataExport.paraMarkdown(atividadesFiltradas()));
    const aviso = $("aviso-copiado");
    aviso.classList.remove("oculto");
    setTimeout(() => aviso.classList.add("oculto"), 1800);
  } catch (erro) {
    console.error("[Adata] Falha ao copiar:", erro);
  }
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

/** Turma a exibir ao abrir o popup: a primeira da ordenação acima. */
function escolherTurma(capturas, secoes) {
  const ordenadas = turmasOrdenadas(capturas, secoes);
  return ordenadas.length > 0 ? ordenadas[0][0] : null;
}

/**
 * Seletor de módulo do cabeçalho — rede de segurança, não fluxo principal.
 *
 * Fica escondido quando só há um módulo capturado. A v4.2 tirou o seletor
 * obrigatório (que exibia uuids crus e obrigava a escolher um módulo já aberto
 * na tela ao lado), mas sem NENHUMA saída manual o aluno fica preso se a
 * detecção errar. Agora mostra o nome real do módulo, vindo do /sections.
 */
function montarSeletorTurma() {
  const seletor = $("seletor-turma");
  const turmas = turmasOrdenadas(estado.capturas, estado.secoes);

  // Com o seletor visível, o nome em texto fixo vira duplicata.
  seletor.classList.toggle("oculto", turmas.length < 2);
  $("turma-nome").classList.toggle("oculto", turmas.length >= 2);
  if (turmas.length < 2) return;

  seletor.innerHTML = "";
  for (const [uuid] of turmas) {
    const opcao = document.createElement("option");
    opcao.value = uuid;
    opcao.textContent = rotuloDaTurma(uuid);
    seletor.appendChild(opcao);
  }
  seletor.value = estado.turmaAtiva;
}

$("seletor-turma").addEventListener("change", () => {
  estado.turmaAtiva = $("seletor-turma").value;
  estado.simulacao = {}; // simulação é por turma
  renderizarTudo();
});

/**
 * Nome legível de uma turma. O catálogo /sections vem primeiro porque traz o
 * nome do módulo; o rótulo salvo na captura é a reserva.
 *
 * Um rótulo que é só o pedaço do uuid não informa nada: nesse caso dizemos
 * "módulo atual" em vez de exibir "8d8e02b9".
 */
function rotuloDaTurma(uuid) {
  const doCatalogo = (estado.secoes[uuid] || {}).rotulo;
  const daCaptura = (estado.capturas[uuid] || {}).rotulo;
  const rotulo = doCatalogo || daCaptura || "";
  return rotulo && !/^[0-9a-f]{8}$/i.test(rotulo) ? rotulo : "módulo atual";
}

function nomeDaTurma() {
  return turmaAtual() ? rotuloDaTurma(estado.turmaAtiva) : "sem captura";
}

// ---------------------------------------------------------------------------
// Novidades da versão
// ---------------------------------------------------------------------------

/**
 * Changelog exibido uma única vez depois de cada atualização.
 *
 * A extensão se atualiza sozinha pela Web Store: o aluno abre o popup e a
 * interface simplesmente mudou, sem nenhum aviso. Este painel é o aviso.
 *
 * Só entra aqui o que MUDA O QUE O ALUNO VÊ OU CONFIA. Refatoração e detalhe
 * interno vão para o README; se a lista virar changelog técnico, ninguém lê.
 */
const NOVIDADES_DA_VERSAO = {
  "4.2.1": {
    titulo: "Correções",
    subtitulo: "Três ajustes nesta atualização",
    itens: [
      {
        titulo: "Nota nova avisa uma vez só",
        texto: "Depois que você abre a extensão e vê o aviso, ele não volta mais.",
      },
      {
        titulo: "Ponderadas removidas somem",
        texto:
          "Atividades que a Adalove apagou deixam de contar na média, no gráfico e na lista de pendências.",
      },
      {
        titulo: "Presença mais fiel",
        texto:
          "Aulas canceladas saem da conta de check-ins, e aula que ainda não aconteceu nunca vira falta.",
      },
    ],
  },
  "4.2.0": {
    titulo: "O que mudou",
    subtitulo: "Cinco novidades desta atualização",
    itens: [
      {
        titulo: "Presença refeita",
        texto:
          "A conta de check-ins estava errada. Agora o cartão diz direto quantos você ainda pode perder, e em quantos dias de aula isso dá.",
      },
      {
        titulo: "Sua nota como faixa",
        texto:
          "O mínimo que já está garantido e o máximo ainda possível, lado a lado, com quanto da nota já foi definido.",
      },
      {
        titulo: "Aviso de nota nova",
        texto:
          "Quando sai uma nota, um contador aparece no ícone da extensão e a avaliação entra no resumo.",
      },
      {
        titulo: "Composição e eixos",
        texto:
          "Quanto Projeto, Autoestudos e Prova pesam na sua nota, e em quais eixos você vai melhor.",
      },
      {
        titulo: "Menos cliques",
        texto:
          "O módulo em curso é detectado sozinho e exportar virou um clique, sem a lista gigante de cards no caminho.",
      },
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
 * Painel de novidades: aparece UMA única vez por versão.
 *
 * A versão é marcada como vista no instante em que o painel aparece, não no
 * clique do botão. Assim, fechar o popup sem ler não faz o painel voltar na
 * próxima abertura — é uma novidade, não um aviso que precisa de confirmação.
 *
 * Em instalação NOVA (sem versão registrada e sem nenhuma captura) só
 * registramos a versão em silêncio: quem abre a extensão pela primeira vez não
 * tem com o que comparar.
 */
async function mostrarNovidadesDaVersao() {
  if (novidadesJaTratadas) return;
  novidadesJaTratadas = true; // síncrono, antes de qualquer await

  const { versaoVista } = await chrome.storage.local.get({ versaoVista: null });
  if (versaoVista === VERSAO_ATUAL) return;

  const novidades = NOVIDADES_DA_VERSAO[VERSAO_ATUAL];
  const instalacaoNova = !versaoVista && Object.keys(estado.capturas).length === 0;

  await chrome.storage.local.set({ versaoVista: VERSAO_ATUAL });
  if (!novidades || instalacaoNova) return;

  $("novidades-versao-numero").textContent = `versão ${VERSAO_ATUAL.replace(/\.0$/, "")}`;
  $("novidades-versao-titulo").textContent = novidades.titulo;
  $("novidades-versao-subtitulo").textContent = novidades.subtitulo || "";

  const lista = $("novidades-versao-itens");
  lista.innerHTML = "";
  novidades.itens.forEach((novidade, indice) => {
    const item = document.createElement("li");

    const marcador = document.createElement("span");
    marcador.className = "marcador-novidade";
    marcador.textContent = String(indice + 1);
    marcador.setAttribute("aria-hidden", "true");

    const conteudo = document.createElement("div");
    const titulo = document.createElement("strong");
    titulo.textContent = novidade.titulo;
    const texto = document.createElement("p");
    texto.textContent = novidade.texto;
    conteudo.append(titulo, texto);

    item.append(marcador, conteudo);
    lista.appendChild(item);
  });

  $("painel-novidades-versao").classList.remove("oculto");
  $("botao-fechar-novidades").focus();
}

$("botao-fechar-novidades").addEventListener("click", () => {
  $("painel-novidades-versao").classList.add("oculto");
});

// ---------------------------------------------------------------------------
// Carga e render geral
// ---------------------------------------------------------------------------

function renderizarTudo() {
  const cruas = cardsDaTurma();

  estado.autoestudos = AdataNormalize.normalizarAtividades(cruas);
  // A MESMA lista alimenta as notas: normalizarAvaliacoes filtra quem tem
  // gradeWeight > 0. Uma fonte única elimina a classificação duplicada que
  // causava o bug de abas vazias.
  estado.avaliacoes = AdataNotas.normalizarAvaliacoes(cruas);
  // Junção nota↔instrução: cada avaliação ganha link/descrição/eixo do seu
  // card de instrução. Feita UMA vez por carga, não a cada render.
  estado.enriquecidas = AdataNotas.juntarComInstrucoes(
    estado.avaliacoes,
    estado.autoestudos,
    AdataNormalize.chaveJuncao
  );

  $("turma-nome").textContent = nomeDaTurma();
  $("turma-nome").title = nomeDaTurma();

  const turma = turmaAtual();
  $("ultima-captura").textContent = turma && turma.ultimaCaptura
    ? new Date(turma.ultimaCaptura).toLocaleString("pt-BR", {
        day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
      })
    : "";

  $("vazio-resumo").classList.toggle("oculto", cruas.length > 0);

  renderizarNovidades();
  renderizarFaixaDaNota();
  renderizarFrequencia();
  renderizarComposicao();
  renderizarPendencias();

  renderizarMedias();
  renderizarMeta();
  renderizarEixos();
  renderizarAvaliacoes();
  renderizarGrafico();

  montarFiltros();
  renderizarExportacao();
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

  // Chaves do formato antigo presentes = worker antigo escreveu depois da
  // atualização dos arquivos (o novo as removeria na migração).
  const legado = await chrome.storage.local.get(["autoestudos", "notas"]);
  const temLegado =
    Object.keys(legado.autoestudos || {}).length > 0 || Object.keys(legado.notas || {}).length > 0;

  const pong = await new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: "ADATA_PING" }, (resposta) => {
        void chrome.runtime.lastError;
        resolve(resposta || null);
      });
    } catch {
      resolve(null);
    }
  });

  if (!pong || !pong.ok || temLegado) {
    saida.textContent =
      "Extensão desatualizada em execução. Recarregue em chrome://extensions (↻) " +
      "e depois recarregue a página da Adalove.";
    return;
  }

  saida.textContent = `v${pong.versao} · ${plural(pong.turmas, "módulo capturado", "módulos capturados")}`;
}

async function carregar() {
  const dados = await chrome.storage.local.get({
    capturas: {},
    secoes: {},
    novidades: [],
  });

  estado.capturas = dados.capturas;
  estado.secoes = dados.secoes;

  // A turma é decidida UMA VEZ por abertura do popup e só muda se o aluno
  // escolher outra no seletor. Sem essa trava, cada gravação da captura (a
  // Adalove busca as cinco turmas a cada carregamento) refazia a escolha e o
  // popup piscava de módulo em módulo.
  if (!estado.turmaAtiva || !dados.capturas[estado.turmaAtiva]) {
    estado.turmaAtiva = escolherTurma(dados.capturas, dados.secoes);
  }

  receberNovidades(dados.novidades);
  montarSeletorTurma();
  renderizarTudo();
  diagnosticar();
  mostrarNovidadesDaVersao();
}

// Recarrega ao vivo quando o background grava novas capturas com o popup
// aberto (ex.: aluno navegando na Adalove com o popup fixado).
chrome.storage.onChanged.addListener((mudancas, area) => {
  if (area === "local" && mudancas.capturas) {
    carregar();
  }
});

carregar();
