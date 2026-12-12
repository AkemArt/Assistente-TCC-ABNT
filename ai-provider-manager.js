// Provedor alternativo gratuito via OpenRouter Free Models Router.
// O modelo é FIXADO em "openrouter/free": não leia um nome de modelo pago do ambiente.
// O OpenRouter informa preço $0 para este roteador e limita o plano gratuito a 50 req/dia
// (20 req/min). O provedor pode ficar indisponível ou sem capacidade; a fila existente
// continua sendo responsável pelas novas tentativas persistentes.
const FREE_MODEL = 'openrouter/free';
const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

function freeRouterPermitido() {
  return String(process.env.AI_ALLOW_FREE_ROUTER || '').toLowerCase() === 'true' &&
    Boolean(String(process.env.OPENROUTER_API_KEY || '').trim());
}

function converterConteudoGemini(contents) {
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents)) {
    return contents.map(item => {
      if (typeof item === 'string') return item;
      if (item && typeof item.text === 'string') return item.text;
      return JSON.stringify(item);
    }).join('\n');
  }
  if (contents && typeof contents === 'object' && typeof contents.text === 'string') {
    return contents.text;
  }
  return JSON.stringify(contents ?? {});
}

async function gerarComFreeRouter(request, etapa) {
  if (!freeRouterPermitido()) {
    throw new Error('OpenRouter Free está desativado ou sem chave. Nenhuma API paga será chamada.');
  }
  if (typeof fetch !== 'function') {
    throw new Error('Este runtime Node.js não oferece fetch global para o OpenRouter.');
  }

  const config = request?.config || {};
  const prompt = converterConteudoGemini(request?.contents);
  const payload = {
    model: FREE_MODEL,
    messages: [{ role: 'user', content: prompt }],
    temperature: typeof config.temperature === 'number' ? config.temperature : 0.2
  };
  if (Number.isFinite(Number(config.maxOutputTokens)) && Number(config.maxOutputTokens) > 0) {
    payload.max_tokens = Number(config.maxOutputTokens);
  }
  if (config.responseMimeType === 'application/json') {
    payload.response_format = { type: 'json_object' };
  }

  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.OPENROUTER_API_KEY,
      'Content-Type': 'application/json',
      'X-Title': 'Assistente TCC ABNT'
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120000)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detalhe = String(body?.error?.message || response.statusText || 'Erro sem detalhes').slice(0, 500);
    const error = new Error('OpenRouter Free HTTP ' + response.status + ' durante ' + etapa + ': ' + detalhe);
    error.status = response.status;
    error.provider = 'openrouter-free';
    throw error;
  }

  const choice = body?.choices?.[0];
  const message = choice?.message || {};
  let text = message.content;

  // Alguns modelos servidos pelo roteador devolvem conteúdo em blocos, não em string.
  if (Array.isArray(text)) {
    text = text.map(part => typeof part === 'string' ? part : (part?.text || '')).join('');
  }
  if (typeof text !== 'string' || !text.trim()) {
    const finishReason = String(choice?.finish_reason || 'ausente');
    const refusal = typeof message.refusal === 'string' ? message.refusal.slice(0, 240) : '';
    const hasReasoning = Boolean(message.reasoning || message.reasoning_details);
    const error = new Error(
      'OpenRouter Free retornou resposta sem texto utilizável na etapa ' + etapa +
      ' (finish_reason=' + finishReason +
      ', refusal=' + (refusal || 'não informado') +
      ', reasoning=' + (hasReasoning ? 'presente, não utilizado como conteúdo' : 'ausente') + ').'
    );
    error.provider = 'openrouter-free';
    error.finishReason = finishReason;
    error.refusal = refusal || undefined;
    throw error;
  }

  // Mantém o contrato que ia-tcc.js já consome: response.text.
  // Não inventamos grounding/candidates: tarefas que exigem Google Search continuam no Gemini.
  return {
    text: text.trim(),
    provider: 'openrouter-free',
    model: body?.model || FREE_MODEL,
    candidates: []
  };
}

module.exports = { freeRouterPermitido, gerarComFreeRouter, FREE_MODEL };
