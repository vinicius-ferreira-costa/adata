/**
 * notas.js — cálculos da aba de notas, replicando a lógica da Adalove.
 *
 * Módulo PURO (sem Chrome API): testável em Node e usado no popup via o
 * global AdataNotas.
 *
 * Vocabulário:
 *   avaliação = { uuid, titulo, semana, categoria, peso, nota }
 *     - nota === null significa "ainda não lançada".
 *   média "até o momento"  = ponderada só das avaliações COM nota.
 *   média "acumulada"      = ponderada sobre TODOS os pesos, tratando nota
 *                            não lançada como 0 (é assim que a Adalove mostra
 *                            a nota "garantida até agora").
 */

"use strict";

// As três categorias de avaliação da Adalove. Usadas para o desempenho por
// categoria; valores fora disso caem em "Outros" em vez de sumir.
const CATEGORIAS = ["Ponderada", "Prova", "Artefato"];

/**
 * Faixas de participação e seu efeito sobre a média, conforme a régua da
 * Adalove: A soma 5%, B é neutro, C/D/E descontam 5/10/15%.
 */
const FAIXAS_PARTICIPACAO = { A: 0.05, B: 0, C: -0.05, D: -0.1, E: -0.15 };

// ---------------------------------------------------------------------------
// Normalização das avaliações cruas
// ---------------------------------------------------------------------------

/** Primeiro campo NUMÉRICO válido dentre os candidatos (aceita "8,5"/"8.5"). */
function pegarNumero(objeto, candidatos) {
  for (const nome of candidatos) {
    const valor = objeto[nome];
    if (typeof valor === "number" && Number.isFinite(valor)) return valor;
    if (typeof valor === "string" && valor.trim() !== "") {
      const numero = parseFloat(valor.replace(",", "."));
      if (Number.isFinite(numero)) return numero;
    }
  }
  return null;
}

function pegarTexto(objeto, candidatos) {
  for (const nome of candidatos) {
    const valor = objeto[nome];
    if (typeof valor === "string" && valor.trim() !== "") return valor.trim();
  }
  return "";
}

/** "Semana 09" → 9; sem número → Infinity (vai para o fim da ordenação). */
function semanaDe(texto) {
  if (typeof texto !== "string") return Infinity;
  const casamento = texto.match(/(\d+)/);
  return casamento ? parseInt(casamento[1], 10) : Infinity;
}

/**
 * Códigos do campo `type` da API real, observados ao vivo:
 *   11 = autoestudo (os com gradeWeight > 0 são as Ponderadas)
 *   21 = artefato de projeto ("Art. N [WAD] ...")
 *    1 = encontro/evento (workshop, apresentação, sprint planning)
 *    2 = instrução/aula expositiva
 *
 * Só chegam aqui itens com gradeWeight > 0 (normalizarAvaliacoes filtra o
 * resto), e um ENCONTRO que vale nota é a prova do módulo — nunca uma aula.
 * Conferido em três módulos: o único card type 1 ou 2 com peso se chama
 * literalmente "Prova" (peso 20, semana 9; peso 100 no nivelamento). Mapear
 * esses types para "Aula" fazia o cartão de composição anunciar
 * "Encontros — 20% da nota", que é a nota da prova.
 */
const CATEGORIA_POR_TYPE = { 11: "Ponderada", 21: "Artefato", 1: "Prova", 2: "Prova" };

/**
 * Mapeia a categoria: primeiro pelo código `type` da API real; se não
 * houver, tenta casar por texto (tolerância a variações futuras).
 */
function categoriaDe(type, texto) {
  const porType = CATEGORIA_POR_TYPE[Number(type)];
  if (porType) return porType;
  const chave = String(texto || "").toLowerCase();
  for (const categoria of CATEGORIAS) {
    if (chave.includes(categoria.toLowerCase())) return categoria;
  }
  return "Outros";
}

