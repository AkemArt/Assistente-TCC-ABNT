require('dotenv').config();

const { GoogleGenAI } = require('@google/genai');
const { freeRouterPermitido, gerarComFreeRouter } = require('./ai-provider-manager');
const { pesquisarTrabalhos, formatarReferenciaABNT } = require('./pesquisa-academica');

const aguardarGemini = ms => new Promise(resolve => setTimeout(resolve, ms));

function erroCotaContaGemini(error) {
  const status = String(error?.status || error?.code || '').toUpperCase();
  const mensagem = String(error?.message || '');
  return status === 'RESOURCE_EXHAUSTED' ||
    /RESOURCE_EXHAUSTED|You exceeded your current quota|check your plan and billing|quota exceeded|insufficient quota|billing details/i.test(mensagem);
}

function erroFalhaRedeGemini(error) {
  const nome = String(error?.name || '');
  const codigo = String(error?.code || error?.cause?.code || '').toUpperCase();
  const mensagem = String(error?.message || '') + ' ' + String(error?.cause?.message || '');
  return ['AbortError', 'TimeoutError'].includes(nome) ||
    ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(codigo) ||
    /timed?\s*out|timeout|fetch failed|socket hang up|network error|connection reset|connection refused|temporary failure in name resolution/i.test(mensagem);
}

function erroGeminiTransitorio(error) {
  if (erroCotaContaGemini(error)) return false;
  const status = String(error?.status || error?.code || '').toUpperCase();
  const mensagem = String(error?.message || '');
  return erroFalhaRedeGemini(error) ||
    ['408', '429', '500', '502', '503', '504', 'RESOURCE_EXHAUSTED', 'UNAVAILABLE', 'INTERNAL'].includes(status) ||
    /HTTP\s*(408|429|500|502|503|504)|RESOURCE_EXHAUSTED|UNAVAILABLE|temporarily unavailable|overloaded/i.test(mensagem);
}

function obterTimeoutGeminiMs() {
  const configurado = Number(process.env.GEMINI_TIMEOUT_MS);
  if (!Number.isFinite(configurado) || configurado <= 0) return 180000;
  return Math.min(600000, Math.max(30000, Math.floor(configurado)));
}

// Respostas acadêmicas incluem seções e evidências repetidas por parágrafo.
// O limite anterior de 8.192 tokens para trabalhos de 2 páginas truncava
// o JSON antes do fechamento. Mantemos um piso de 16.384 tokens e ampliamos
// a recuperação para até 32.768, sem alterar a extensão solicitada ao estudante.
function obterLimiteSaidaTcc(pageCount) {
  const paginas = Number(pageCount);
  if (!Number.isFinite(paginas) || paginas <= 10) return 16384;
  return 32768;
}

function obterLimiteReparoJson(maxOutputTokens) {
  const limiteOriginal = Number(maxOutputTokens);
  const base = Number.isFinite(limiteOriginal) && limiteOriginal > 0 ? limiteOriginal : 8192;
  return Math.min(32768, Math.max(16384, base * 2));
}

function obterDiagnosticoRespostaGemini(resposta) {
  return {
    finishReason: resposta?.candidates?.[0]?.finishReason || resposta?.finishReason || null,
    completionTokens: resposta?.usageMetadata?.candidatesTokenCount ??
      resposta?.usage?.completion_tokens ?? null,
    promptTokens: resposta?.usageMetadata?.promptTokenCount ?? null
  };
}

function criarClienteGemini(apiKey) {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: obterTimeoutGeminiMs(),
      retryOptions: { attempts: 1 }
    }
  });
}

// Prioriza os modelos estáveis mais recentes e mantém dois fallbacks atuais.
// Evita depender de modelos 2.5 com acesso limitado para novos projetos. Defina GEMINI_MODEL no Render
// (aceita vários, separados por vírgula) para escolher o modelo que sua chave realmente enxerga.
const MODELOS_GEMINI_PADRAO = ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.5-flash-lite'];
const MODELOS_GEMINI_SUBSTITUIDOS = new Map([
  // Gemini 3.6 Flash foi encerrado na Gemini Developer API em 19/11/2026.
  ['gemini-3.6-flash', 'gemini-3.7-flash']
]);
let modeloGeminiAtivo = null;

function listarModelosGemini() {
  const configurados = String(process.env.GEMINI_MODEL || '')
    .split(',')
    .map(m => m.trim())
    .filter(Boolean)
    .map(m => MODELOS_GEMINI_SUBSTITUIDOS.get(m) || m);
  const baseOriginal = configurados.length ? configurados : MODELOS_GEMINI_PADRAO;
  const base = [...new Set(baseOriginal)];
  const modeloAtivoNormalizado = MODELOS_GEMINI_SUBSTITUIDOS.get(modeloGeminiAtivo) || modeloGeminiAtivo;
  return modeloAtivoNormalizado && base.includes(modeloAtivoNormalizado)
    ? [modeloAtivoNormalizado, ...base.filter(m => m !== modeloAtivoNormalizado)]
    : base;
}

function erroPermiteFallbackModelo(error) {
  const status = String(error?.status || error?.code || '').toUpperCase();
  const mensagem = String(error?.message || '');
  const modeloNaoDisponivel = status === '404' || status === 'NOT_FOUND' ||
    /\b404\b|NOT_FOUND|no longer available|is not found|not supported for generateContent/i.test(mensagem);
  // RESOURCE_EXHAUSTED/429 pode ser limite específico do modelo. Após esgotar
  // as tentativas com espera, experimenta o próximo modelo configurado.
  // Cota esgotada no projeto/conta não é específica do modelo: trocar de modelo
  // só repete a mesma falha e mantém o Discord preso em "pensando".
  if (erroCotaContaGemini(error)) return false;
  const cotaDoModelo = status === '429' || /HTTP\s*429|rate limit/i.test(mensagem);
  const indisponibilidadeDoServico = ['500', '502', '503', '504', 'INTERNAL', 'UNAVAILABLE'].includes(status) || /HTTP\s*(500|502|503|504)|temporarily unavailable|overloaded|UNAVAILABLE|INTERNAL/i.test(mensagem);
  return modeloNaoDisponivel || cotaDoModelo || indisponibilidadeDoServico;
}

// Modelos Gemini 3.x contam os tokens de "pensamento" dentro de maxOutputTokens.
// Em etapas curtas de correção/reparo isso consumia todo o orçamento e o JSON
// chegava truncado (finishReason MAX_TOKENS com poucas centenas de tokens visíveis).
const LIMITE_MAXIMO_SAIDA_GEMINI = 65536;

function respostaTruncadaPorLimite(resposta) {
  const motivo = resposta?.candidates?.[0]?.finishReason || resposta?.finishReason;
  return String(motivo || '').toUpperCase() === 'MAX_TOKENS';
}

// Em etapas de correção/reparo o modelo só precisa reescrever o texto, então
// limitamos o raciocínio para sobrar orçamento para o JSON. A redação principal
// e a auditoria semântica continuam usando o comportamento padrão do modelo.
function prepararRequisicaoGemini(request, etapa) {
  const config = request?.config || {};
  if (config.thinkingConfig || config.responseMimeType !== 'application/json') return request;
  if ((config.tools || []).some(tool => tool?.googleSearch)) return request;
  if (!/^gemini-3/i.test(String(request?.model || ''))) return request;
  if (!/reparação|correção|recuperação/i.test(String(etapa || ''))) return request;
  return { ...request, config: { ...config, thinkingConfig: { thinkingLevel: 'LOW' } } };
}

async function gerarConteudoGeminiComModelo(ai, request, etapa) {
  const esperas = [2500];
  for (let tentativa = 0; tentativa <= esperas.length; tentativa += 1) {
    try {
      let requisicao = prepararRequisicaoGemini(request, etapa);
      let resposta = await ai.models.generateContent(requisicao);
      let limiteAtual = Number(requisicao?.config?.maxOutputTokens);
      let tentativasDeExpansao = 0;
      // Uma resposta MAX_TOKENS nunca deve seguir para JSON.parse como se estivesse completa.
      // Amplia progressivamente o orçamento, com teto explícito para evitar consumo ilimitado.
      while (respostaTruncadaPorLimite(resposta) && Number.isFinite(limiteAtual) &&
          limiteAtual > 0 && limiteAtual < LIMITE_MAXIMO_SAIDA_GEMINI && tentativasDeExpansao < 4) {
        const limiteAmpliado = Math.min(LIMITE_MAXIMO_SAIDA_GEMINI, limiteAtual * 2);
        if (limiteAmpliado <= limiteAtual) break;
        console.warn('⚠️ Resposta truncada por MAX_TOKENS em ' + etapa +
          '; nova tentativa ' + (tentativasDeExpansao + 1) + ' com limite de saída ' +
          limiteAtual + ' → ' + limiteAmpliado + '.');
        requisicao = { ...requisicao, config: { ...requisicao.config, maxOutputTokens: limiteAmpliado } };
        limiteAtual = limiteAmpliado;
        tentativasDeExpansao += 1;
        resposta = await ai.models.generateContent(requisicao);
      }
      if (respostaTruncadaPorLimite(resposta)) {
        const erroLimite = new Error('Gemini continuou truncando a resposta em ' + etapa +
          ' mesmo após ampliar o limite de saída. A etapa foi interrompida para não aceitar JSON incompleto.');
        erroLimite.code = 'GEMINI_MAX_TOKENS_EXHAUSTED';
        erroLimite.diagnostic = obterDiagnosticoRespostaGemini(resposta);
        throw erroLimite;
      }
      if (!resposta || typeof resposta.text !== 'string' || !resposta.text.trim()) {
        throw new Error('Gemini retornou uma resposta vazia na etapa ' + etapa + '.');
      }
      return resposta;
    } catch (error) {
      if (!erroGeminiTransitorio(error) || tentativa === esperas.length) {
        const mensagem = String(error?.message || 'Erro sem detalhes');
        const erro = new Error('Falha na API Gemini durante ' + etapa + ': ' + mensagem);
        erro.name = error?.name || 'GeminiError';
        erro.status = error?.status;
        erro.code = error?.code;
        erro.cause = error;
        throw erro;
      }
      console.warn('⚠️ Gemini temporariamente indisponível em ' + etapa +
        '. Nova tentativa ' + (tentativa + 1) + '/' + esperas.length +
        ' após ' + esperas[tentativa] + ' ms.');
      await aguardarGemini(esperas[tentativa]);
    }
  }
  throw new Error('Não foi possível concluir a etapa ' + etapa + ' com o Gemini.');
}

function etapaPermiteFallbackGratuito() {
  // Decisão do responsável: se o Gemini estiver indisponível, qualquer etapa pode tentar
  // o OpenRouter Free. A validação de estrutura, evidências e extensão continua valendo.
  return true;
}

// Evita esperar minutos por timeouts do Gemini a cada etapa quando ele já está fora do ar.
let geminiIndisponivelAte = 0;

async function gerarConteudoGeminiComRetry(ai, request, etapa) {
  const { model: _ignorado, ...restante } = request;
  const modelos = listarModelosGemini();
  let ultimoErro;

  const possuiGoogleSearch = (request?.config?.tools || []).some(tool => tool?.googleSearch);
  if (!ai) {
    // OpenRouter não oferece o grounding do Google. Não use fallback para tarefas
    // cuja validade depende de resultados e metadados de busca verificados.
    if (possuiGoogleSearch) {
      throw new Error('Esta etapa exige Google Search Grounding do Gemini. O provedor alternativo não substitui a pesquisa fundamentada.');
    }
    if (freeRouterPermitido()) return gerarComFreeRouter(request, etapa);
    throw new Error('Nenhum provedor de IA configurado.');
  }

  if (!possuiGoogleSearch && Date.now() < geminiIndisponivelAte &&
      freeRouterPermitido() && etapaPermiteFallbackGratuito(etapa)) {
    try {
      const resposta = await gerarComFreeRouter(request, etapa);
      console.warn('🔁 [' + etapa + '] Gemini marcado como indisponível; usando OpenRouter Free.');
      return resposta;
    } catch (erroFallback) {
      console.warn('⚠️ [' + etapa + '] OpenRouter Free falhou; tentando o Gemini novamente:', String(erroFallback?.message || erroFallback).slice(0, 200));
    }
  }

  for (const modelo of modelos) {
    try {
      const resposta = await gerarConteudoGeminiComModelo(ai, { ...restante, model: modelo }, etapa);
      modeloGeminiAtivo = modelo;
      console.log('🤖 [' + etapa + '] Provedor utilizado: Gemini (' + modelo + ').');
      return resposta;
    } catch (error) {
      ultimoErro = error;
      if (erroCotaContaGemini(error) || erroFalhaRedeGemini(error)) break;
      if (!erroPermiteFallbackModelo(error)) throw error;
      console.warn('⚠️ Modelo Gemini "' + modelo + '" indisponível em ' + etapa +
        '; tentando o próximo modelo configurado.');
    }
  }

  // A busca Google Grounding não é substituída por texto sem fontes verificadas.
  // Etapas acadêmicas (redação, auditoria, correção, reparo) exigem JSON com
  // vínculos de evidência que modelos gratuitos não produzem de forma confiável:
  // nelas, a falha do Gemini é propagada para o Discord colocar o pedido na fila
  // de retomada, em vez de gastar minutos num fallback que será rejeitado.
  if (ultimoErro && (erroGeminiTransitorio(ultimoErro) || erroCotaContaGemini(ultimoErro) || erroFalhaRedeGemini(ultimoErro))) {
    geminiIndisponivelAte = Date.now() + 5 * 60 * 1000;
  }
  if (!possuiGoogleSearch && freeRouterPermitido() && etapaPermiteFallbackGratuito(etapa)) {
    try {
      const resposta = await gerarComFreeRouter(request, etapa);
      console.warn('🔁 [' + etapa + '] Gemini indisponível; fallback OpenRouter Free explicitamente habilitado. Motivo do Gemini: ' +
        String(ultimoErro?.message || 'não informado').replace(/\s+/g, ' ').slice(0, 300));
      return resposta;
    } catch (erroFallback) {
      console.error('❌ [' + etapa + '] OpenRouter Free também falhou:', String(erroFallback?.message || erroFallback).slice(0, 300));
      // Propaga o erro original do Gemini para o bot decidir entre fila e mensagem ao usuário.
    }
  }

  throw ultimoErro || new Error('Nenhum provedor de IA disponível na etapa ' + etapa + '.');
}

