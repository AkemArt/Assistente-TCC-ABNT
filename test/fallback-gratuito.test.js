const test = require('node:test');
const assert = require('node:assert/strict');

const { etapaPermiteFallbackGratuito, gerarConteudoGeminiComRetry } = require('../ia-tcc');

test('todas as etapas, inclusive as acadêmicas, podem usar o fallback gratuito', () => {
  for (const etapa of [
    'redação acadêmica do TCC',
    'auditoria semântica das evidências',
    'correção pontual de afirmações sem sustentação científica',
    'reparação de JSON malformado: redação acadêmica do TCC',
    'ajuste de extensão do TCC',
    'geração de consultas de busca'
  ]) {
    assert.equal(etapaPermiteFallbackGratuito(etapa), true, etapa);
  }
});

function geminiFora(mensagem, status) {
  return { models: { generateContent: async () => { const erro = new Error(mensagem); erro.status = status; throw erro; } } };
}
async function comEnv(fn) {
  const f = global.fetch, flag = process.env.AI_ALLOW_FREE_ROUTER, chave = process.env.OPENROUTER_API_KEY;
  process.env.AI_ALLOW_FREE_ROUTER = 'true';
  process.env.OPENROUTER_API_KEY = 'chave-de-teste';
  try { return await fn(); } finally {
    global.fetch = f;
    if (flag === undefined) delete process.env.AI_ALLOW_FREE_ROUTER; else process.env.AI_ALLOW_FREE_ROUTER = flag;
    if (chave === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = chave;
  }
}

test('cota esgotada ou 503 do Gemini na redação passa para o OpenRouter', async () => {
  await comEnv(async () => {
    let chamadas = 0;
    global.fetch = async () => { chamadas += 1; return { ok: true, status: 200, json: async () => ({ model: 'x', choices: [{ message: { content: '{"ok":true}' } }] }) }; };
    const r = await gerarConteudoGeminiComRetry(geminiFora('RESOURCE_EXHAUSTED: You exceeded your current quota', 'RESOURCE_EXHAUSTED'),
      { contents: 'x', config: { responseMimeType: 'application/json' } }, 'redação acadêmica do TCC');
    assert.equal(r.text, '{"ok":true}');
    assert.ok(chamadas >= 1);
  });
});

test('se o OpenRouter também falhar, o erro original do Gemini é propagado (para o bot enfileirar)', async () => {
  await comEnv(async () => {
    global.fetch = async () => { throw new Error('openrouter fora'); };
    await assert.rejects(
      () => gerarConteudoGeminiComRetry(geminiFora('RESOURCE_EXHAUSTED: You exceeded your current quota', 'RESOURCE_EXHAUSTED'),
        { contents: 'x', config: { responseMimeType: 'application/json' } }, 'redação acadêmica do TCC'),
      /RESOURCE_EXHAUSTED|quota/i
    );
  });
});

test('etapa simples ainda pode usar o fallback gratuito quando habilitado', async () => {
  const anteriorFetch = global.fetch;
  const anteriorFlag = process.env.AI_ALLOW_FREE_ROUTER;
  const anteriorChave = process.env.OPENROUTER_API_KEY;
  let chamadasFetch = 0;
  global.fetch = async () => {
    chamadasFetch += 1;
    return { ok: true, status: 200, json: async () => ({ model: 'x', choices: [{ message: { content: '{"ok":true}' } }] }) };
  };
  process.env.AI_ALLOW_FREE_ROUTER = 'true';
  process.env.OPENROUTER_API_KEY = 'chave-de-teste';

  const ai = {
    models: {
      generateContent: async () => {
        const erro = new Error('RESOURCE_EXHAUSTED: You exceeded your current quota');
        erro.status = 'RESOURCE_EXHAUSTED';
        throw erro;
      }
    }
  };

  try {
    const resposta = await gerarConteudoGeminiComRetry(ai, { contents: 'x', config: { responseMimeType: 'application/json' } }, 'geração de consultas de busca');
    assert.equal(chamadasFetch, 1);
    assert.equal(resposta.text, '{"ok":true}');
  } finally {
    global.fetch = anteriorFetch;
    if (anteriorFlag === undefined) delete process.env.AI_ALLOW_FREE_ROUTER; else process.env.AI_ALLOW_FREE_ROUTER = anteriorFlag;
    if (anteriorChave === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = anteriorChave;
  }
});