/**
 * Converte a lista crua de registros de nota da API em avaliações no formato
 * interno, deduplicadas por uuid e ORDENADAS POR SEMANA — resolve a dor de
 * caçar a atividade certa numa lista embaralhada na hora de simular.
 *
 * Campos procurados em vários nomes porque o contrato da API é desconhecido
 * (mesmo racional defensivo de normalize.js).
 *
 * @param {object[]} listaCrua registros brutos vindos do storage.
 * @returns {object[]} avaliações { uuid, titulo, semana, categoria, peso, nota, bruto }
 */
function normalizarAvaliacoes(listaCrua) {
  if (!Array.isArray(listaCrua)) return [];

  const porUuid = new Map();
  for (const bruta of listaCrua) {
    if (!bruta || typeof bruta !== "object") continue;
    const uuid = bruta.studentActivityUuid || bruta.uuid || bruta.id;
    if (!uuid) continue;

    const peso = pegarNumero(bruta, ["gradeWeight", "weight", "peso"]) ?? 1;
    // Só entra quem VALE nota: na API real todo card tem gradeWeight, e o
    // valor 0 significa "não avaliado". Sem este filtro a lista de
    // avaliações afogaria as 32 ponderadas no meio de ~275 cards.
    if (peso <= 0) continue;

    // gradeResult é o campo real da nota — vem como STRING ("9.2") e usa -1
    // como sentinela de "não lançada". Convertidos aqui para number|null.
    let nota = pegarNumero(bruta, ["gradeResult", "grade", "nota", "gradeValue", "finalGrade", "score"]);
    if (nota !== null && nota < 0) nota = null;

    porUuid.set(uuid, {
      uuid,
      titulo: pegarTexto(bruta, ["caption", "title", "titulo", "name", "activityName"]),
      semana: semanaDe(pegarTexto(bruta, ["folderCaption", "week", "semana"])),
      categoria: categoriaDe(bruta.type, pegarTexto(bruta, ["category", "categoria", "gradeCategory"])),
      peso,
      nota,
      bruto: bruta,
    });
  }

  const avaliacoes = [...porUuid.values()];
  avaliacoes.sort((a, b) => {
    if (a.semana !== b.semana) return a.semana - b.semana;
    return a.titulo.localeCompare(b.titulo, "pt-BR");
  });
  return avaliacoes;
}

// ---------------------------------------------------------------------------
// Médias
// ---------------------------------------------------------------------------

/**
 * Média ponderada "até o momento": considera APENAS avaliações com nota
 * lançada. Retorna null quando não há nenhuma (exibir 0 seria mentir que o
 * aluno está indo mal antes da primeira nota sair).
 */
function mediaAteOMomento(avaliacoes) {
  let somaNotas = 0;
  let somaPesos = 0;
  for (const a of avaliacoes || []) {
    if (a.nota === null || a.nota === undefined) continue;
    somaNotas += a.nota * a.peso;
    somaPesos += a.peso;
  }
  return somaPesos > 0 ? somaNotas / somaPesos : null;
}

/**
 * Média "acumulada": pondera sobre o peso TOTAL do módulo, com nota não
 * lançada valendo 0. É a leitura "quanto eu já garanti do módulo inteiro".
 */
function mediaAcumulada(avaliacoes) {
  let somaNotas = 0;
  let somaPesos = 0;
  for (const a of avaliacoes || []) {
    somaNotas += (a.nota ?? 0) * a.peso;
    somaPesos += a.peso;
  }
  return somaPesos > 0 ? somaNotas / somaPesos : null;
}

/**
 * Desempenho por categoria: média "até o momento" de cada uma das três
 * categorias (e "Outros" se aparecer algo fora do padrão).
 *
 * @returns {Object<string,{media: number|null, quantidade: number}>}
 */
function desempenhoPorCategoria(avaliacoes) {
  const grupos = {};
  for (const a of avaliacoes || []) {
    (grupos[a.categoria] ??= []).push(a);
  }
  const resultado = {};
  for (const [categoria, lista] of Object.entries(grupos)) {
    resultado[categoria] = { media: mediaAteOMomento(lista), quantidade: lista.length };
  }
  return resultado;
}

