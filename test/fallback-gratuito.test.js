const test = require('node:test');
const assert = require('node:assert/strict');

const { etapaPermiteFallbackGratuito, gerarConteudoGeminiComRetry } = require('../ia-tcc');

test('etapas acadêmicas não usam o fallback gratuito', () => {
  for (const etapa of [
    'redação acadêmica do TCC',
    'auditoria semântica das evidências',
    'correção pontual de afirmações sem sustentação científica',
    'reparação de JSON malformado: redação acadêmica do TCC',
    'recuperação individual da correção de evidência'
  ]) {
    assert.equal(etapaPermiteFallbackGratuito(etapa), false, etapa);
  }
  assert.equal(etapaPermiteFallbackGratuito('geração de consultas de busca'), true);
});

test('cota esgotada do Gemini na redação é propagada sem chamar o OpenRouter', async () => {
  const anteriorFetch = global.fetch;
  const anteriorFlag = process.env.AI_ALLOW_FREE_ROUTER;
  const anteriorChave = process.env.OPENROUTER_API_KEY;
  let chamadasFetch = 0;
  global.fetch = async () => { chamadasFetch += 1; throw new Error('não deveria chamar'); };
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
    await assert.rejects(
      () => gerarConteudoGeminiComRetry(ai, { contents: 'x', config: { responseMimeType: 'application/json' } }, 'redação acadêmica do TCC'),
      /RESOURCE_EXHAUSTED|quota/i
    );
    assert.equal(chamadasFetch, 0);
  } finally {
    global.fetch = anteriorFetch;
    if (anteriorFlag === undefined) delete process.env.AI_ALLOW_FREE_ROUTER; else process.env.AI_ALLOW_FREE_ROUTER = anteriorFlag;
    if (anteriorChave === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = anteriorChave;
  }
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