function ordenarFontesBibliografia(fontes) {
  return [...(fontes || [])].sort((a, b) => {
    const primeiroSobrenome = fonte =>
      normalizarParaComparacao((fonte.autores || [])[0] || '').split(' ').filter(Boolean).pop() || '';
    const sobrenomeA = primeiroSobrenome(a);
    const sobrenomeB = primeiroSobrenome(b);
    const comparacaoSobrenome = sobrenomeA.localeCompare(sobrenomeB, 'pt-BR');
    if (comparacaoSobrenome !== 0) return comparacaoSobrenome;

    const autoresA = normalizarParaComparacao((a.autores || []).join(' '));
    const autoresB = normalizarParaComparacao((b.autores || []).join(' '));
    const comparacaoAutores = autoresA.localeCompare(autoresB, 'pt-BR');
    if (comparacaoAutores !== 0) return comparacaoAutores;

    return String(a.titulo || '').localeCompare(String(b.titulo || ''), 'pt-BR');
  });
}

function chaveAutoriaParaReferencia(fonte) {
  return JSON.stringify((fonte.autores || []).map(nome => normalizarParaComparacao(nome)));
}

function aplicarSufixosAno(fontes) {
  const ordenadas = ordenarFontesBibliografia(fontes);
  const grupos = new Map();
  for (const fonte of ordenadas) {
    const chaveAutores = chaveAutoriaParaReferencia(fonte);
    const chave = chaveAutores + '::' + String(fonte.ano || '');
    if (!grupos.has(chave)) grupos.set(chave, []);
    grupos.get(chave).push(fonte);
  }

  return ordenadas.map(fonte => {
    const chaveAutores = chaveAutoriaParaReferencia(fonte);
    const chave = chaveAutores + '::' + String(fonte.ano || '');
    const grupo = grupos.get(chave) || [];
    const indice = grupo.findIndex(item =>
      (item.openAlexId && fonte.openAlexId && item.openAlexId === fonte.openAlexId) ||
      (item.titulo && fonte.titulo && item.titulo === fonte.titulo)
    );
    const sufixo = grupo.length > 1 && indice >= 0
      ? String.fromCharCode(97 + indice)
      : '';
    return { ...fonte, anoReferencia: String(fonte.ano || 's.d.') + sufixo };
  });
}

function normalizarAutorParaCitacao(nome) {
  const partes = String(nome || '').trim().split(/\s+/).filter(Boolean);
  if (!partes.length) return '';
  const sobrenomeOriginal = partes[partes.length - 1];
  const sobrenome = sobrenomeOriginal === sobrenomeOriginal.toLocaleUpperCase('pt-BR')
    ? sobrenomeOriginal.charAt(0).toLocaleUpperCase('pt-BR') + sobrenomeOriginal.slice(1).toLocaleLowerCase('pt-BR')
    : sobrenomeOriginal.charAt(0).toLocaleUpperCase('pt-BR') + sobrenomeOriginal.slice(1);
  return sobrenome;
}

function formatarCitacao(fonte, todasFontes = []) {
  const autores = Array.isArray(fonte.autores) ? fonte.autores : [];
  if (!autores.length) return '(Autoria não identificada, ' + (fonte.ano || 's.d.') + ')';

  const sobrenomes = autores.map(normalizarAutorParaCitacao).filter(Boolean);
  if (!sobrenomes.length) return '(Autoria não identificada, ' + (fonte.ano || 's.d.') + ')';

  const mesmoAutorEAno = (todasFontes || []).filter(item =>
    String(item.ano || '') === String(fonte.ano || '') &&
    chaveAutoriaParaReferencia(item) === chaveAutoriaParaReferencia(fonte)
  );
  const ordenadas = mesmoAutorEAno.slice().sort((a, b) =>
    String(a.titulo || '').localeCompare(String(b.titulo || ''), 'pt-BR')
  );
  const indice = ordenadas.findIndex(item =>
    (item.openAlexId && fonte.openAlexId && item.openAlexId === fonte.openAlexId) ||
    (item.titulo && fonte.titulo && item.titulo === fonte.titulo)
  );
  const sufixoAno = ordenadas.length > 1 && indice >= 0
    ? String.fromCharCode(97 + indice)
    : '';

  const autor = sobrenomes.length >= 4
    ? sobrenomes[0] + ' et al.'
    : sobrenomes.join('; ');
  return '(' + autor + ', ' + (fonte.ano || 's.d.') + sufixoAno + ')';
}

function substituirMarcadores(texto, fontes) {
  return String(texto || '').replace(/\[F(\d+)\]/g, (marcador, numero) => {
    const idFonte = 'F' + Number(numero);
    const fonte = fontes.find(item => item.idFonte === idFonte);
    return fonte ? formatarCitacao(fonte, fontes) : '[MARCADOR DE FONTE INVÁLIDO]';
  });
}

function limparJson(texto) {
  return String(texto || '')
    .trim()
    .replace(/^\x60{3}(?:json)?\s*/i, '')
    .replace(/\s*\x60{3}$/i, '')
    .trim();
}

async function repararJsonMalformado(ai, respostaOriginal, fontesText, maxOutputTokens, etapa) {
  const conteudoOriginal = String(respostaOriginal || '').trim();
  if (!conteudoOriginal) throw new Error('A resposta da IA veio vazia em ' + etapa + '.');

  console.warn('⚠️ JSON inválido em ' + etapa + '; solicitando reconstrução estruturada sem alterar os dados das fontes.');
  const reparo = await gerarConteudoGeminiComRetry(ai, {
    contents: [
      'Reconstrua o conteúdo abaixo como um único objeto JSON válido, completo e compatível com o formato solicitado.',
      'A resposta anterior pode ter sido truncada ou conter aspas/quebras de linha inválidas. Corrija a sintaxe JSON, escape corretamente caracteres de string e complete somente conteúdo que esteja explicitamente sustentado pelo material fornecido.',
      'Não invente autores, resultados, dados, citações, trechos literais, referências ou identificadores. Preserve os marcadores [F#] e reconstrua o array evidencias somente com os dados existentes e os textos das fontes.',
      'Se o conteúdo não puder ser completado com segurança, retorne um JSON válido com as seções textuais disponíveis, inclua limitacoes explicando o que faltou e não crie evidências ausentes.',
      'Responda somente JSON válido, sem markdown ou explicações.',
      'RESPOSTA ANTERIOR:',
      conteudoOriginal,
      'FONTES ORIGINAIS:',
      fontesText
    ].join('\n'),
    config: {
      responseMimeType: 'application/json',
      temperature: 0,
      maxOutputTokens: obterLimiteReparoJson(maxOutputTokens)
    }
  }, 'reparação de JSON malformado: ' + etapa);

  const textoReparado = limparJson(reparo && reparo.text);
  try {
    return JSON.parse(textoReparado);
  } catch (error) {
    console.error('❌ JSON continuou inválido após reconstrução:', {
      etapa,
      ...obterDiagnosticoRespostaGemini(reparo),
      tamanhoResposta: textoReparado.length,
      erro: error.message
    });
    throw new Error('A IA não conseguiu reconstruir um JSON válido em ' + etapa + '. Nenhum documento foi liberado.');
  }
}

function validarVinculoDeEvidencias(dados, fontes) {
  const idsValidos = new Set(fontes.map(f => f.idFonte));
  const marcadoresEncontrados = new Set();
  const secoesTextuais = [
    'introducao', 'problemaPesquisa', 'objetivos',
    'fundamentacaoTeorica', 'metodologia', 'discussao', 'conclusao'
  ];
  // A conclusão pode sintetizar objetivo, percurso e limitações já discutidos
  // sem introduzir uma nova afirmação empírica. Afirmações factuais novas
  // continuam obrigadas a usar [F#] e a passar pela auditoria de evidências.
  const secoesQueExigemCitacao = new Set([
    'introducao', 'fundamentacaoTeorica', 'discussao'
  ]);

  for (const secao of secoesTextuais) {
    const paragrafos = Array.isArray(dados[secao]) ? dados[secao] : [];
    for (const paragrafo of paragrafos) {
      const texto = String(paragrafo || '');
      const marcadores = texto.match(/\[F\d+\]/g) || [];
      const contemCitacaoAutorData = /\([^)]{1,100}\b(?:19|20)\d{2}[a-z]?\s*\)/i.test(texto);

      if (secoesQueExigemCitacao.has(secao) && marcadores.length === 0) {
        throw new Error('O parágrafo da seção ' + secao + ' não possui marcador de fonte. Toda afirmação acadêmica nessa seção precisa estar vinculada a um estudo recuperado.');
      }

      if (contemCitacaoAutorData) {
        throw new Error(
          'A IA escreveu uma citação autor-data diretamente, em vez de usar somente os marcadores [F#]. ' +
          'A citação foi bloqueada para impedir autores ou anos não vinculados ao catálogo de fontes.'
        );
      }

      for (const marcador of marcadores) {
        const numero = Number(marcador.match(/\d+/)[0]);
        const id = 'F' + numero;
        if (!idsValidos.has(id)) {
          throw new Error('A IA citou uma fonte inexistente (' + marcador + '). O texto foi bloqueado.');
        }
        marcadoresEncontrados.add(id);
      }
    }
  }

  if (marcadoresEncontrados.size === 0) {
    throw new Error('A IA não vinculou nenhuma afirmação acadêmica às fontes recuperadas. A geração foi bloqueada para não produzir fundamentação sem evidências.');
  }

  return marcadoresEncontrados;
}