/**
 * Aplica a faixa de participação sobre uma média: A soma 5%, B é neutro,
 * C/D/E descontam. Resultado limitado a [0, 10] — a régua não cria nota
 * acima do teto nem negativa.
 *
 * @param {number|null} media
 * @param {"A"|"B"|"C"|"D"|"E"} faixa
 * @returns {number|null}
 */
function aplicarParticipacao(media, faixa) {
  if (media === null || media === undefined) return null;
  const ajuste = FAIXAS_PARTICIPACAO[faixa];
  if (ajuste === undefined) return media; // faixa desconhecida: não altera
  const ajustada = media * (1 + ajuste);
  return Math.min(10, Math.max(0, ajustada));
}

// ---------------------------------------------------------------------------
// Simulação
// ---------------------------------------------------------------------------

/**
 * Simulação direta: recalcula a média acumulada supondo notas hipotéticas.
 * Não muta a lista original — o popup chama isso a cada tecla digitada e a
 * lista real precisa continuar refletindo só o que foi capturado.
 *
 * @param {object[]} avaliacoes
 * @param {Object<string, number>} alteracoes mapa uuid → nota hipotética.
 * @returns {{ mediaAcumulada: number|null, mediaAteOMomento: number|null }}
 */
function simular(avaliacoes, alteracoes) {
  const hipoteticas = (avaliacoes || []).map((a) =>
    alteracoes && Object.prototype.hasOwnProperty.call(alteracoes, a.uuid)
      ? { ...a, nota: alteracoes[a.uuid] }
      : a
  );
  return {
    mediaAcumulada: mediaAcumulada(hipoteticas),
    mediaAteOMomento: mediaAteOMomento(hipoteticas),
  };
}

/**
 * Simulador REVERSO: quanto preciso tirar na avaliação-alvo para fechar o
 * módulo com a média desejada?
 *
 * Modelo: média acumulada (peso total do módulo, não lançadas = 0, exceto a
 * alvo, que é a incógnita). Álgebra:
 *   mediaDesejada = (somaOutros + nota * pesoAlvo) / pesoTotal
 *   nota = (mediaDesejada * pesoTotal - somaOutros) / pesoAlvo
 *
 * O resultado NÃO é truncado a [0, 10] de propósito: um retorno de 14.2
 * comunica "impossível, mesmo gabaritando" e -1.5 comunica "já garantido" —
 * informação que o popup usa para dar a resposta honesta ao aluno.
 *
 * @param {object[]} avaliacoes
 * @param {string} uuidAlvo uuid da avaliação onde a nota será tirada.
 * @param {number} mediaDesejada média final que o aluno quer.
 * @returns {number|null} nota necessária, ou null se a avaliação não existe
 *          ou tem peso 0 (nota nela não move a média — não há resposta).
 */
function notaNecessaria(avaliacoes, uuidAlvo, mediaDesejada) {
  const lista = avaliacoes || [];
  const alvo = lista.find((a) => a.uuid === uuidAlvo);
  if (!alvo || alvo.peso === 0) return null;

  let somaOutros = 0;
  let pesoTotal = 0;
  for (const a of lista) {
    pesoTotal += a.peso;
    if (a.uuid !== uuidAlvo) somaOutros += (a.nota ?? 0) * a.peso;
  }
  if (pesoTotal === 0) return null;

  return (mediaDesejada * pesoTotal - somaOutros) / alvo.peso;
}

// ---------------------------------------------------------------------------
// Evolução da média por semana
// ---------------------------------------------------------------------------

/**
 * Série temporal da média: para cada semana que tem nota lançada, a média
 * ponderada ACUMULADA considerando tudo que foi lançado até aquela semana
 * (inclusive). É a curva "como minha média caminhou ao longo do módulo".
 *
 * Semana Infinity (avaliação sem semana) fica de fora da curva — não há
 * onde plotá-la no eixo do tempo.
 *
 * @param {object[]} avaliacoes normalizadas (com semana, peso, nota).
 * @returns {{semana: number, media: number}[]} ordenado por semana.
 */
