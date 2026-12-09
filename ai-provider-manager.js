// Provedor alternativo gratuito via modelos gratuitos explícitos do OpenRouter.
// Não usa openrouter/free: o roteador pode escolher modelos de raciocínio/classificação
// que retornam reasoning ou saída estruturada sem message.content utilizável para redação.
// A lista contém somente modelos de chat com saída textual e preço $0 verificado.
// A disponibilidade e os limites continuam sujeitos ao OpenRouter e aos provedores.
// Modelos de chat com saída textual listados como gratuitos pelo OpenRouter.
// A disponibilidade varia por provedor; erros 429/404 são tratados como falha
// daquele modelo e o fallback tenta o próximo sem recorrer a modelos pagos.
const FREE_MODELS = [
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'nvidia/nemotron-3.5-super-vl:free'
];
const FREE_MODEL = FREE_MODELS[0];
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
    }).join('\\n');
  }
  if (contents && typeof contents === 'object' && typeof contents.text === 'string') {
    return contents.text;
  }
  return JSON.stringify(contents ?? {});
}

function extrairTexto(message) {
  let value = message?.content;
  if (Array.isArray(value)) {
    value = value.map(part => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      return '';
    }).join('');
  }
  return typeof value === 'string' ? value.trim() : '';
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
  const erros = [];

  for (const model of FREE_MODELS) {
    const payload = {
      model,
      messages: [{ role: 'user', content: prompt }],
      temperature: typeof config.temperature === 'number' ? config.temperature : 0.2,
      // Evita que modelos com modo de raciocínio consumam a saída sem produzir texto final.
      reasoning: { enabled: false }
    };
    if (Number.isFinite(Number(config.maxOutputTokens)) && Number(config.maxOutputTokens) > 0) {
      payload.max_tokens = Number(config.maxOutputTokens);
    }
    if (config.responseMimeType === 'application/json') {
      payload.response_format = { type: 'json_object' };
    }

    try {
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
        const detalhe = String(body?.error?.message || response.statusText || 'Erro sem detalhes').slice(0, 300);
        erros.push(model + ': HTTP ' + response.status + ' - ' + detalhe);
        console.warn('⚠️ OpenRouter Free: modelo ' + model + ' indisponível na etapa ' + etapa + '. Tentando o próximo.');
        continue;
      }

      const choice = body?.choices?.[0];
      const message = choice?.message || {};
      const text = extrairTexto(message);
      if (!text) {
        const finishReason = String(choice?.finish_reason || 'ausente');
        const hasReasoning = Boolean(message.reasoning || message.reasoning_details);
        erros.push(model + ': resposta sem texto (finish_reason=' + finishReason +
          ', reasoning=' + (hasReasoning ? 'presente' : 'ausente') + ')');
        console.warn('⚠️ OpenRouter Free: modelo ' + model + ' não retornou texto na etapa ' + etapa + '. Tentando o próximo.');
        continue;
      }

      console.log('🤖 [' + etapa + '] Provedor utilizado: OpenRouter Free (' + model + ').');
      return {
        text,
        provider: 'openrouter-free',
        model: body?.model || model,
        finishReason: choice?.finish_reason || null,
        usage: body?.usage || null,
        candidates: []
      };
    } catch (error) {
      erros.push(model + ': ' + String(error?.message || 'erro de rede').slice(0, 300));
      console.warn('⚠️ OpenRouter Free: falha no modelo ' + model + ' na etapa ' + etapa + '. Tentando o próximo.');
    }
  }

  const error = new Error(
    'Nenhum modelo gratuito do OpenRouter retornou texto utilizável na etapa ' + etapa +
    '. Detalhes: ' + erros.join(' | ')
  );
  error.provider = 'openrouter-free';
  error.status = erros.some(item => item.includes('HTTP 429')) ? 429 : undefined;
  throw error;
}

module.exports = { freeRouterPermitido, gerarComFreeRouter, FREE_MODEL, FREE_MODELS };