function normalizarParaComparacao(texto) {
  return String(texto || '')
    // NFKC recompõe ligaturas comuns em PDFs (ex.: ﬁ -> fi) e uniformiza
    // caracteres de compatibilidade antes de remover acentos.
    .normalize('NFKC')
    // Extratores de PDF podem quebrar uma palavra com hífen no fim da linha.
    // Recompõe somente a quebra tipográfica; não remove hífens internos.
    .replace(/[-\u2010\u2011]\s*(?:\r\n|\r|\n)\s*(?=[\p{L}\p{N}])/gu, '')
    .replace(/\u00ad/gu, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function selecionarTrechosRelevantes(texto, tema, objetivo, limite = 12000) {
  const conteudo = String(texto || '');
  if (conteudo.length <= limite) return conteudo;
  const termos = [...new Set(
    (normalizarParaComparacao(String(tema || '') + ' ' + String(objetivo || '')).match(/[\p{L}\p{N}]{4,}/gu) || [])
  )];
  const janela = 1800;
  const passo = 1200;
  const blocos = [];
  for (let inicio = 0; inicio < conteudo.length; inicio += passo) {
    const trecho = conteudo.slice(inicio, inicio + janela);
    const normalizado = normalizarParaComparacao(trecho);
    const pontuacao = termos.reduce((total, termo) => total + (normalizado.includes(termo) ? 1 : 0), 0);
    blocos.push({ inicio, trecho, pontuacao });
  }
  const selecionados = [];
  let tamanho = 0;
  for (const bloco of blocos.sort((a, b) => b.pontuacao - a.pontuacao || a.inicio - b.inicio)) {
    if (selecionados.some(item => Math.abs(item.inicio - bloco.inicio) < janela)) continue;
    if (tamanho + bloco.trecho.length > limite) continue;
    selecionados.push(bloco);
    tamanho += bloco.trecho.length;
    if (tamanho >= limite - janela) break;
  }
  if (!selecionados.length) return conteudo.slice(0, limite);
  return selecionados.sort((a, b) => a.inicio - b.inicio)
    .map(item => '[Trecho do artigo, posição aproximada ' + item.inicio + ']\n' + item.trecho)
    .join('\n\n');
}

/**
 * Reduz o contexto enviado ao modelo durante a correção, mantendo o trecho
 * literal e sua vizinhança. A fonte original continua sendo usada na validação.
 */
function selecionarContextoCorrecaoEvidencia(texto, trechoLiteral, afirmacao, limiteCaracteres = 3000) {
  const conteudo = String(texto || '');
  const limite = Math.max(800, Math.min(5000, Number(limiteCaracteres) || 3000));
  if (conteudo.length <= limite) return conteudo;

  const trecho = String(trechoLiteral || '').trim();
  const indice = trecho
    ? conteudo.toLocaleLowerCase('pt-BR').indexOf(trecho.toLocaleLowerCase('pt-BR'))
    : -1;

  if (indice >= 0) {
    const espaco = Math.max(0, limite - trecho.length);
    const inicio = Math.max(0, indice - Math.floor(espaco * 0.4));
    const fim = Math.min(conteudo.length, inicio + limite);
    const inicioFinal = Math.max(0, fim - limite);
    return (inicioFinal > 0 ? '[... contexto anterior omitido ...]\n' : '') +
      conteudo.slice(inicioFinal, fim) +
      (fim < conteudo.length ? '\n[... contexto posterior omitido ...]' : '');
  }

  // PDFs podem alterar espaços/hífens na extração; nesse caso selecionamos
  // passagens lexicalmente relacionadas sem fabricar ou parafrasear a fonte.
  return selecionarTrechosRelevantes(conteudo, afirmacao || trecho, '', limite);
}

function preservarMarcadoresOriginais(paragrafoCorrigido, paragrafoOriginal) {
  // Marcadores [F#] são IDs internos: a IA não pode criar, trocar ou remover vínculos.
  const marcadores = [...new Set(String(paragrafoOriginal || '').match(/\[F\d+\]/g) || [])];
  const texto = String(paragrafoCorrigido || '')
    .replace(/\[F\d+\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return marcadores.length ? texto + ' ' + marcadores.join(' ') : texto;
}

function normalizarParagrafoEvidencia(paragrafo) {
  // O modelo pode omitir ou reposicionar o marcador [F#] ao repetir o parágrafo
  // no objeto de evidência. O vínculo com a fonte continua sendo validado à parte.
  return normalizarParaComparacao(String(paragrafo || '').replace(/\[F\d+\]/g, ' '));
}

function chaveParagrafoFonte(paragrafo, fonteId) {
  return normalizarParagrafoEvidencia(paragrafo) + '::' + fonteId;
}

function limitarTrechoLiteral(trecho, limitePalavras = 25) {
  const texto = String(trecho || '').trim();
  const palavras = [...texto.matchAll(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu)];
  if (palavras.length <= limitePalavras) return texto;
  // Mantém uma passagem contínua e literal; a auditoria semântica posterior
  // ainda precisa confirmar que o excerto sustenta diretamente a afirmação.
  const fim = palavras[limitePalavras - 1].index + palavras[limitePalavras - 1][0].length;
  return texto.slice(0, fim).trim();
}

/**
 * Recupera um excerto literalmente existente no conteúdo da fonte.
 * A seleção é apenas lexical; a auditoria semântica obrigatória decide se
 * o excerto realmente sustenta a afirmação. Nunca cria ou reescreve palavras.
 */
function selecionarTrechoLiteralDaFonte(paragrafo, textoFonte, limitePalavras = 25) {
  const termosAfirmacao = new Set(
    normalizarParaComparacao(paragrafo).split(' ').filter(termo => termo.length >= 4)
  );
  if (!termosAfirmacao.size) return null;

  const conteudo = String(textoFonte || '')
    // Recompõe palavras quebradas por hífen no fim da linha antes de
    // achatar o texto. Se a quebra for removida antes, a palavra fica
    // artificialmente separada e o próprio validador deixa de reconhecê-la.
    .replace(/[-\u2010\u2011]\s*(?:\r\n|\r|\n)\s*(?=[\p{L}\p{N}])/gu, '');
  const sentencas = conteudo
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?;])\s+/u)
    .map(item => item.trim())
    .filter(Boolean);
  const candidatas = [];

  for (const sentenca of sentencas) {
    const palavras = [...sentenca.matchAll(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu)];
    if (palavras.length < 3) continue;
    const tamanhos = palavras.length <= limitePalavras
      ? [palavras.length]
      : Array.from({ length: palavras.length - limitePalavras + 1 }, (_, i) =>
          i % 4 === 0 || i === palavras.length - limitePalavras ? limitePalavras : 0
        ).filter(Boolean);
    for (const tamanho of tamanhos) {
      const maxInicio = Math.max(0, palavras.length - tamanho);
      const passos = tamanho === palavras.length ? [0] :
        Array.from({ length: Math.floor(maxInicio / 4) + 1 }, (_, i) => i * 4)
          .concat(maxInicio % 4 ? [maxInicio] : []);
      for (const inicio of passos) {
        const primeiro = palavras[inicio];
        const ultimo = palavras[inicio + tamanho - 1];
        const trecho = sentenca.slice(primeiro.index, ultimo.index + ultimo[0].length).trim();
        const termosTrecho = [...new Set(normalizarParaComparacao(trecho).split(' ').filter(t => t.length >= 4))];
        const correspondencias = termosTrecho.filter(termo => termosAfirmacao.has(termo)).length;
        if (correspondencias < 2) continue;
        candidatas.push({
          trecho,
          correspondencias,
          proporcao: termosTrecho.length ? correspondencias / termosTrecho.length : 0,
          palavras: tamanho
        });
      }
    }
  }

  candidatas.sort((a, b) =>
    b.correspondencias - a.correspondencias ||
    b.proporcao - a.proporcao ||
    a.palavras - b.palavras
  );
  return candidatas[0]?.trecho || null;
}

function resolverParagrafoEvidencia(paragrafoInformado, fonteId, paragrafosComCitacao, secaoPreferida = null) {
  const chaveExata = chaveParagrafoFonte(paragrafoInformado, fonteId);
  if (paragrafosComCitacao.has(chaveExata)) {
    return { chave: chaveExata, registro: paragrafosComCitacao.get(chaveExata) };
  }

  const tokensInformados = normalizarParagrafoEvidencia(paragrafoInformado)
    .split(' ').filter(token => token.length >= 3);
  if (tokensInformados.length < 5) return null;
  const conjuntoInformado = new Set(tokensInformados);
  const candidatos = [];
  for (const [chave, registro] of paragrafosComCitacao) {
    if (registro.fonteId !== fonteId) continue;
    if (secaoPreferida && registro.secao !== secaoPreferida) continue;
    const conjuntoCandidato = new Set(
      normalizarParagrafoEvidencia(registro.paragrafo).split(' ').filter(token => token.length >= 3)
    );
    if (conjuntoCandidato.size < 5) continue;
    let intersecao = 0;
    for (const token of conjuntoInformado) if (conjuntoCandidato.has(token)) intersecao += 1;
    // Contenção: a cópia do modelo pode ser parcial, portanto a diferença
    // de comprimento não deve reduzir a pontuação de uma correspondência.
    const similaridade = intersecao / Math.min(conjuntoInformado.size, conjuntoCandidato.size);
    if (similaridade >= 0.65) candidatos.push({ chave, registro, similaridade });
  }
  candidatos.sort((a, b) => b.similaridade - a.similaridade);
  if (!candidatos.length) return null;
  if (candidatos.length > 1 && candidatos[0].similaridade - candidatos[1].similaridade < 0.15) return null;
  return { chave: candidatos[0].chave, registro: candidatos[0].registro };
}

function pontuarTrechoParaAfirmacao(paragrafo, trecho) {
  const termosAfirmacao = new Set(
    normalizarParagrafoEvidencia(paragrafo).split(' ').filter(termo => termo.length >= 4)
  );
  const termosTrecho = [...new Set(
    normalizarParaComparacao(trecho).split(' ').filter(termo => termo.length >= 4)
  )];
  const correspondencias = termosTrecho.filter(termo => termosAfirmacao.has(termo)).length;
  return {
    correspondencias,
    proporcao: termosTrecho.length ? correspondencias / termosTrecho.length : 0,
    palavras: (String(trecho).match(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu) || []).length
  };
}

function compararPontuacoesTrecho(a, b) {
  if (!b) return 1;
  if (a.correspondencias !== b.correspondencias) return a.correspondencias - b.correspondencias;
  if (Math.abs(a.proporcao - b.proporcao) > 0.0001) return a.proporcao - b.proporcao;
  return a.palavras - b.palavras;
}

function validarEvidenciasTextuais(dados, fontes) {
  if (!Array.isArray(dados.evidencias) || !dados.evidencias.length) {
    throw new Error('A IA não forneceu trechos de evidência rastreáveis. Nenhuma afirmação acadêmica será tratada como comprovada.');
  }

  const paragrafosComCitacao = new Map();
  const secoes = [
    'introducao', 'problemaPesquisa', 'objetivos',
    'fundamentacaoTeorica', 'metodologia', 'discussao', 'conclusao'
  ];
  for (const secao of secoes) {
    for (const [indiceParagrafo, paragrafo] of (dados[secao] || []).entries()) {
      const marcadores = String(paragrafo).match(/\[F\d+\]/g) || [];
      for (const marcador of marcadores) {
        const fonteId = 'F' + Number(marcador.match(/\d+/)[0]);
        const chave = chaveParagrafoFonte(paragrafo, fonteId);
        paragrafosComCitacao.set(chave, {
          paragrafo: String(paragrafo),
          fonteId,
          secao,
          indiceParagrafo
        });
      }
    }
  }

  const evidenciasValidadas = new Map();
  const pontuacoesEvidencia = new Map();
  for (const evidencia of dados.evidencias) {
    if (!evidencia || typeof evidencia.fonteId !== 'string' || typeof evidencia.trecho !== 'string') {
      throw new Error('A estrutura de evidências retornada pela IA está incompleta.');
    }
    const fonteMatch = evidencia.fonteId.match(/^F(\d+)$/i);
    if (!fonteMatch) {
      throw new Error('A evidência contém um identificador de fonte inválido.');
    }
    const fonteId = 'F' + Number(fonteMatch[1]);
    let correspondencia = null;

    // Identificador canônico emitido pelo próprio mapa de parágrafos. Como é
    // copiado literalmente do mapa, evita depender de índices recontados pelo
    // modelo ou de cópias truncadas do parágrafo.
    if (typeof evidencia.idParagrafo === 'string') {
      const matchId = evidencia.idParagrafo.match(/^([A-Za-z]+):(\d+)$/);
      if (matchId && secoes.includes(matchId[1])) {
        const secaoId = matchId[1];
        const indiceId = Number(matchId[2]);
        const paragrafoId = Array.isArray(dados[secaoId]) ? dados[secaoId][indiceId] : null;
        if (typeof paragrafoId === 'string' &&
            (paragrafoId.match(/\[F\d+\]/g) || []).includes('[' + fonteId + ']')) {
          const chaveId = chaveParagrafoFonte(paragrafoId, fonteId);
          correspondencia = { chave: chaveId, registro: paragrafosComCitacao.get(chaveId) };
        }
      }
    }

    // Preferência secundária pelo vínculo estrutural (seção + índice), que evita depender
    // da cópia literal de parágrafos longos feita pelo modelo.
    if (!correspondencia && typeof evidencia.secao === 'string' && Number.isInteger(evidencia.indiceParagrafo)) {
      const secoesPermitidas = new Set(secoes);
      const lista = secoesPermitidas.has(evidencia.secao) ? dados[evidencia.secao] : null;
      const paragrafoIndexado = Array.isArray(lista) ? lista[evidencia.indiceParagrafo] : null;
      const marcadorEsperado = '[' + fonteId + ']';
      if (typeof paragrafoIndexado === 'string' &&
          evidencia.indiceParagrafo >= 0 &&
          paragrafoIndexado.match(/\[F\d+\]/g)?.includes(marcadorEsperado)) {
        const chaveIndexada = chaveParagrafoFonte(paragrafoIndexado, fonteId);
        // O índice estrutural é o vínculo primário definido no prompt. A cópia
        // textual é apenas uma conferência auxiliar: modelos podem truncá-la ou
        // reescrevê-la. A afirmação efetivamente auditada será sempre o parágrafo
        // canônico do índice, e a auditoria semântica posterior pode reprová-la.
        if (paragrafosComCitacao.has(chaveIndexada)) {
          correspondencia = { chave: chaveIndexada, registro: paragrafosComCitacao.get(chaveIndexada) };
        }
      }
    }

    // Recuperação segura de erro de índice zero-based/um-based:
    // examine somente os dois vizinhos imediatos na MESMA seção e aceite
    // apenas se exatamente um deles contiver o marcador da mesma fonte.
    // Isso corrige o deslocamento de uma posição sem escolher entre vários
    // parágrafos nem alterar a fonte citada.
    if (!correspondencia && typeof evidencia.paragrafo !== 'string' &&
        typeof evidencia.secao === 'string' &&
        secoes.includes(evidencia.secao) && Number.isInteger(evidencia.indiceParagrafo)) {
      const lista = dados[evidencia.secao];
      const candidatosAdjacentes = [-1, 1]
        .map(deslocamento => evidencia.indiceParagrafo + deslocamento)
        .filter(indice => indice >= 0 && Array.isArray(lista) && indice < lista.length)
        .map(indice => ({ indice, paragrafo: lista[indice] }))
        .filter(item => typeof item.paragrafo === 'string' &&
          (item.paragrafo.match(/\[F\d+\]/g) || []).includes('[' + fonteId + ']'));
      if (candidatosAdjacentes.length === 1) {
        const item = candidatosAdjacentes[0];
        const chaveAdjacente = chaveParagrafoFonte(item.paragrafo, fonteId);
        correspondencia = { chave: chaveAdjacente, registro: paragrafosComCitacao.get(chaveAdjacente) };
      }
    }

    // Se o índice estrutural vier incorreto, só tente recuperar quando o
    // modelo também devolver o texto do parágrafo. A recuperação é exata ou
    // muito próxima, única e restrita à mesma fonte; nunca associa por fonte
    // isoladamente quando há mais de um candidato.
    const possuiIndiceEstrutural = typeof evidencia.secao === 'string' &&
      secoes.includes(evidencia.secao) &&
      Number.isInteger(evidencia.indiceParagrafo);
    if (!correspondencia && possuiIndiceEstrutural && typeof evidencia.paragrafo === 'string') {
      // Primeiro respeita a seção informada. Se o modelo informou uma seção
      // errada, permite uma recuperação global somente por texto único e para
      // a mesma fonte. O candidato continua sujeito à validação literal e à
      // auditoria semântica; nunca se associa apenas pela fonte.
      correspondencia = resolverParagrafoEvidencia(evidencia.paragrafo, fonteId, paragrafosComCitacao, evidencia.secao);
      if (!correspondencia) {
        correspondencia = resolverParagrafoEvidencia(evidencia.paragrafo, fonteId, paragrafosComCitacao);
      }
    }
    // Compatibilidade com modelos que omitem os campos estruturais:
    // só recupera automaticamente se existir exatamente um parágrafo ainda
    // não vinculado para a mesma fonte em todo o documento. Nunca troca a fonte.
    if (!correspondencia && typeof evidencia.paragrafo !== 'string') {
      // A recuperação por exclusividade só é segura quando o modelo não enviou
      // uma cópia textual para conferência. Se o texto foi informado, ele deve
      // corresponder a uma candidata; não podemos ignorar uma divergência e
      // escolher o único parágrafo restante apenas por exclusão.
      const candidatosEstruturais = [...paragrafosComCitacao.entries()].filter(([chave, registro]) =>
        registro.fonteId === fonteId && !evidenciasValidadas.has(chave)
      );
      if (candidatosEstruturais.length === 1) {
        const [chave, registro] = candidatosEstruturais[0];
        correspondencia = { chave, registro };
      }
    }

    // Compatibilidade com respostas antigas: só aceita cópia exata ou
    // correspondência textual única e muito próxima.
    if (!correspondencia && !possuiIndiceEstrutural && typeof evidencia.paragrafo === 'string') {
      // Só usa busca global por texto nos formatos legados sem índice estrutural.
      // Se o modelo forneceu seção/índice, não atravessa seções procurando
      // outro parágrafo parecido depois de falhar na seção indicada.
      correspondencia = resolverParagrafoEvidencia(evidencia.paragrafo, fonteId, paragrafosComCitacao);
    }
    if (!correspondencia) {
      const secaoInformada = typeof evidencia.secao === 'string' ? evidencia.secao : 'ausente';
      const indiceInformado = Number.isInteger(evidencia.indiceParagrafo) ? String(evidencia.indiceParagrafo) : 'ausente';
      const candidatosFonte = [...paragrafosComCitacao.values()].filter(registro => registro.fonteId === fonteId).length;
      throw new Error('A evidência ' + fonteId + ' não pôde ser vinculada com segurança: seção=' +
        secaoInformada + ', índice=' + indiceInformado + ', parágrafo=' +
        (typeof evidencia.paragrafo === 'string' ? 'informado' : 'ausente') +
        ', parágrafos citados para essa fonte=' + candidatosFonte +
        '. A fonte e o trecho literal não foram alterados.');
    }
    const chave = correspondencia.chave;
    const fonte = fontes.find(item => item.idFonte === fonteId);
    const textoBase = fonte && (fonte.textoCompleto || fonte.resumo);
    if (!fonte || !textoBase) {
      throw new Error('A fonte ' + fonteId + ' não possui texto completo nem resumo verificável. Ela não pode sustentar afirmações.');
    }
    let trechoLiteral = limitarTrechoLiteral(evidencia.trecho, 25);
    let trechoNormalizado = normalizarParaComparacao(trechoLiteral);
    let textoNormalizado = normalizarParaComparacao(textoBase);
    let quantidadePalavrasTrecho = (trechoLiteral.match(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu) || []).length;
    const trechoExisteNaFonte = quantidadePalavrasTrecho >= 3 &&
      trechoNormalizado.length >= 15 &&
      (' ' + textoNormalizado + ' ').includes(' ' + trechoNormalizado + ' ');
    if (!trechoExisteNaFonte) {
      // Não confiar no excerto inventado/parafraseado pelo modelo: recuperar
      // uma sequência literal do texto real da mesma fonte. A auditoria
      // semântica posterior continua obrigatória e pode reprovar a afirmação.
      const trechoRecuperado = selecionarTrechoLiteralDaFonte(
        paragrafosComCitacao.get(chave).paragrafo,
        textoBase,
        25
      );
      if (!trechoRecuperado) {
        throw new Error('O trecho atribuído à fonte ' + fonteId + ' não foi localizado e não existe excerto literal suficientemente relacionado no texto recuperado. A afirmação foi bloqueada.');
      }
      console.warn('⚠️ Excerto literal do modelo não localizado para ' + fonteId +
        '; usando passagem extraída deterministicamente da mesma fonte para auditoria semântica.');
      trechoLiteral = trechoRecuperado;
      trechoNormalizado = normalizarParaComparacao(trechoLiteral);
      textoNormalizado = normalizarParaComparacao(textoBase);
      quantidadePalavrasTrecho = (trechoLiteral.match(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu) || []).length;
    }
    if (quantidadePalavrasTrecho < 3 || quantidadePalavrasTrecho > 25 ||
        !(' ' + textoNormalizado + ' ').includes(' ' + trechoNormalizado + ' ')) {
      throw new Error('O trecho literal da fonte ' + fonteId + ' não passou pela conferência textual. A afirmação foi bloqueada.');
    }
    let indiceTrecho = textoBase.toLowerCase().indexOf(trechoLiteral.toLowerCase());
    if (indiceTrecho < 0) {
      // Se a correspondência dependeu de normalização de PDF, estima a posição
      // equivalente no texto original para enviar contexto próximo à auditoria.
      const indiceNormalizado = textoNormalizado.indexOf(trechoNormalizado);
      if (indiceNormalizado >= 0) {
        indiceTrecho = Math.round(
          indiceNormalizado * textoBase.length / Math.max(1, textoNormalizado.length)
        );
      }
    }
    const inicioContexto = indiceTrecho >= 0 ? Math.max(0, indiceTrecho - 3500) : 0;
    const fimContexto = indiceTrecho >= 0
      ? Math.min(textoBase.length, indiceTrecho + trechoLiteral.length + 4500)
      : Math.min(textoBase.length, 18000);
    const evidenciaCandidata = {
      paragrafo: paragrafosComCitacao.get(chave).paragrafo,
      afirmacao: String(evidencia.afirmacao || '').trim(),
      fonteId,
      trecho: trechoLiteral,
      textoFonte: textoBase.slice(inicioContexto, fimContexto),
      statusTextoCompleto: fonte.statusTextoCompleto || 'Somente resumo disponível',
      titulo: fonte.titulo
    };
    const pontuacaoCandidata = pontuarTrechoParaAfirmacao(evidenciaCandidata.afirmacao, trechoLiteral);

    if (evidenciasValidadas.has(chave)) {
      const pontuacaoAnterior = pontuacoesEvidencia.get(chave);
      // O modelo pode fornecer dois trechos literais diferentes para a mesma
      // afirmação e fonte. Isso não cria duas afirmações: conservamos um único
      // trecho, priorizando o que compartilha mais termos com a afirmação.
      // A auditoria semântica posterior continua obrigatória e pode reprovar.
      if (compararPontuacoesTrecho(pontuacaoCandidata, pontuacaoAnterior) > 0) {
        evidenciasValidadas.set(chave, evidenciaCandidata);
        pontuacoesEvidencia.set(chave, pontuacaoCandidata);
      }
      continue;
    }
    evidenciasValidadas.set(chave, evidenciaCandidata);
    pontuacoesEvidencia.set(chave, pontuacaoCandidata);
  }

  for (const [chave] of paragrafosComCitacao) {
    if (!evidenciasValidadas.has(chave)) {
      throw new Error('Uma afirmação citada não possui trecho literal de apoio correspondente. A geração foi bloqueada.');
    }
  }
  return [...evidenciasValidadas.values()];
}

async function verificarSustentacaoSemantica(ai, evidencias) {
  const lote = evidencias.map((item, indice) => ({
    indice,
    afirmacao: String(item.afirmacao || item.paragrafo).replace(/\[F\d+\]/g, '').trim(),
    tituloDaFonte: item.titulo,
    trechoLiteralDaFonte: item.trecho,
    textoDisponivelParaConferencia: item.textoFonte,
    situacaoDoTexto: item.statusTextoCompleto
  }));

  const prompt = [
    'Você é um avaliador metodológico rigoroso. Verifique se o trecho literal e o texto acadêmico disponibilizado realmente sustentam a afirmação. O material pode ser artigo integral de PDF aberto ou apenas resumo; considere a situação informada.',
    'Não considere mera coincidência de palavras como sustentação. Avalie sujeito, população/contexto, variável, direção do resultado, modalidade e limites do que foi observado.',
    'Classifique como "sustentada" somente quando o trecho e o conteúdo efetivamente disponibilizado (texto integral ou resumo, conforme indicado) apoiarem diretamente a afirmação sem extrapolação.',
    'Use "parcial" se apoiar apenas parte da afirmação, ou "nao_sustentada" se não apoiar, contradizer ou não permitir concluir.',
    'Não complete lacunas com conhecimento externo. Na dúvida, use "parcial". Não confunda confirmação de DOI/metadados com prova de sustentação científica.',
    'Retorne somente JSON válido no formato: {"avaliacoes":[{"indice":0,"status":"sustentada|parcial|nao_sustentada","justificativa":"explicação curta baseada no texto"}]}.',
    'EVIDÊNCIAS PARA AUDITORIA:',
    JSON.stringify(lote)
  ].join('\n');

  const response = await gerarConteudoGeminiComRetry(ai, {
    contents: prompt,
    config: {
      responseMimeType: 'application/json',
      temperature: 0
    }
  }, 'auditoria semântica das evidências');

  let resultado;
  try {
    resultado = JSON.parse(limparJson(response && response.text));
  } catch {
    throw new Error('Não foi possível validar semanticamente a relação entre as afirmações e os estudos. A geração foi interrompida por segurança.');
  }
  if (!resultado || !Array.isArray(resultado.avaliacoes) ||
      resultado.avaliacoes.length !== evidencias.length) {
    throw new Error('A auditoria de evidências retornou uma avaliação incompleta. Nenhum documento será liberado.');
  }

  const indicesRecebidos = new Set();
  const porIndice = new Map();
  for (const item of resultado.avaliacoes) {
    if (!item || !Number.isInteger(item.indice) ||
        item.indice < 0 || item.indice >= evidencias.length ||
        indicesRecebidos.has(item.indice)) {
      throw new Error('A auditoria de evidências retornou índices inválidos ou repetidos. Nenhum documento será liberado.');
    }
    if (!['sustentada', 'parcial', 'nao_sustentada'].includes(item.status) ||
        typeof item.justificativa !== 'string' ||
        item.justificativa.trim().length < 12) {
      throw new Error('A auditoria de evidências retornou uma classificação ou justificativa inválida. Nenhum documento será liberado.');
    }
    indicesRecebidos.add(item.indice);
    porIndice.set(item.indice, item);
  }

  return evidencias.map((_, indice) => porIndice.get(indice));
}

function diagnosticarSecoes(dados) {
  const problemas = [];
  const obrigatorias = [
    'introducao',
    'problemaPesquisa',
    'objetivos',
    'fundamentacaoTeorica',
    'metodologia',
    'discussao',
    'conclusao',
    'evidencias'
  ];
  const auxiliaresOpcionais = ['limitacoes', 'verificacoes'];
  const permitidas = new Set([...obrigatorias, ...auxiliaresOpcionais]);

  if (!dados || typeof dados !== 'object' || Array.isArray(dados)) {
    return ['a resposta não é um objeto JSON'];
  }

  const chaves = Object.keys(dados);
  const ausentes = obrigatorias.filter(chave => !chaves.includes(chave));
  const extras = chaves.filter(chave => !permitidas.has(chave));
  if (ausentes.length) problemas.push('chaves obrigatórias ausentes: ' + ausentes.join(', '));
  if (extras.length) problemas.push('chaves não permitidas: ' + extras.join(', '));

  const secoesTexto = obrigatorias.filter(chave => chave !== 'evidencias');
  for (const chave of secoesTexto) {
    const valor = dados[chave];
    if (!Array.isArray(valor) || valor.length === 0) {
      problemas.push(chave + ': deve ser um array não vazio');
      continue;
    }
    const invalidos = valor
      .map((paragrafo, indice) => ({ paragrafo, indice }))
      .filter(item => typeof item.paragrafo !== 'string' || item.paragrafo.trim().length < 20);
    if (invalidos.length) {
      problemas.push(chave + ': ' + invalidos.length + ' parágrafo(s) não textual(is) ou com menos de 20 caracteres');
    }
  }

  if (!Array.isArray(dados.evidencias) || dados.evidencias.length === 0) {
    problemas.push('evidencias: deve ser um array não vazio');
  } else {
    const invalidas = [];
    const marcadoresPorParagrafo = new Map();
    for (const secao of secoesTexto) {
      const paragrafos = Array.isArray(dados[secao]) ? dados[secao] : [];
      paragrafos.forEach((paragrafo, indiceParagrafo) => {
        const marcadores = String(paragrafo || '').match(/\[F\d+\]/g) || [];
        for (const marcador of marcadores) {
          const fonteId = 'F' + Number(marcador.match(/\d+/)[0]);
          marcadoresPorParagrafo.set(secao + ':' + indiceParagrafo + ':' + fonteId, {
            secao, indiceParagrafo, fonteId, paragrafo: String(paragrafo)
          });
        }
      });
    }
    // Mapa canônico reutilizado pela validação textual. A validação estrutural
    // deve aceitar a mesma recuperação conservadora já usada por
    // validarEvidenciasTextuais: mesma fonte, correspondência única e alta
    // similaridade do parágrafo. Isso corrige divergências de cópia/índice
    // sem criar evidências nem alterar trechos literais.
    const paragrafosCanonicos = new Map();
    for (const registro of marcadoresPorParagrafo.values()) {
      const chave = chaveParagrafoFonte(registro.paragrafo, registro.fonteId);
      paragrafosCanonicos.set(chave, registro);
    }

    const paresComEvidencia = new Set();
    dados.evidencias.forEach((item, indice) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        invalidas.push(indice + ' (item não é objeto)');
        return;
      }
      const camposAusentes = [];
      const fonteMatch = typeof item.fonteId === 'string' && item.fonteId.match(/^F(\d+)$/i);
      const fonteId = fonteMatch ? 'F' + Number(fonteMatch[1]) : null;
      if (!fonteId) camposAusentes.push('fonteId válido');
      if (typeof item.trecho !== 'string' || !item.trecho.trim()) camposAusentes.push('trecho');
      if (typeof item.afirmacao !== 'string' || !item.afirmacao.trim()) camposAusentes.push('afirmacao específica');
      let local = null;
      if (typeof item.idParagrafo === 'string') {
        const idMatch = item.idParagrafo.match(/^([A-Za-z]+):(\d+)$/);
        if (idMatch && secoesTexto.includes(idMatch[1])) {
          local = { secao: idMatch[1], indiceParagrafo: Number(idMatch[2]) };
        }
      }
      if (!local && typeof item.secao === 'string' &&
          secoesTexto.includes(item.secao) &&
          Number.isInteger(item.indiceParagrafo) && item.indiceParagrafo >= 0) {
        local = { secao: item.secao, indiceParagrafo: item.indiceParagrafo };
      }
      let chaveCorrespondente = null;
      if (local && fonteId) {
        const chaveInformada = local.secao + ':' + local.indiceParagrafo + ':' + fonteId;
        if (marcadoresPorParagrafo.has(chaveInformada)) {
          chaveCorrespondente = chaveInformada;
        }
      }

      // Índices e IDs gerados pelo modelo podem sofrer deslocamento quando ele
      // reescreve/reordena os parágrafos. Se o endereço estrutural não apontar
      // para o marcador correto, recupera somente por cópia textual única,
      // normalizada, e mantendo exatamente a mesma fonte. Nunca associa apenas
      // pelo fonteId.
      if (!chaveCorrespondente && typeof item.paragrafo === 'string' &&
          item.paragrafo.trim() && fonteId) {
        const textoInformado = normalizarParagrafoEvidencia(item.paragrafo);
        const candidatos = [...marcadoresPorParagrafo.entries()].filter(([, registro]) =>
          registro.fonteId === fonteId &&
          normalizarParagrafoEvidencia(registro.paragrafo) === textoInformado
        );
        if (candidatos.length === 1) {
          chaveCorrespondente = candidatos[0][0];
        } else if (candidatos.length > 1) {
          invalidas.push(indice + ' (cópia textual ambígua: mais de um parágrafo com o mesmo marcador)');
        } else {
          // Recuperação aproximada somente quando há um único candidato claro
          // para a mesma fonte. Nunca associa evidência apenas pelo fonteId.
          const recuperado = resolverParagrafoEvidencia(
            item.paragrafo,
            fonteId,
            paragrafosCanonicos,
            local ? local.secao : null
          ) || resolverParagrafoEvidencia(item.paragrafo, fonteId, paragrafosCanonicos);
          if (recuperado) {
            const registro = recuperado.registro;
            chaveCorrespondente = registro.secao + ':' + registro.indiceParagrafo + ':' + fonteId;
          }
        }
      }

      // Sem cópia textual, aceita apenas o deslocamento de uma posição na
      // mesma seção quando exatamente um dos vizinhos contém a mesma fonte.
      if (!chaveCorrespondente && !invalidas.some(item => item.startsWith(indice + ' ')) &&
          local && fonteId && typeof item.paragrafo !== 'string') {
        const lista = dados[local.secao];
        const adjacentes = [-1, 1]
          .map(delta => local.indiceParagrafo + delta)
          .filter(pos => Array.isArray(lista) && pos >= 0 && pos < lista.length)
          .map(pos => local.secao + ':' + pos + ':' + fonteId)
          .filter(chave => marcadoresPorParagrafo.has(chave));
        if (adjacentes.length === 1) chaveCorrespondente = adjacentes[0];
      }

      if (chaveCorrespondente) {
        const registro = marcadoresPorParagrafo.get(chaveCorrespondente);
        const afirmacaoNormalizada = normalizarParagrafoEvidencia(item.afirmacao || '');
        const paragrafoNormalizado = normalizarParagrafoEvidencia(registro?.paragrafo || '');
        if (!afirmacaoNormalizada || !paragrafoNormalizado.includes(afirmacaoNormalizada)) {
          invalidas.push(indice + ' (afirmação específica não corresponde literalmente ao parágrafo indicado)');
        }
        paresComEvidencia.add(chaveCorrespondente);
      } else if (!invalidas.some(item => item.startsWith(indice + ' '))) {
        if (!local && !item.paragrafo) camposAusentes.push('vínculo com parágrafo citado');
        invalidas.push(indice + ' (não corresponde de forma única a um parágrafo com o mesmo marcador [F#])');
      }
      if (camposAusentes.length) invalidas.push(indice + ' (' + camposAusentes.join(', ') + ')');
    });
    const semEvidencia = [...marcadoresPorParagrafo.keys()].filter(chave => !paresComEvidencia.has(chave));
    if (semEvidencia.length) {
      problemas.push('parágrafos com marcador [F#] sem evidência correspondente: ' + semEvidencia.slice(0, 8).join(', '));
    }
    if (invalidas.length) problemas.push('evidencias inválidas nos itens: ' + invalidas.slice(0, 8).join('; '));
  }

  for (const chave of auxiliaresOpcionais) {
    if (dados[chave] !== undefined &&
        (!Array.isArray(dados[chave]) || !dados[chave].every(item => typeof item === 'string'))) {
      problemas.push(chave + ': se presente, deve ser um array de textos');
    }
  }
  return problemas;
}