function evolucaoPorSemana(avaliacoes) {
  const comNota = (avaliacoes || []).filter(
    (a) => a.nota !== null && a.nota !== undefined && Number.isFinite(a.semana)
  );
  const semanas = [...new Set(comNota.map((a) => a.semana))].sort((x, y) => x - y);

  return semanas.map((semana) => ({
    semana,
    media: mediaAteOMomento(comNota.filter((a) => a.semana <= semana)),
  }));
}

/**
 * Média ponderada APENAS das notas lançadas em cada semana (sem acumular).
 * Alimenta as barras do gráfico: a barra mostra "como foi aquela semana",
 * a linha da acumulada (evolucaoPorSemana) mostra "como a média caminhou".
 *
 * @param {object[]} avaliacoes normalizadas.
 * @returns {{semana: number, media: number}[]} ordenado por semana.
 */
function mediasDaSemana(avaliacoes) {
  const comNota = (avaliacoes || []).filter(
    (a) => a.nota !== null && a.nota !== undefined && Number.isFinite(a.semana)
  );
  const semanas = [...new Set(comNota.map((a) => a.semana))].sort((x, y) => x - y);

  return semanas.map((semana) => ({
    semana,
    media: mediaAteOMomento(comNota.filter((a) => a.semana === semana)),
  }));
}

// ---------------------------------------------------------------------------
// Junção nota ↔ instrução (v4.1)
// ---------------------------------------------------------------------------

/**
 * Enriquece cada avaliação com os dados do card de instrução correspondente
 * (link, descrição, eixo), para o aluno abrir o enunciado direto da aba de
 * notas.
 *
 * Estratégia em duas camadas:
 *   1. uuid — no contrato atual da API a ponderada É o próprio card
 *      (mesmo studentActivityUuid), então o casamento é direto;
 *   2. chaveJuncao(título) — rede de segurança para o dia em que notas e
 *      instruções vierem em registros separados (o plano original da v4.1).
 *
 * Não muta as listas de entrada.
 *
 * @param {object[]} avaliacoes normalizadas (AdataNotas).
 * @param {object[]} atividades normalizadas (AdataNormalize), com link/descricao/eixo.
 * @param {(texto: string) => string} chaveJuncao injetada para manter este
 *        módulo independente de normalize.js (cada um roda isolado em Node).
 * @returns {object[]} avaliações com { link, descricao, eixo } preenchidos
 *          quando houver instrução casada ("" quando não houver).
 */
function juntarComInstrucoes(avaliacoes, atividades, chaveJuncao) {
  const porUuid = new Map();
  const porTitulo = new Map();
  for (const atividade of atividades || []) {
    porUuid.set(atividade.uuid, atividade);
    const chave = chaveJuncao ? chaveJuncao(atividade.titulo) : "";
    if (chave && !porTitulo.has(chave)) porTitulo.set(chave, atividade);
  }

  return (avaliacoes || []).map((avaliacao) => {
    const instrucao =
      porUuid.get(avaliacao.uuid) ||
      (chaveJuncao ? porTitulo.get(chaveJuncao(avaliacao.titulo)) : undefined);
    return {
      ...avaliacao,
      link: instrucao ? instrucao.link : "",
      descricao: instrucao ? instrucao.descricao : "",
      eixo: instrucao ? instrucao.eixo : "",
    };
  });
}

// ---------------------------------------------------------------------------
// Frequência
// ---------------------------------------------------------------------------

/** Check-ins por dia de aula na régua da Adalove (manhã / tarde / noite). */
const CHECKINS_POR_ENCONTRO = 3;

/**
 * Códigos de `type` que são ENCONTRO (aula, workshop, evento) — os únicos que
 * contam check-in.
 *
 * Isto NÃO pode ser deduzido da presença dos campos attendance1..3: no payload
 * real os 238 cards do módulo trazem os três campos, autoestudos inclusive
 * (com -1 nos três). Contar "card com attendance" como encontro dava 238
 * encontros / 714 check-ins, e um limite de faltas cinco vezes maior que o
 * real. Conferido ao vivo: 13 cards type 1 + 34 type 2 = 47 encontros × 3 =
 * 141 check-ins, exatamente o total que a Adalove usa.
 */
