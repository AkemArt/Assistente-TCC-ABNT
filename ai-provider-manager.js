// Fallback opcional para a API OpenAI.
// IMPORTANTE: a API é faturada separadamente do ChatGPT e não é gratuita.
// Por segurança financeira, fica DESATIVADA por padrão e exige duas condições:
// OPENAI_API_KEY + AI_ALLOW_PAID_OPENAI=true. Nunca habilite sem configurar faturamento/limites.
function openAIFallbackPermitido() {
  return String(process.env.AI_ALLOW_PAID_OPENAI || '').toLowerCase() === 'true' &&
    Boolean(String(process.env.OPENAI_API_KEY || '').trim());
}

async function gerarComOpenAI(request, etapa) {
  if (!openAIFallbackPermitido()) {
    throw new Error('Fallback OpenAI desativado para manter o modo sem custos.');
  }
  if (typeof fetch !== 'function') {
    throw new Error('Este runtime Node.js não oferece fetch global para a API OpenAI.');
  }

  const config = request?.config || {};
  const prompt = typeof request?.contents === 'string'
    ? request.contents
    : JSON.stringify(request?.contents ?? request ?? {});
  const modelo = String(process.env.OPENAI_MODEL || 'gpt-4.1-mini').trim();
  const payload = {
    model: modelo,
    messages: [{ role: 'user', content: prompt }],
    temperature: typeof config.temperature === 'number' ? config.temperature : 0.2
  };
  if (Number.isFinite(Number(config.maxOutputTokens)) && Number(config.maxOutputTokens) > 0) {
    payload.max_completion_tokens = Number(config.maxOutputTokens);
  }
  if (config.responseMimeType === 'application/json') {
    payload.response_format = { type: 'json_object' };
  }

  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.OPENAI_API_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120000)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detalhe = String(body?.error?.message || response.statusText || 'Erro sem detalhes').slice(0, 500);
    const error = new Error('OpenAI API HTTP ' + response.status + ' durante ' + etapa + ': ' + detalhe);
    error.status = response.status;
    error.provider = 'openai';
    throw error;
  }

  const text = body?.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('OpenAI não retornou conteúdo na etapa ' + etapa + '.');
  }
  return { text, provider: 'openai', model: modelo };
}

module.exports = { openAIFallbackPermitido, gerarComOpenAI };