function validarSecoes(dados) {
  return diagnosticarSecoes(dados).length === 0;
}

function contarPalavrasSecoes(secoes) {
  const principais = [
    'introducao',
    'problemaPesquisa',
    'objetivos',
    'fundamentacaoTeorica',
    'metodologia',
    'discussao',
    'conclusao'
  ];
  return principais.reduce((total, chave) => {
    const texto = (secoes[chave] || []).join(' ');
    const palavras = texto.trim().match(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu) || [];
    return total + palavras.length;
  }, 0);
}

function contarPalavrasTexto(texto) {
  return (String(texto || '').trim().match(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu) || []).length;
}

function extrairArrayJson(texto) {
  const limpo = limparJson(texto);
  const inicio = limpo.indexOf('[');
  const fim = limpo.lastIndexOf(']');
  if (inicio < 0 || fim <= inicio) throw new Error('Resposta sem lista JSON.');
  return limpo.slice(inicio, fim + 1);
}

// Passo 1: a IA transforma o tema em consultas curtas e específicas (PT e EN), que são
// o que as bases científicas entendem. Em caso de falha, a busca segue com o tema original.
async function gerarConsultasBusca(ai, tema, objetivo) {
  const prompt = [
    'Você é bibliotecário acadêmico especialista em estratégias de busca em bases científicas (OpenAlex, Crossref, SciELO).',
    'TEMA DO TCC: ' + tema,
    'OBJETIVO: ' + (objetivo || 'não informado'),
    'Gere 4 consultas de busca, curtas (2 a 5 palavras-chave cada), ESPECÍFICAS para este tema e objetivo, usando a terminologia técnica que os artigos realmente utilizam. Alterne inglês e português, começando pelo inglês (inglês, português, inglês, português).',
    'Sem aspas, operadores booleanos ou pontuação. Nada genérico que serviria para qualquer assunto.',
    'Responda somente JSON: {"consultas":["...","...","...","..."]}'
  ].join('\n');
  try {
    const resposta = await gerarConteudoGeminiComRetry(ai, {
      contents: prompt,
      config: { responseMimeType: 'application/json', temperature: 0.2 }
    }, 'palavras-chave de busca');
    const dados = JSON.parse(limparJson(resposta && resposta.text));
    const consultas = (Array.isArray(dados.consultas) ? dados.consultas : [])
      .map(c => String(c || '').replace(/[^\p{L}\p{N}\s-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80))
      .filter(c => c.length >= 3);
    return [...new Set(consultas)].slice(0, 4);
  } catch (error) {
    console.warn('⚠️ Não foi possível gerar palavras-chave com a IA; usando o tema original:', String(error?.message || error).slice(0, 200));
    return [];
  }
}

// Citações de autores consagrados: só entram as que a IA confirmou por busca na web e que
// passam nesta validação. Mesmo assim ficam em seção própria, marcadas para conferência na obra.
function validarCitacoesConsagradas(lista, urlsGroundingPermitidas = null) {
  const anoAtual = new Date().getFullYear();
  const permitidas = Array.isArray(urlsGroundingPermitidas)
    ? new Map(urlsGroundingPermitidas.map(fonte => {
        if (fonte && typeof fonte === 'object') {
          return [String(fonte.url || '').trim(), String(fonte.titulo || '').trim()];
        }
        return [String(fonte || '').trim(), ''];
      }).filter(([url]) => Boolean(url)))
    : null;
  const vistas = new Set();
  const validas = [];
  for (const item of Array.isArray(lista) ? lista : []) {
    if (!item || typeof item !== 'object') continue;
    const autor = String(item.autor || '').trim();
    const sobrenome = String(item.sobrenome || '').trim();
    const citacao = String(item.citacao || '').replace(/^[“"']+|[”"']+$/g, '').trim();
    const obra = String(item.obra || '').trim();
    const relacao = String(item.relacao || '').trim();
    const tituloFonte = String(item.tituloFonte || '').trim();
    const urlFonte = String(item.urlFonte || '').trim();
    const ano = Number(item.ano);
    const palavras = contarPalavrasTexto(citacao);
    let urlSegura = false;
    try {
      const parsed = new URL(urlFonte);
      urlSegura = parsed.protocol === 'https:' && Boolean(parsed.hostname) &&
        !parsed.username && !parsed.password;
    } catch { /* URL inválida */ }
    if (!autor || !sobrenome || !obra || relacao.length < 15 || !tituloFonte) continue;
    if (!urlSegura || (permitidas && (
      !permitidas.has(urlFonte) ||
      (permitidas.get(urlFonte) && permitidas.get(urlFonte) !== tituloFonte)
    ))) continue;
    if (palavras < 4 || palavras > 40) continue;
    if (!Number.isInteger(ano) || ano < 1500 || ano > anoAtual) continue;
    if (item.confirmadaNaBusca !== true) continue;
    const chave = normalizarParaComparacao(autor + ' ' + citacao);
    if (vistas.has(chave)) continue;
    vistas.add(chave);
    validas.push({
      autor, sobrenome, citacao, obra, ano, relacao, tituloFonte, urlFonte,
      traducaoLivre: item.traducaoLivre === true
    });
  }
  return validas.slice(0, 5);
}

function formatarCitacaoConsagrada(c) {
  const sufixo = c.traducaoLivre ? ', tradução nossa' : '';
  return [
    '“' + c.citacao + '” (' + c.sobrenome.toLocaleUpperCase('pt-BR') + ', ' + c.ano + sufixo + ').',
    'Obra de referência: ' + c.autor + ', ' + c.obra + ' (' + c.ano + '). ' + c.relacao,
    'Fonte de verificação: ' + c.tituloFonte + ' — ' + c.urlFonte
  ];
}

async function gerarCitacoesConsagradas(ai, { tema, objetivo }) {
  const prompt = [
    'Você é pesquisador de citações acadêmicas.',
    'TEMA DO TCC: ' + tema,
    'OBJETIVO: ' + (objetivo || 'não informado'),
    '',
    'Usando a busca na web, localize de 3 a 5 citações curtas de pessoas amplamente reconhecidas (cientistas, economistas, filósofos, escritores, educadores, líderes) que dialoguem diretamente com este tema e com a área do conhecimento dele. Escolha autores da área do tema (ex.: finanças e economia → pensadores da economia; meio ambiente → cientistas e pensadores da ecologia; educação → educadores).',
    'REGRAS:',
    '1. Inclua somente citações cuja autoria e origem (obra, discurso ou entrevista) você CONFIRMOU em fontes encontradas na busca. Descarte "frases famosas" sem origem comprovada: muitas são apócrifas.',
    '2. Máximo de 35 palavras por citação. Se o original não for em português, traduza e marque traducaoLivre como true.',
    '3. "ano" é o ano da obra ou discurso de origem (número inteiro).',
    '4. Não invente. Se não confirmar 3, devolva menos; lista vazia é aceitável.',
    '5. "relacao" é uma frase explicando como a ideia se liga a este tema.',
    'Para CADA citação, associe uma fonte de verificação que esteja entre os resultados da busca. Informe exatamente o título e a URL HTTPS da fonte retornada. Se não houver uma fonte que confirme a frase e a obra, descarte a citação. Responda SOMENTE com um array JSON, sem markdown: [{"autor":"Nome completo","sobrenome":"Sobrenome para a citação ABNT","citacao":"...","traducaoLivre":false,"obra":"título da obra ou discurso","ano":1962,"relacao":"...","tituloFonte":"Título exato do resultado que confirma a frase","urlFonte":"https://...","confirmadaNaBusca":true}]'
  ].join('\n');

  const resposta = await gerarConteudoGeminiComRetry(ai, {
    contents: prompt,
    config: { tools: [{ googleSearch: {} }], temperature: 0.2 }
  }, 'citações de autores consagrados');

  const trechos = resposta?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
  if (!trechos.length) {
    console.warn('⚠️ Citações de autores descartadas: a busca na web não retornou fontes para confirmá-las.');
    return { citacoes: [], fontesBusca: [] };
  }
  let lista;
  try {
    lista = JSON.parse(extrairArrayJson(resposta.text));
  } catch {
    console.warn('⚠️ Citações de autores descartadas: resposta fora do formato esperado.');
    return { citacoes: [], fontesBusca: [] };
  }
  const fontesGrounding = trechos.map(t => ({
    titulo: String(t?.web?.title || '').trim(),
    url: String(t?.web?.uri || '').trim()
  })).filter(fonte => {
    if (!fonte.titulo || !fonte.url) return false;
    try {
      const url = new URL(fonte.url);
      return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
    } catch { return false; }
  });
  const fontesPermitidas = [...new Map(
    fontesGrounding.map(fonte => [fonte.url, fonte])
  ).values()];
  const citacoes = validarCitacoesConsagradas(lista, fontesPermitidas);
  const fontesBusca = [...new Set(fontesGrounding.map(fonte => fonte.titulo + ' — ' + fonte.url))].slice(0, 8);
  if (lista.length && !citacoes.length) {
    console.warn('⚠️ Citações de autores descartadas: nenhuma associou a frase a uma URL HTTPS efetivamente retornada pela busca.');
  }
  return { citacoes, fontesBusca };
}

async function gerarTextoTCC({ tema, objetivo, fontes, pageCount = 10, citacoesConsagradas = [], fontesBuscaCitacoes = [], onProgress = async () => {} }) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey && !freeRouterPermitido()) {
    throw new Error('GEMINI_API_KEY não configurada e OpenRouter Free desativado. Configure uma chave OpenRouter gratuita ou aguarde a disponibilidade do Gemini.');
  }
  if (!tema || !String(tema).trim()) throw new Error('Informe o tema do TCC.');
  const paginasPermitidas = new Set([2, 4, 6, 8, 10, 15, 20, 25, 30, 40, 50, 60]);
  if (!paginasPermitidas.has(Number(pageCount))) {
    throw new Error('A quantidade de páginas deve ser uma das opções disponíveis: 2, 4, 6, 8, 10, 15, 20, 25, 30, 40, 50 ou 60.');
  }
  if (!Array.isArray(fontes) || !fontes.length) {
    throw new Error('Nenhuma fonte acadêmica foi localizada. Não será gerada uma redação com referências presumidas.');
  }

  const ai = apiKey ? criarClienteGemini(apiKey) : null;
  const maxOutputTokens = obterLimiteSaidaTcc(pageCount);
  const fontesComResumo = fontes.filter(f => f.resumo && f.resumo.trim());
  const fontesText = fontes.map(fonte => {
    return [
      '[' + fonte.idFonte + ']',
      'Título: ' + fonte.titulo,
      'Autores: ' + (fonte.autores.join('; ') || 'Autoria não identificada'),
      'Ano: ' + (fonte.ano || 'Não informado'),
      'Periódico/fonte: ' + (fonte.revista || 'Não informado'),
      'Tipo de publicação informado por ' + (fonte.fonteDados || 'base não identificada') + ': ' + (fonte.tipo || 'Não classificado'),
      'DOI/link: ' + (fonte.doi || fonte.link || 'Não informado'),
      'Página do artigo: ' + (fonte.urlPaginaArtigo || fonte.link || 'Não informada'),
      'PDF em acesso aberto: ' + (fonte.pdfUrlVerificado || fonte.pdfUrl || 'Não localizado'),
      'Situação do texto completo: ' + (fonte.statusTextoCompleto || 'Não verificada'),
      'Conferência dos metadados: ' + (fonte.verificacaoCrossref || 'Não verificada'),
      'Limite da conferência: Crossref confirma correspondência de metadados, não qualidade científica, revisão por pares nem sustentação de afirmações.',
      'Trechos relevantes do texto integral: ' + (fonte.textoCompleto ? selecionarTrechosRelevantes(fonte.textoCompleto, tema, objetivo) : 'Texto completo não disponível. Resumo recuperado: ' + (fonte.resumo || 'Resumo indisponível; não utilizar para sustentar afirmações.'))
    ].join('\n');
  }).join('\n\n');

  const prompt = [
    'Você é pesquisador e redator acadêmico experiente, escrevendo em português brasileiro formal.',
    'Produza um rascunho acadêmico ORIGINAL, aprofundado e específico para o tema abaixo. Não use uma estrutura de frases pronta que serviria para qualquer assunto.',
    '',
    'TEMA: ' + tema,
    'OBJETIVO INFORMADO: ' + (objetivo || 'Ainda não informado; não invente objetivo específico.'),
    'EXTENSÃO SOLICITADA: aproximadamente ' + pageCount + ' páginas de conteúdo principal. Produza como meta cerca de ' + (pageCount * 250) + ' palavras nas seções principais. A paginação real varia com a diagramação, elementos pré-textuais e referências; não prometa número exato de páginas.',
    'LIMITE RÍGIDO DE EXTENSÃO: o total de palavras nos parágrafos das seções (sem contar o array evidencias) deve ficar entre ' + Math.ceil(pageCount * 250 * 0.9) + ' e ' + Math.floor(pageCount * 250 * 1.1) + '. Ultrapassar esse teto invalida a resposta; seja conciso e distribua o volume entre as seções.',
    '',
    'FONTES REAIS RECUPERADAS NAS BASES ACADÊMICAS INDICADAS EM CADA REGISTRO (OPENALEX OU CROSSREF):',
    fontesText,
    '',
    'REGRAS INEGOCIÁVEIS DE EVIDÊNCIA:',
    '1. Use exclusivamente as fontes listadas para citações e afirmações atribuídas a estudos.',
    '2. Quando uma afirmação for sustentada por uma fonte, inclua o marcador exato [F1], [F2] etc. no fim da frase. O programa converterá esses marcadores em citações autor-data.',
    '2A. A extensão é requisito: distribua o volume entre as seções principais e aproxime-se da meta de palavras informada. Aprofunde definições, delimitações, relações entre conceitos, comparação crítica e justificativas metodológicas, sem repetir ideias.',
    '2B. Cada afirmação acadêmica deve receber o marcador [F#] da fonte que a sustenta. Um parágrafo pode conter afirmações diferentes apoiadas por fontes diferentes: coloque o marcador correspondente ao final de cada frase/afirmação e gere uma evidência separada para cada combinação de afirmação + fonte. Nunca atribua à fonte uma afirmação que ela não sustenta. Na conclusão, a síntese do objetivo, da resposta possível e das limitações já discutidas pode ser apresentada sem repetir marcadores; qualquer dado, resultado ou afirmação empírica nova exige [F#] e evidência literal correspondente.',
    '3. Nunca escreva nomes de pesquisadores famosos, teorias, estatísticas, resultados ou citações textuais que não estejam comprovados nos dados das fontes fornecidas. Citações de autores consagrados são tratadas em uma seção própria, fora deste JSON; não as inclua nos parágrafos.',
    '4. Não cite uma fonte sem resumo ou texto integral como evidência de conteúdo. Ela pode aparecer somente como referência localizada, sinalizando que o conteúdo precisa ser consultado.',
    '5. Não atribua ao artigo resultados que não estejam descritos no material efetivamente disponibilizado. Quando só houver resumo, limite as afirmações ao resumo e não diga que leu o texto completo.',
    '6. Não invente citações diretas, páginas, DOI, autores, datas ou títulos. Não classifique uma fonte como revisada por pares sem comprovação específica.',
    '7. Faça síntese crítica: aproxime e contraste achados quando o texto integral ou os resumos efetivamente disponibilizados permitirem; não faça uma lista mecânica de artigos.',
    '8. Desenvolva o raciocínio a partir do recorte real do tema. Explique conceitos específicos e relações entre variáveis somente quando houver base nas fontes.',
    '8A. Na conclusão, sintetize diretamente o objetivo, a resposta possível à pergunta e as limitações já apresentadas, sem introduzir novos dados, resultados ou afirmações empíricas. A síntese final não precisa repetir marcadores [F#]; qualquer afirmação factual nova ou específica deve conter [F#] e ter evidência literal correspondente.',
    '9. Não invente metodologia já executada. Apresente uma proposta metodológica compatível com o objetivo e sinalize o que o estudante precisa decidir.',
    '9A. O estudante informou o objetivo, mas não forneceu um problema de pesquisa separado. Apresente a pergunta de pesquisa como proposta preliminar derivada do tema e do objetivo, identificando-a expressamente como sugestão a ser validada com o orientador.',
    '10. Não use parágrafos genéricos sobre a importância da tecnologia, sociedade ou atualidade se não forem pertinentes ao tema.',
    '11. Se as fontes não forem suficientes para determinada seção, escreva isso explicitamente em limitacoes e verificacoes.',
    '12. Não crie a lista de referências. Ela será montada pelo programa com os metadados recuperados.',
    '',
    'FORMATO DE SAÍDA: responda somente com JSON válido, sem markdown, com exatamente estas chaves:',
    '{',
    ' "introducao": ["parágrafos analíticos suficientes para a extensão solicitada"],',
    ' "problemaPesquisa": ["delimitação e pergunta de pesquisa"],',
    ' "objetivos": ["objetivo geral", "objetivos específicos"],',
    ' "fundamentacaoTeorica": ["parágrafos aprofundados, organizados por conceitos e citações [F#]"],',
    ' "metodologia": ["parágrafos detalhados com proposta metodológica, justificativas e ressalvas"],',
    ' "discussao": ["parágrafos de síntese crítica e comparação das fontes"],',
    ' "conclusao": ["parágrafos coerentes com o objetivo, as fontes e as limitações, sem inventar resultados"],',
    ' "limitacoes": ["limitações concretas das fontes recuperadas"],',
    ' "verificacoes": ["itens que o estudante deve conferir nos textos originais"],',
    ' "evidencias": [{"idParagrafo":"introducao:0","secao":"introducao|fundamentacaoTeorica|discussao|conclusao|metodologia|problemaPesquisa|objetivos","indiceParagrafo":0,"fonteId":"F1","paragrafo":"copie exatamente o parágrafo citado, removendo os marcadores [F#]","afirmacao":"copie exatamente somente a frase/afirmação deste parágrafo sustentada por esta fonte, sem incluir afirmações de outras fontes","trecho":"copie literalmente um trecho contínuo de 3 a 25 palavras do texto integral disponibilizado ou, se indisponível, do resumo da fonte, sem alterar palavras"}]',
    '}',
    '12A. Para CADA combinação de parágrafo + marcador [F#], inclua exatamente um objeto em evidencias. Se houver mais de uma fonte no mesmo parágrafo, inclua um objeto para cada fonte. Copie idParagrafo, secao e indiceParagrafo zero-based. Informe fonteId exatamente como aparece no marcador, paragrafo com a cópia exata do parágrafo sem marcadores e afirmacao com a cópia exata somente da frase/afirmação ligada àquele marcador. A afirmacao deve estar contida literalmente no parágrafo e não pode incluir afirmações apoiadas por outras fontes. O trecho deve ser literal da fonte indicada.',
    '12B. O trecho literal precisa apoiar diretamente o campo afirmacao, não necessariamente o parágrafo inteiro. Avalie somente essa afirmação específica em relação à fonte indicada. Não use o trecho de uma fonte para validar afirmação atribuída a outra. Se não houver trecho que sustente a afirmação, reescreva-a como limitação/pergunta em aberto, sem citação afirmativa.',
    '12C. Não use uma fonte para sustentar afirmação sobre população, método, efeito, resultado ou contexto diferente daquele descrito no texto recuperado.',
    '12D. Dê preferência ao texto integral extraído de PDF aberto. Quando só houver resumo, limite a afirmação ao que o resumo efetivamente informa e nunca sugira que o artigo completo foi lido.'
  ].join('\n');

  const response = await gerarConteudoGeminiComRetry(ai, {
    contents: prompt,
    config: {
      responseMimeType: 'application/json',
      temperature: 0.35,
      maxOutputTokens
    }
  }, 'redação acadêmica do TCC');

  let parsed;
  try {
    parsed = JSON.parse(limparJson(response && response.text));
  } catch {
    parsed = await repararJsonMalformado(ai, response && response.text, fontesText, maxOutputTokens, 'redação acadêmica do TCC');
  }
  if (!validarSecoes(parsed)) {
    await onProgress(64, 'Ajustando o formato da resposta acadêmica para garantir todas as seções e evidências obrigatórias...');
    const promptReparacaoEstrutural = [
      prompt,
      '',
      'CORREÇÃO OBRIGATÓRIA DO JSON INCOMPLETO:',
      'A resposta anterior contém conteúdo útil, mas não atende ao esquema obrigatório. Reentregue um único JSON válido com as oito chaves obrigatórias: introducao, problemaPesquisa, objetivos, fundamentacaoTeorica, metodologia, discussao, conclusao e evidencias. limitacoes e verificacoes são opcionais e só devem ser incluídas se forem arrays de textos.',
      'Cada chave de seção deve conter um array não vazio de strings substantivas. Nenhuma seção pode faltar ou ficar vazia. Cada parágrafo textual deve ter pelo menos 20 caracteres. Um parágrafo pode conter afirmações distintas com marcadores [F#] diferentes; cada marcador deve estar ligado somente à frase específica que o antecede.',
      'A chave evidencias deve ser um array não vazio. Para cada marcador [F#] em cada parágrafo citado, inclua um objeto com fonteId, secao, indiceParagrafo ZERO-BASED, paragrafo completo sem marcadores, afirmacao com a frase exata sustentada por aquela fonte e trecho literal de 3 a 25 palavras copiado da mesma fonte.',
      'Não inclua chaves extras, comentários, markdown, blocos de código ou texto antes/depois do JSON. Não invente fontes, trechos, resultados ou dados ausentes. Se uma afirmação não puder ser sustentada, transforme-a em limitação e remova seu marcador.',
      'MOTIVOS EXATOS DA REPROVAÇÃO ESTRUTURAL:',
      diagnosticarSecoes(parsed).join('; '),
      'RESPOSTA ANTERIOR A SER REPARADA:',
      JSON.stringify(parsed),
      'FONTES ORIGINAIS DISPONÍVEIS:',
      fontesText
    ].join('\n');
    const respostaReparada = await gerarConteudoGeminiComRetry(ai, {
      contents: promptReparacaoEstrutural,
      config: {
        responseMimeType: 'application/json',
        temperature: 0,
        maxOutputTokens
      }
    }, 'reparação da estrutura JSON do TCC');
    try {
      parsed = JSON.parse(limparJson(respostaReparada && respostaReparada.text));
    } catch {
      throw new Error('A IA não conseguiu reparar o JSON acadêmico. Nenhum documento foi liberado.');
    }
    if (!validarSecoes(parsed)) {
      const problemas = diagnosticarSecoes(parsed);
      console.error('❌ Estrutura JSON rejeitada após reparação:', {
        problemas,
        ...obterDiagnosticoRespostaGemini(respostaReparada)
      });
      throw new Error('A IA retornou uma estrutura incompleta mesmo após a tentativa de reparação. Motivos: ' + problemas.join('; ') + '. Nenhum documento será apresentado como concluído.');
    }
  }

  // Ajuste automático de extensão: a IA pode errar bastante a contagem de palavras
  // (ex.: 947 palavras para uma meta de 500). Em vez de descartar o trabalho todo,
  // pede uma reescrita para a faixa alvo antes da auditoria de evidências.
  {
    const alvoPalavras = Number(pageCount) * 250;
    const minAlvo = Math.ceil(alvoPalavras * 0.9);
    const maxAlvo = Math.floor(alvoPalavras * 1.1);
    const minHard = Math.ceil(alvoPalavras * 0.8);
    const maxHard = Math.ceil(alvoPalavras * 1.25);
    for (let ajuste = 0; ajuste < 2; ajuste += 1) {
      const atuais = contarPalavrasSecoes(parsed);
      if (atuais >= minHard && atuais <= maxHard) break;
      await onProgress(68, 'Ajustando a extensão do texto para ' + pageCount + ' páginas (' + atuais + ' palavras geradas; meta ' + alvoPalavras + ')...');
      const acao = atuais > maxHard ? 'REDUZA' : 'AMPLIE';
      const promptExtensao = [
        prompt,
        '',
        'CORREÇÃO OBRIGATÓRIA DE EXTENSÃO:',
        'O texto anterior tem ' + atuais + ' palavras nas seções (sem contar evidencias). ' + acao + ' o conteúdo para ficar entre ' + minAlvo + ' e ' + maxAlvo + ' palavras no total, mirando ' + alvoPalavras + '.',
        'Mantenha todas as chaves do esquema, a mesma ordem de seções e os marcadores [F#] das afirmações preservadas. Ao cortar, remova primeiro repetições e parágrafos secundários; ao ampliar, aprofunde sem inventar fatos.',
        'Atualize o array evidencias para refletir EXATAMENTE os parágrafos finais (idParagrafo, secao, indiceParagrafo zero-based, paragrafo sem marcadores, afirmacao e trecho literal). Remova evidências de parágrafos eliminados e não invente trechos.',
        'Retorne somente JSON válido no mesmo esquema.',
        'TEXTO ANTERIOR:',
        JSON.stringify(parsed),
        'FONTES ORIGINAIS DISPONÍVEIS:',
        fontesText
      ].join('\n');
      const respostaExtensao = await gerarConteudoGeminiComRetry(ai, {
        contents: promptExtensao,
        config: { responseMimeType: 'application/json', temperature: 0.2, maxOutputTokens }
      }, 'ajuste de extensão do TCC');
      try {
        const candidato = JSON.parse(limparJson(respostaExtensao && respostaExtensao.text));
        if (validarSecoes(candidato)) parsed = candidato;
        else console.warn('⚠️ Ajuste de extensão devolveu estrutura inválida; mantendo versão anterior.');
      } catch (erroAjuste) {
        console.warn('⚠️ Ajuste de extensão devolveu JSON inválido; mantendo versão anterior:', String(erroAjuste?.message || erroAjuste).slice(0, 160));
      }
    }
  }

  await onProgress(72, 'Redação acadêmica produzida. Conferindo citações e evidências nos artigos selecionados...');
  let evidencias;
  let fontesCitadas;
  let auditoriaEvidencias;
  const maxTentativasCorrecaoEvidencia = Number(pageCount) <= 2 ? 2 : 4;

  for (let tentativa = 0; tentativa <= maxTentativasCorrecaoEvidencia; tentativa += 1) {
    try {
      evidencias = validarEvidenciasTextuais(parsed, fontes);
      fontesCitadas = validarVinculoDeEvidencias(parsed, fontes);
      await onProgress(82, tentativa === 0
        ? 'Executando auditoria científica das afirmações e dos estudos...'
        : 'Revisando afirmações sem sustentação suficiente e conferindo novamente as fontes...');
      auditoriaEvidencias = await verificarSustentacaoSemantica(ai, evidencias);
      const naoSustentadas = auditoriaEvidencias
        .map((avaliacao, indice) => ({ ...avaliacao, evidencia: evidencias[indice] }))
        .filter(item => !item || item.status !== 'sustentada');

      if (naoSustentadas.length === 0) break;
      if (tentativa === maxTentativasCorrecaoEvidencia) {
        const resumoFalhas = naoSustentadas.slice(0, 4).map(item =>
          item.evidencia.fonteId + ': ' + (item.justificativa || item.status)
        ).join(' | ');
        throw new Error('A auditoria não confirmou algumas relações entre afirmações e fontes após ' +
          (maxTentativasCorrecaoEvidencia + 1) + ' versões. Nenhuma afirmação sem apoio foi liberada. Pontos a revisar: ' + resumoFalhas);
      }

      // Corrige somente os parágrafos reprovados. Reescrever o TCC inteiro
      // produz respostas grandes, sujeitas a truncamento e perda de conteúdo aprovado.
      const feedback = naoSustentadas.map(item => ({
        fonteId: item.evidencia.fonteId,
        afirmacao: item.evidencia.afirmacao || item.evidencia.paragrafo,
        paragrafo: item.evidencia.paragrafo,
        status: item.status,
        motivoDaAuditoria: item.justificativa,
        trechoLiteral: item.evidencia.trecho,
        textoDisponivel: item.evidencia.textoFonte
      }));

      const gruposCorrecao = new Map();
      for (const item of feedback) {
        const fonteId = item.fonteId;
        const textoAlvo = normalizarParagrafoEvidencia(item.paragrafo || item.afirmacao);
        let localizado = null;
        for (const secao of ['introducao', 'problemaPesquisa', 'objetivos', 'fundamentacaoTeorica', 'metodologia', 'discussao', 'conclusao']) {
          const lista = Array.isArray(parsed[secao]) ? parsed[secao] : [];
          for (let indiceParagrafo = 0; indiceParagrafo < lista.length; indiceParagrafo += 1) {
            const paragrafo = String(lista[indiceParagrafo] || '');
            const marcadores = paragrafo.match(/\[F\d+\]/g) || [];
            if (marcadores.includes('[' + fonteId + ']') &&
                normalizarParagrafoEvidencia(paragrafo) === textoAlvo) {
              localizado = { secao, indiceParagrafo, paragrafo };
              break;
            }
          }
          if (localizado) break;
        }
        if (!localizado) {
          throw new Error('Não foi possível localizar de forma única o parágrafo reprovado para correção pontual. Nenhum documento foi liberado.');
        }
        const chave = localizado.secao + ':' + localizado.indiceParagrafo;
        if (!gruposCorrecao.has(chave)) gruposCorrecao.set(chave, {
          ...localizado,
          fontesReprovadas: []
        });
        gruposCorrecao.get(chave).fontesReprovadas.push(item);
      }

      const promptCorrecao = [
        'Você é revisor acadêmico. Corrija SOMENTE os parágrafos abaixo que falharam na auditoria.',
        'Não reescreva o TCC inteiro. Não altere qualquer seção ou parágrafo que não esteja listado.',
        'Para cada parágrafo, reformule a afirmação para que seja estritamente sustentada pelo material fornecido; se isso não for possível, transforme-a em limitação explícita, sem alegar resultado não comprovado.',
        'Preserve exatamente os marcadores [F#] existentes no parágrafo. Não acrescente fontes, autores, resultados, números ou fatos. Para cada fonte, informe afirmacao com a frase exata que ela sustenta.',
        'Retorne somente JSON válido no formato: {"correcoes":[{"secao":"introducao","indiceParagrafo":0,"paragrafo":"texto integral revisado mantendo os marcadores [F#]","evidencias":[{"fonteId":"F1","afirmacao":"frase exata do parágrafo ligada a esta fonte","trecho":"trecho literal contínuo de 3 a 25 palavras copiado do material fornecido"}]}]}.',
        'Inclua uma evidência para cada fonte citada no parágrafo. A auditoria será feita sobre a frase específica do campo afirmacao, não sobre o parágrafo inteiro. Preserve os marcadores originais e associe cada um somente à sua frase. Nunca remova, troque ou invente marcadores [F#].',
        'Cada trecho precisa existir literalmente no material da fonte correspondente. A aplicação verificará isso novamente.',
        'PARÁGRAFOS REPROVADOS E MATERIAL DISPONÍVEL:',
        JSON.stringify([...gruposCorrecao.values()].map(grupo => ({
          secao: grupo.secao,
          indiceParagrafo: grupo.indiceParagrafo,
          paragrafoOriginal: grupo.paragrafo,
          auditoria: grupo.fontesReprovadas.map(item => ({
            fonteId: item.fonteId,
            status: item.status,
            motivo: item.motivoDaAuditoria,
            trechoLiteralAnterior: item.trechoLiteral,
            textoDaFonte: selecionarContextoCorrecaoEvidencia(
              item.textoDisponivel,
              item.trechoLiteral,
              item.afirmacao,
              1500
            )
          }))
        })))
      ].join('\n');

      const respostaCorrecao = await gerarConteudoGeminiComRetry(ai, {
        contents: promptCorrecao,
        config: {
          responseMimeType: 'application/json',
          temperature: 0,
          maxOutputTokens: Math.min(12288, Math.max(4096, gruposCorrecao.size * 1500))
        }
      }, 'correção pontual de afirmações sem sustentação científica');

      let correcoesRecebidas;
      let objetoCorrecao;
      const textoCorrecaoOriginal = limparJson(respostaCorrecao && respostaCorrecao.text);
      try {
        objetoCorrecao = JSON.parse(textoCorrecaoOriginal);
      } catch (erroJsonOriginal) {
        // Uma resposta grande pode ser truncada mesmo em modo JSON.
        // Em vez de pedir ao modelo para reconstruir um bloco potencialmente
        // incompleto, refazemos a correção em chamadas pequenas, uma por parágrafo.
        console.warn('⚠️ JSON inválido na correção pontual; dividindo a recuperação por parágrafo.', {
          ...obterDiagnosticoRespostaGemini(respostaCorrecao),
          tamanhoResposta: textoCorrecaoOriginal.length,
          erro: erroJsonOriginal.message,
          quantidadeParagrafos: gruposCorrecao.size
        });

        const correcoesReparadas = [];
        for (const grupo of gruposCorrecao.values()) {
          const entradaIndividual = {
            secao: grupo.secao,
            indiceParagrafo: grupo.indiceParagrafo,
            paragrafoOriginal: grupo.paragrafo,
            marcadoresOriginais: [...new Set(grupo.paragrafo.match(/\[F\d+\]/g) || [])],
            fontes: grupo.fontesReprovadas.map(item => ({
              fonteId: item.fonteId,
              statusAuditoria: item.status,
              motivo: item.motivoDaAuditoria,
              trechoLiteralAnterior: item.trechoLiteral,
              textoLiteralDisponivel: selecionarContextoCorrecaoEvidencia(
                item.textoDisponivel,
                item.trechoLiteral,
                item.afirmacao,
                1500
              )
            }))
          };
          const promptIndividual = [
            'Você é revisor acadêmico. Gere uma correção nova para SOMENTE este parágrafo.',
            'Responda exclusivamente com JSON válido no formato {"correcoes":[{"secao":"nome exato","indiceParagrafo":0,"paragrafo":"texto integral revisado","evidencias":[{"fonteId":"F1","afirmacao":"frase exata sustentada por esta fonte","trecho":"trecho literal contínuo de 3 a 25 palavras"}]}]}.',
            'Mantenha exatamente os marcadores de fonte originais. Não crie, remova ou troque IDs de fonte.',
            'A evidência de cada fonte deve ser copiada literalmente do texto daquela mesma fonte e sustentar diretamente o campo afirmacao específico, que deve estar contido no parágrafo revisado.',
            'Se não houver sustentação, formule uma limitação explícita, mas não invente fatos. A aplicação preservará os IDs originais e fará nova auditoria semântica; portanto, não tente contornar a validação.',
            'Não inclua markdown, comentários ou texto fora do JSON.',
            'DADOS DO PARÁGRAFO E FONTES:',
            JSON.stringify(entradaIndividual)
          ].join('\n');

          const respostaIndividual = await gerarConteudoGeminiComRetry(ai, {
            contents: promptIndividual,
            config: {
              responseMimeType: 'application/json',
              temperature: 0,
              maxOutputTokens: 6144
            }
          }, 'recuperação individual da correção de evidência');

          let reparado;
          try {
            reparado = JSON.parse(limparJson(respostaIndividual && respostaIndividual.text));
          } catch (erroIndividual) {
            console.error('❌ A recuperação individual também retornou JSON inválido:', {
              secao: grupo.secao,
              indiceParagrafo: grupo.indiceParagrafo,
              ...obterDiagnosticoRespostaGemini(respostaIndividual),
              erro: erroIndividual.message
            });
            throw new Error('A recuperação individual da correção de evidência retornou JSON inválido em ' +
              grupo.secao + ':' + grupo.indiceParagrafo + '. Nenhum documento foi liberado.');
          }

          const listaIndividual = Array.isArray(reparado)
            ? reparado
            : Array.isArray(reparado?.correcoes)
              ? reparado.correcoes
              : reparado?.correcao
                ? [reparado.correcao]
                : [];
          if (listaIndividual.length !== 1) {
            throw new Error('A recuperação individual não retornou exatamente uma correção para ' +
              grupo.secao + ':' + grupo.indiceParagrafo + '. Nenhum documento foi liberado.');
          }
          correcoesReparadas.push(listaIndividual[0]);
        }
        objetoCorrecao = { correcoes: correcoesReparadas };
      }
      correcoesRecebidas = objetoCorrecao && objetoCorrecao.correcoes;
      if (!Array.isArray(correcoesRecebidas) || correcoesRecebidas.length !== gruposCorrecao.size) {
        throw new Error('A correção pontual não retornou todos os parágrafos reprovados. Nenhum documento foi liberado.');
      }

      for (const correcao of correcoesRecebidas) {
        const chave = String(correcao?.secao || '') + ':' + String(correcao?.indiceParagrafo);
        const original = gruposCorrecao.get(chave);
        if (!original || typeof correcao.paragrafo !== 'string' || correcao.paragrafo.trim().length < 20 ||
            !Array.isArray(correcao.evidencias)) {
          throw new Error('A correção pontual retornou um parágrafo ou conjunto de evidências inválido. Nenhum documento foi liberado.');
        }
        const paragrafoCorrigido = preservarMarcadoresOriginais(correcao.paragrafo, original.paragrafo);
        const marcadoresOriginais = [...new Set(original.paragrafo.match(/\[F\d+\]/g) || [])].sort();
        const marcadoresNovos = [...new Set(paragrafoCorrigido.match(/\[F\d+\]/g) || [])].sort();
        if (JSON.stringify(marcadoresOriginais) !== JSON.stringify(marcadoresNovos)) {
          throw new Error('Não foi possível preservar os vínculos originais de fontes do parágrafo. Nenhum documento foi liberado.');
        }
        const fontesInformadas = [...new Set(correcao.evidencias.map(item => String(item?.fonteId || '')))].sort();
        const fontesEsperadas = marcadoresNovos.map(marcador => 'F' + Number(marcador.match(/\d+/)[0])).sort();
        if (JSON.stringify(fontesInformadas) !== JSON.stringify(fontesEsperadas)) {
          throw new Error('A correção não preservou uma evidência para cada fonte citada. Nenhum documento foi liberado.');
        }

        parsed[correcao.secao][correcao.indiceParagrafo] = paragrafoCorrigido;
        parsed.evidencias = parsed.evidencias.filter(item => {
          if (item?.secao === correcao.secao && Number(item?.indiceParagrafo) === correcao.indiceParagrafo) return false;
          if (item?.idParagrafo === chave) return false;
          return normalizarParagrafoEvidencia(item?.paragrafo) !== normalizarParagrafoEvidencia(original.paragrafo);
        });
        for (const evidencia of correcao.evidencias) {
          let trechoValidado = typeof evidencia?.trecho === 'string' ? evidencia.trecho.trim() : '';
          const quantidadePalavras = contarPalavrasTexto(trechoValidado);

          // Se a IA devolver um excerto curto/longo demais, extraímos uma
          // passagem contínua do texto original da mesma fonte. A auditoria
          // semântica seguinte continua obrigatória antes da liberação.
          if (quantidadePalavras < 3 || quantidadePalavras > 25) {
            const fonteOriginal = original.fontesReprovadas.find(item =>
              String(item.fonteId) === String(evidencia?.fonteId)
            );
            trechoValidado = fonteOriginal
              ? selecionarTrechoLiteralDaFonte(paragrafoCorrigido, fonteOriginal.textoDisponivel, 25)
              : null;
            if (!trechoValidado || contarPalavrasTexto(trechoValidado) < 3 ||
                contarPalavrasTexto(trechoValidado) > 25) {
              throw new Error('Não foi possível extrair um trecho literal de 3 a 25 palavras da fonte ' +
                String(evidencia?.fonteId || 'desconhecida') + '. Nenhum documento foi liberado.');
            }
            console.warn('⚠️ Trecho devolvido pela IA fora do limite; excerto literal extraído da fonte original ' +
              String(evidencia.fonteId) + ' para nova auditoria semântica.');
          }
          parsed.evidencias.push({
            idParagrafo: chave,
            secao: correcao.secao,
            indiceParagrafo: correcao.indiceParagrafo,
            fonteId: evidencia.fonteId,
            paragrafo: paragrafoCorrigido.replace(/\[F\d+\]/g, '').trim(),
            afirmacao: String(evidencia.afirmacao || '').trim(),
            trecho: trechoValidado
          });
        }
      }
      if (!validarSecoes(parsed)) {
        throw new Error('A correção pontual não passou pela validação estrutural. Nenhum documento foi liberado.');
      }
    } catch (error) {
      const mensagemErro = String(error && error.message || error);
      const falhaDeIndiceEvidencia =
        /não pôde ser vinculada com segurança|Uma afirmação citada não possui trecho literal de apoio correspondente|excede o limite de 25 palavras|curto demais para identificar a evidência|não foi localizado no texto recuperado|duplicadas e divergentes para a mesma afirmação/i.test(mensagemErro);

      if (falhaDeIndiceEvidencia && tentativa < maxTentativasCorrecaoEvidencia) {
        await onProgress(76, 'Ajustando a correspondência entre citações e índices dos parágrafos, sem alterar fontes ou trechos literais...');
        const mapaParagrafosCitados = [
          'MAPA CANÔNICO DOS PARÁGRAFOS CITADOS (extraído diretamente do JSON; estes índices são a referência verdadeira):',
          ...['introducao', 'problemaPesquisa', 'objetivos', 'fundamentacaoTeorica', 'metodologia', 'discussao', 'conclusao']
            .flatMap(secao => (Array.isArray(parsed[secao]) ? parsed[secao] : [])
              .map((paragrafo, indiceParagrafo) => {
                const marcadores = String(paragrafo || '').match(/\[F\d+\]/g) || [];
                return marcadores.length
                  ? JSON.stringify({ idParagrafo: secao + ':' + indiceParagrafo, secao, indiceParagrafo, marcadores, paragrafo: String(paragrafo) })
                  : null;
              })
              .filter(Boolean))
        ].join('\n');
        const promptCorrecaoEstrutural = [
          prompt,
          '',
          'CORREÇÃO ESTRUTURAL OBRIGATÓRIA DAS EVIDÊNCIAS:',
          'A versão anterior não vinculou corretamente todas as evidências aos parágrafos. Preserve integralmente o texto dos parágrafos e os marcadores [F#], a menos que um parágrafo não possa ser sustentado pela fonte indicada.',
          'Recrie SOMENTE o array evidencias com exatamente um objeto por combinação única de seção + índice do parágrafo + fonte. Cada objeto deve incluir afirmacao, a frase exata do parágrafo sustentada por essa fonte. Se houver mais de um trecho literal possível para a mesma afirmação e fonte, escolha apenas um.',
          'Para cada objeto, copie idParagrafo EXATAMENTE do mapa canônico (formato secao:indice, por exemplo introducao:0). Esse identificador é obrigatório e é o vínculo primário. Copie também secao e indiceParagrafo do mesmo item; não recalcule. Inclua paragrafo com a cópia exata do texto, removendo todos os marcadores, e afirmacao com a frase exata que o marcador daquela fonte identifica. A afirmacao deve estar contida no parágrafo.',
          'O campo fonteId deve corresponder exatamente ao marcador [F#] daquele parágrafo. O campo afirmacao deve ser a frase exata sustentada por essa fonte, e o campo trecho deve ser copiado literalmente da mesma fonte, sem alterar palavras, com 3 a 25 palavras.',
          'Se o trecho original tiver mais de 25 palavras, selecione uma frase contínua menor, de 3 a 25 palavras, que apareça exatamente no texto da mesma fonte e sustente a afirmação. Nunca invente, parafraseie ou misture trechos.',
          'Não invente índices, não use índices globais, não copie índice de outra seção e não associe um trecho a uma afirmação diferente.',
          'Use obrigatoriamente o MAPA CANÔNICO abaixo para copiar secao, indiceParagrafo e marcadores. Não recalcule nem estime os índices. O campo paragrafo deve corresponder ao texto do item indicado.',
          'Se não houver trecho literal de 3 a 25 palavras que sustente diretamente o parágrafo, remova o marcador e transforme a afirmação em limitação ou questão em aberto.',
          mapaParagrafosCitados,
          'JSON ANTERIOR PARA CORREÇÃO:',
          JSON.stringify(parsed),
          'FONTES E TRECHOS DISPONÍVEIS:',
          fontesText
        ].join('\n');
        const respostaEstrutural = await gerarConteudoGeminiComRetry(ai, {
          contents: promptCorrecaoEstrutural,
          config: {
            responseMimeType: 'application/json',
            temperature: 0,
            maxOutputTokens
          }
        }, 'correção estrutural dos vínculos de evidência');
        const respostaEstruturalParsed = JSON.parse(limparJson(respostaEstrutural && respostaEstrutural.text));
        // O pedido acima solicita a recriação SOMENTE de evidencias. Alguns modelos
        // devolvem corretamente apenas esse array, sem repetir as demais seções.
        // Nesse caso, preservamos o conteúdo original e substituímos apenas evidencias.
        const evidenciasCorrigidas = Array.isArray(respostaEstruturalParsed)
          ? respostaEstruturalParsed
          : respostaEstruturalParsed && Array.isArray(respostaEstruturalParsed.evidencias)
            ? respostaEstruturalParsed.evidencias
            : null;
        if (!evidenciasCorrigidas || evidenciasCorrigidas.length === 0) {
          throw new Error('A correção dos vínculos de evidência não retornou um array válido de evidencias. Nenhum documento será liberado.');
        }
        parsed = { ...parsed, evidencias: evidenciasCorrigidas };
        if (!validarSecoes(parsed)) {
          throw new Error('O array corrigido de evidências não passou pela validação estrutural. Nenhum documento será liberado.');
        }
        continue;
      }

      if (tentativa === maxTentativasCorrecaoEvidencia) throw error;
      if (/não foi localizado|sem correspondência exata|não possui texto completo|evidência duplicada|estrutura de evidências/i.test(mensagemErro)) {
        throw error;
      }
      throw error;
    }
  }

  const palavrasGeradas = contarPalavrasSecoes(parsed);
  const palavrasEsperadas = Number(pageCount) * 250;
  const minimoAceitavel = Math.ceil(palavrasEsperadas * 0.8);
  const maximoAceitavel = Math.ceil(palavrasEsperadas * 1.25);
  if (palavrasGeradas < minimoAceitavel || palavrasGeradas > maximoAceitavel) {
    const motivo = palavrasGeradas < minimoAceitavel
      ? 'abaixo da extensão mínima'
      : 'acima da extensão máxima';
    throw new Error(
      'O texto gerado ficou ' + motivo + ': ' +
      palavrasGeradas + ' palavras; faixa esperada para ' + pageCount +
      ' páginas: ' + minimoAceitavel + ' a ' + maximoAceitavel +
      '. Nenhum documento será apresentado como completo. Tente novamente ou ajuste a extensão.'
    );
  }

  const fontesCitadasOrdenadas = aplicarSufixosAno(
    fontes.filter(fonte => fontesCitadas.has(fonte.idFonte))
  );

  const secoes = {};
  for (const chave of Object.keys(parsed)) {
    if (chave === 'evidencias') continue;
    secoes[chave] = parsed[chave].map(paragrafo => substituirMarcadores(paragrafo, fontesCitadasOrdenadas));
  }

  const marcadores = JSON.stringify(parsed).match(/\[F\d+\]/g) || [];
  const fontesCadastradas = new Set(fontes.map(f => f.idFonte));
  for (const marcador of marcadores) {
    const numero = Number(marcador.match(/\d+/)[0]);
    if (!fontesCadastradas.has('F' + numero)) {
      throw new Error('A IA produziu uma citação sem fonte correspondente (' + marcador + '). Gere novamente após revisar as fontes.');
    }
  }

  const citacoesValidas = Array.isArray(citacoesConsagradas) ? citacoesConsagradas : [];
  if (citacoesValidas.length) {
    secoes.citacoesConsagradas = citacoesValidas.flatMap(formatarCitacaoConsagrada);
    secoes.verificacoes = [
      ...secoes.verificacoes,
      'Citações de autores consagrados (seção 4.1): localize cada obra ou discurso original e confirme a frase, a edição e a página. A ABNT NBR 10520:2023 exige a página nas citações diretas, e esses dados não foram recuperados. Complete a referência da obra (local, editora, edição) na lista de referências e confira as traduções.'
    ];
  }

  const referencias = fontesCitadasOrdenadas.map(formatarReferenciaABNT);

  if (!referencias.length) {
    throw new Error('Nenhuma referência pôde ser vinculada às citações do texto. A geração foi interrompida.');
  }

  const matrizRastreabilidade = evidencias.map((evidencia, indice) => {
    const fonte = fontes.find(item => item.idFonte === evidencia.fonteId);
    const auditoria = auditoriaEvidencias.find(item => item.indice === indice);
    return [
      'AFIRMAÇÃO ' + (indice + 1),
      'Trecho do TCC: ' + substituirMarcadores(evidencia.paragrafo, fontesCitadasOrdenadas),
      'Artigo: ' + (fonte && fonte.titulo || evidencia.titulo || 'Título não identificado'),
      'Referência autor-data: ' + (fonte ? formatarCitacao(fonte, fontesCitadasOrdenadas) : 'Não identificada'),
      'Trecho literal localizado na fonte: “' + evidencia.trecho + '”',
      'Material analisado: ' + String(evidencia.statusTextoCompleto || 'Situação não informada'),
      'Resultado da auditoria semântica: ' + String(auditoria && auditoria.status || 'Sem resultado'),
      'Justificativa da auditoria: ' + String(auditoria && auditoria.justificativa || 'Não informada'),
      'Link do artigo: ' + String(fonte && (fonte.urlPaginaArtigo || fonte.link) || 'Não localizado'),
      'Link do PDF: ' + String(fonte && (fonte.pdfUrlVerificado || fonte.pdfUrl) || 'Não localizado')
    ].join('\n');
  }).join('\n\n');

  const relatorio = [
    'RELATÓRIO DE PESQUISA ACADÊMICA',
    'Tema pesquisado: ' + tema,
    'Fontes recuperadas: ' + fontes.length,
    ...(citacoesValidas.length ? [
      'Citações de autores consagrados incluídas: ' + citacoesValidas.length + ' (localizadas e confirmadas por busca na web' +
        (fontesBuscaCitacoes.length ? ': ' + fontesBuscaCitacoes.join(', ') : '') +
        '; a conferência na obra original, com página, continua pendente).'
    ] : []),
    'Fontes com resumo disponível: ' + fontesComResumo.length,
    'Fontes sem resumo: ' + (fontes.length - fontesComResumo.length),
    'Fontes efetivamente citadas no rascunho: ' + fontesCitadas.size,
    'Relações afirmação-fonte submetidas à auditoria semântica automatizada: ' + auditoriaEvidencias.length,
    'A matriz de rastreabilidade abaixo registra o parágrafo, o trecho literal localizado, o artigo consultado, o status da auditoria e os links para conferência pelo orientador.',
    'MATRIZ DE RASTREABILIDADE DAS AFIRMAÇÕES',
    matrizRastreabilidade,
    'Extensão solicitada: aproximadamente ' + pageCount + ' páginas de conteúdo principal.',
    'Palavras nas seções principais: ' + palavrasGeradas + ' (meta aproximada: ' + palavrasEsperadas + ').',
    'Base(s) de recuperação: ' + [...new Set(fontes.map(f => f.fonteDados).filter(Boolean))].join(', ') + ' (metadados e resumos; texto integral somente quando PDF aberto foi efetivamente extraído).',
    'Verificação Crossref: conferência de DOI, título, autoria e ano; não certifica qualidade científica nem revisão por pares.',
    'Textos completos extraídos e analisados: ' + fontes.filter(f => f.textoCompleto).length + ' de ' + fontes.length + '.',
    'Fontes analisadas somente pelo resumo: ' + fontes.filter(f => !f.textoCompleto && f.resumo).length + '.',
    'Situação individual das fontes: ' + fontes.map(f => f.idFonte + ' — ' + (f.textoCompleto ? 'texto integral extraído' : f.resumo ? 'somente resumo disponível' : 'sem conteúdo para análise') + ' (' + (f.statusTextoCompleto || 'PDF não consultado') + ')').join('; '),
    '',
    'ATENÇÃO: a auditoria semântica é uma triagem automatizada, não uma certificação científica. Quando o texto integral não foi obtido, a análise se limita ao resumo e não equivale à leitura completa do artigo. Consulte o link da fonte e confirme cada argumento antes da entrega acadêmica.',
    'NORMALIZAÇÃO: as referências são preliminares e utilizam somente metadados recuperados. Conferir os elementos ausentes e ajustar a apresentação conforme a ABNT NBR 6023:2025, a ABNT NBR 10520:2023 e o manual vigente da instituição.'
  ].join('\n');

  const titulos = [
    ['INTRODUÇÃO', secoes.introducao],
    ['PROBLEMA DE PESQUISA', secoes.problemaPesquisa],
    ['OBJETIVOS', secoes.objetivos],
    ['FUNDAMENTAÇÃO TEÓRICA', secoes.fundamentacaoTeorica],
    ...(secoes.citacoesConsagradas ? [['CITAÇÕES DE AUTORES CONSAGRADOS', secoes.citacoesConsagradas]] : []),
    ['METODOLOGIA', secoes.metodologia],
    ['DISCUSSÃO', secoes.discussao],
    ['CONCLUSÃO', secoes.conclusao],
    ['LIMITAÇÕES DAS FONTES', secoes.limitacoes],
    ['PONTOS PARA VERIFICAÇÃO', secoes.verificacoes]
  ];
  const partes = [];
  for (const [titulo, paragrafos] of titulos) {
    partes.push(titulo);
    partes.push(paragrafos.join('\n\n'));
  }
  partes.push('REFERÊNCIAS PRELIMINARES');
  partes.push(referencias.join('\n\n') || 'Nenhuma fonte foi citada no texto. Revise a fundamentação antes de utilizar este rascunho.');
  partes.push(relatorio);

  return {
    texto: partes.join('\n\n'),
    secoes,
    fontes,
    fontesCitadas: fontesCitadasOrdenadas,
    referencias,
    relatorioPesquisa: relatorio
  };
}

async function gerarRascunhoComPesquisa({ tema, objetivo, limite = 8, pageCount = 10, onProgress = async () => {} }) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey && !freeRouterPermitido()) {
    throw new Error('GEMINI_API_KEY não configurada e OpenRouter Free desativado. Configure uma chave OpenRouter gratuita ou aguarde a disponibilidade do Gemini.');
  }
  if (!tema || !String(tema).trim()) throw new Error('Informe o tema do TCC.');
  const ai = apiKey ? criarClienteGemini(apiKey) : null;

  // Economia de cota: as consultas bibliográficas são derivadas deterministicamente
  // do tema/objetivo pelo módulo de pesquisa. Assim, não gastamos uma chamada Gemini
  // apenas para criar palavras-chave. A redação e a auditoria científica continuam com IA.
  const consultas = [];
  await onProgress(25, 'Buscando artigos específicos do tema em OpenAlex/Crossref e verificando DOI, autores e ano...');
  const fontes = await pesquisarTrabalhos(tema, limite, objetivo, { consultas });
  await onProgress(48, fontes.length + ' fontes acadêmicas passaram pela triagem. Preparando a redação baseada nesses estudos...');

  // A busca Grounding para citações de personalidades é opcional, pois consome cota
  // adicional e não é necessária para a fundamentação científica do TCC.
  // Ative somente se desejar esse recurso: ENABLE_CELEBRITY_QUOTES=true no Render.
  let citacoes = [];
  let fontesBusca = [];
  if (String(process.env.ENABLE_CELEBRITY_QUOTES || '').toLowerCase() === 'true') {
    try {
      const resultadoCitacoes = await gerarCitacoesConsagradas(ai, { tema, objetivo });
      citacoes = resultadoCitacoes.citacoes;
      fontesBusca = resultadoCitacoes.fontesBusca;
    } catch (error) {
      console.warn('⚠️ Citações de autores consagrados indisponíveis; seguindo sem elas:', String(error?.message || error).slice(0, 200));
    }
  }
  await onProgress(58, 'Redigindo introdução, fundamentação teórica, metodologia, discussão e conclusão...');
  const resultado = await gerarTextoTCC({
    tema, objetivo, fontes, pageCount, onProgress,
    citacoesConsagradas: citacoes,
    fontesBuscaCitacoes: fontesBusca
  });
  await onProgress(88, 'Auditoria concluída. Preparando os arquivos finais...');
  return resultado;
}

module.exports = {
  gerarTextoTCC,
  gerarRascunhoComPesquisa,
  formatarCitacao,
  ordenarFontesBibliografia,
  aplicarSufixosAno,
  validarVinculoDeEvidencias,
  validarEvidenciasTextuais,
  selecionarTrechoLiteralDaFonte,
  preservarMarcadoresOriginais,
  validarSecoes,
  diagnosticarSecoes,
  contarPalavrasSecoes,
  verificarSustentacaoSemantica,
  substituirMarcadores,
  gerarConsultasBusca,
  gerarCitacoesConsagradas,
  validarCitacoesConsagradas,
  formatarCitacaoConsagrada,
  listarModelosGemini,
  erroPermiteFallbackModelo,
  erroGeminiTransitorio,
  erroFalhaRedeGemini,
  obterTimeoutGeminiMs,
  obterLimiteSaidaTcc,
  obterLimiteReparoJson,
  respostaTruncadaPorLimite,
  etapaPermiteFallbackGratuito,
  gerarConteudoGeminiComRetry,
  prepararRequisicaoGemini,
  gerarConteudoGeminiComModelo,
  obterDiagnosticoRespostaGemini,
  selecionarContextoCorrecaoEvidencia
};