const TYPES_ENCONTRO = [1, 2];

/**
 * Frequência do módulo: quantas faltas o aluno já tem e quantos check-ins
 * ainda pode perder antes de estourar o limite de 20%.
 *
 * A conta inteira sai dos cards, sem depender do studentStatus:
 *
 *   encontros      = cards com type 1 ou 2 (ver TYPES_ENCONTRO)
 *   totalCheckins  = encontros × 3, INCLUSIVE as aulas que ainda não
 *                    aconteceram (slots -1) — o limite da Adalove é sobre o
 *                    módulo inteiro, não sobre o que já passou
 *   faltas         = slots com valor 0 (10 = presente, -1 = ainda não ocorreu)
 *                    de aulas cuja data já passou
 *   limite         = floor(totalCheckins × 0,20)
 *
 * Conferido contra o módulo real: 47 encontros → 141 check-ins, limite 28,
 * 3 faltas, 25 de margem, 8,3 dias, cada check-in valendo 0,71% da presença.
 *
 * `diasRestantes` sai com casa decimal de propósito: arredondar 8,3 para 8
 * esconde um terço de dia de margem, e a pergunta "quantos dias ainda posso
 * perder" é o principal uso do número.
 *
 * @param {object[]} atividadesCruas cards brutos capturados (com attendance*).
 * @param {{limitePercentual?: number, agora?: number}|number} [opcoes] número solto é aceito
 *        como limitePercentual (compatibilidade).
 * @returns {{
 *   encontros: number,
 *   totalCheckins: number,
 *   checkinsRealizados: number,
 *   presencas: number,
 *   faltas: number,
 *   limite: number,          // máximo de faltas antes de reprovar
 *   restantes: number,       // quantos check-ins ainda pode perder
 *   diasRestantes: number,   // idem, em dias de aula (com decimal)
 *   valorCheckin: number,    // % da presença que 1 check-in representa
 *   percentualFaltas: number,
 *   percentualPresenca: number,
 *   margemUsada: number,     // 0–1, fração da margem de 20% já gasta
 *   estourou: boolean
 * }|null} null quando não há nenhum card de encontro nos dados.
 */
function calcularFrequencia(atividadesCruas, opcoes = {}) {
  const config = typeof opcoes === "number" ? { limitePercentual: opcoes } : opcoes || {};
  const limitePercentual = config.limitePercentual ?? 0.2;
  const agora = config.agora ?? Date.now();

  let encontros = 0;
  let checkinsRealizados = 0;
  let faltas = 0;

  for (const card of atividadesCruas || []) {
    if (!card || typeof card !== "object") continue;
    if (!TYPES_ENCONTRO.includes(Number(card.type))) continue;

    encontros++;
    // Aula futura entra no total do módulo, mas nunca como falta: um 0 antes
    // da hora é valor padrão da API, não ausência. Sem data, vale o slot.
    if (card.date && Date.parse(card.date) > agora) continue;
    for (const slot of [card.attendance1, card.attendance2, card.attendance3]) {
      if (typeof slot !== "number" || slot === -1) continue; // aula ainda não ocorrida
      checkinsRealizados++;
      if (slot === 0) faltas++;
    }
  }

  if (encontros === 0) return null;

  // Nunca menor que o já realizado: se um módulo tiver mais de três check-ins
  // por encontro, o total acompanha em vez de mentir para baixo.
  const totalCheckins = Math.max(encontros * CHECKINS_POR_ENCONTRO, checkinsRealizados);
  const limite = Math.floor(totalCheckins * limitePercentual);
  const restantes = Math.max(0, limite - faltas);
  const percentualFaltas = (faltas / totalCheckins) * 100;

  return {
    encontros,
    totalCheckins,
    checkinsRealizados,
    presencas: checkinsRealizados - faltas,
    faltas,
    limite,
    restantes,
    diasRestantes: restantes / CHECKINS_POR_ENCONTRO,
    valorCheckin: 100 / totalCheckins,
    percentualFaltas,
    percentualPresenca: 100 - percentualFaltas,
    margemUsada: limite > 0 ? Math.min(1, faltas / limite) : faltas > 0 ? 1 : 0,
    estourou: faltas > limite,
  };
}

// ---------------------------------------------------------------------------
// Faixa da nota, composição e eixos
// ---------------------------------------------------------------------------

/**
 * Faixa em que a nota final ainda pode cair, no formato da ficha do aluno:
 * "entre 3,57 e 9,37 · 42% definida · 5,80 pontos em jogo".
 *
 *   pessimista = zero em tudo que ainda falta avaliar;
 *   otimista   = dez em tudo que ainda falta avaliar;
 *   atual      = média ponderada só do que já foi lançado.
 *
 * É a leitura honesta do risco: a "média acumulada" sozinha (= pessimista)
 * assustava o aluno no meio do módulo, porque só faz sentido ao lado do teto.
 *
 * @param {object[]} avaliacoes normalizadas.
 * @returns {{pessimista:number, otimista:number, atual:number|null,
 *            percentualDefinido:number, pontosEmJogo:number,
 *            pesoTotal:number, pesoLancado:number, pesoRestante:number}|null}
 */
function faixaDaNota(avaliacoes) {
  let somaLancada = 0;
  let pesoLancado = 0;
  let pesoTotal = 0;

  for (const a of avaliacoes || []) {
    pesoTotal += a.peso;
    if (a.nota === null || a.nota === undefined) continue;
    somaLancada += a.nota * a.peso;
    pesoLancado += a.peso;
  }
  if (pesoTotal === 0) return null;

  const pesoRestante = pesoTotal - pesoLancado;
  return {
    pessimista: somaLancada / pesoTotal,
    otimista: (somaLancada + 10 * pesoRestante) / pesoTotal,
    atual: pesoLancado > 0 ? somaLancada / pesoLancado : null,
    percentualDefinido: (pesoLancado / pesoTotal) * 100,
    pontosEmJogo: (pesoRestante / pesoTotal) * 10,
    pesoTotal,
    pesoLancado,
    pesoRestante,
  };
}

/**
 * Média que o aluno precisa tirar em TUDO que ainda falta para fechar o
 * módulo com a meta. Versão global do antigo simulador reverso por atividade
 * — a pergunta real no fim do módulo é "quanto preciso daqui pra frente",
 * não "quanto preciso naquela ponderada específica".
 *
 * @param {object[]} avaliacoes normalizadas.
 * @param {number} meta média final desejada.
 * @returns {{necessaria:number, possivel:boolean, garantida:boolean}|null}
 *          null quando não falta nada a avaliar (a nota já está fechada).
 */
function mediaNecessariaNoRestante(avaliacoes, meta) {
  const faixa = faixaDaNota(avaliacoes);
  if (!faixa || faixa.pesoRestante <= 0) return null;

  const necessaria = ((meta - faixa.pessimista) * faixa.pesoTotal) / faixa.pesoRestante;
  return {
    necessaria,
    possivel: necessaria <= 10,
    garantida: necessaria <= 0,
  };
}

/**
 * Composição da nota: quanto cada categoria PESA no módulo e como o aluno vai
 * em cada uma. A ficha do aluno mostra isso como "Prova 20% · Projeto 45% ·
 * Autoestudos 35%" — e esses percentuais saem direto da soma dos gradeWeight
 * de cada categoria sobre o peso total, sem precisar de tabela fixa.
 *
 * @param {object[]} avaliacoes normalizadas.
 * @returns {{categoria:string, peso:number, percentual:number,
 *            media:number|null, lancadas:number, total:number}[]}
 *          ordenado por peso decrescente.
 */
function composicaoDaNota(avaliacoes) {
  const grupos = new Map();
  let pesoTotal = 0;

  for (const a of avaliacoes || []) {
    pesoTotal += a.peso;
    if (!grupos.has(a.categoria)) {
      grupos.set(a.categoria, { peso: 0, lancadas: 0, itens: [] });
    }
    const grupo = grupos.get(a.categoria);
    grupo.peso += a.peso;
    grupo.itens.push(a);
    if (a.nota !== null && a.nota !== undefined) grupo.lancadas++;
  }

  return [...grupos.entries()]
    .map(([categoria, grupo]) => ({
      categoria,
      peso: grupo.peso,
      percentual: pesoTotal > 0 ? (grupo.peso / pesoTotal) * 100 : 0,
      media: mediaAteOMomento(grupo.itens),
      lancadas: grupo.lancadas,
      total: grupo.itens.length,
    }))
    .sort((a, b) => b.peso - a.peso);
}

/**
 * Desempenho por eixo (Computação, Matemática, Negócios, UX, Liderança).
 * Exige avaliações já enriquecidas por juntarComInstrucoes — o eixo mora no
 * card de instrução, não no registro de nota.
 *
 * Só entram avaliações COM nota: um eixo sem nenhuma nota lançada não diz
 * nada sobre desempenho e viraria uma barra vazia enganosa.
 *
 * @param {object[]} avaliacoes enriquecidas (com `eixo`).
 * @returns {{eixo:string, media:number, quantidade:number}[]} melhor primeiro.
 */
function desempenhoPorEixo(avaliacoes) {
  const grupos = new Map();
  for (const a of avaliacoes || []) {
    if (a.nota === null || a.nota === undefined) continue;
    const eixo = a.eixo || "Sem eixo";
    if (!grupos.has(eixo)) grupos.set(eixo, []);
    grupos.get(eixo).push(a);
  }

  return [...grupos.entries()]
    .map(([eixo, lista]) => ({ eixo, media: mediaAteOMomento(lista), quantidade: lista.length }))
    .sort((a, b) => b.media - a.media);
}

/** Avaliações que ainda não têm nota lançada, na ordem do módulo. */
function pendentes(avaliacoes) {
  return (avaliacoes || []).filter((a) => a.nota === null || a.nota === undefined);
}

/**
 * Recupera a simulação salva, descartando o que perdeu sentido.
 *
 * Cada hipótese é guardada com a nota REAL que valia quando foi digitada
 * (`base`). Se a nota real mudou desde então — a ponderada foi corrigida —, a
 * hipótese envelheceu e esconderia a nota verdadeira. Avaliação removida da
 * Adalove também sai.
 *
 * @param {Object<string,{valor:number, base:number|null}>} salva
 * @param {object[]} avaliacoes normalizadas.
 * @returns {Object<string, number>} uuid → nota hipotética ainda válida.
 */
function restaurarSimulacao(salva, avaliacoes) {
  const resultado = {};
  for (const a of avaliacoes || []) {
    const hipotese = salva && salva[a.uuid];
    if (hipotese && hipotese.base === a.nota) resultado[a.uuid] = hipotese.valor;
  }
  return resultado;
}

// UMD manual — mesmo racional de normalize.js.
const API_NOTAS = {
  CATEGORIAS,
  CATEGORIA_POR_TYPE,
  FAIXAS_PARTICIPACAO,
  normalizarAvaliacoes,
  mediaAteOMomento,
  mediaAcumulada,
  desempenhoPorCategoria,
  aplicarParticipacao,
  simular,
  notaNecessaria,
  calcularFrequencia,
  TYPES_ENCONTRO,
  evolucaoPorSemana,
  mediasDaSemana,
  juntarComInstrucoes,
  faixaDaNota,
  mediaNecessariaNoRestante,
  composicaoDaNota,
  desempenhoPorEixo,
  pendentes,
  restaurarSimulacao,
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = API_NOTAS;
} else {
  globalThis.AdataNotas = API_NOTAS;
}
