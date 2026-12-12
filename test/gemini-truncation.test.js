const test = require('node:test');
const assert = require('node:assert/strict');

const {
  respostaTruncadaPorLimite,
  prepararRequisicaoGemini,
  gerarConteudoGeminiComModelo
} = require('../ia-tcc');

test('detecta resposta truncada por MAX_TOKENS', () => {
  assert.equal(respostaTruncadaPorLimite({ candidates: [{ finishReason: 'MAX_TOKENS' }] }), true);
  assert.equal(respostaTruncadaPorLimite({ candidates: [{ finishReason: 'STOP' }] }), false);
  assert.equal(respostaTruncadaPorLimite({}), false);
});

test('limita o raciocínio somente em etapas de correção/reparo JSON do Gemini 3', () => {
  const base = { model: 'gemini-3.8-flash', contents: 'x', config: { responseMimeType: 'application/json' } };

  const correcao = prepararRequisicaoGemini(base, 'correção pontual de afirmações sem sustentação científica');
  assert.deepEqual(correcao.config.thinkingConfig, { thinkingLevel: 'LOW' });

  const redacao = prepararRequisicaoGemini(base, 'redação acadêmica do TCC');
  assert.equal(redacao.config.thinkingConfig, undefined);

  const modeloAntigo = prepararRequisicaoGemini({ ...base, model: 'gemini-2.5-flash' }, 'reparação de JSON malformado: teste');
  assert.equal(modeloAntigo.config.thinkingConfig, undefined);

  const comBusca = prepararRequisicaoGemini(
    { ...base, config: { ...base.config, tools: [{ googleSearch: {} }] } },
    'recuperação individual'
  );
  assert.equal(comBusca.config.thinkingConfig, undefined);

  const jaConfigurado = prepararRequisicaoGemini(
    { ...base, config: { ...base.config, thinkingConfig: { thinkingBudget: 0 } } },
    'correção'
  );
  assert.deepEqual(jaConfigurado.config.thinkingConfig, { thinkingBudget: 0 });
});

test('amplia progressivamente o limite até obter JSON completo', async () => {
  const chamadas = [];
  const ai = {
    models: {
      generateContent: async requisicao => {
        chamadas.push(requisicao);
        return chamadas.length < 4
          ? { text: '{"correcoes":[{"par', candidates: [{ finishReason: 'MAX_TOKENS' }] }
          : { text: '{"correcoes":[]}', candidates: [{ finishReason: 'STOP' }] };
      }
    }
  };

  const resposta = await gerarConteudoGeminiComModelo(ai, {
    model: 'gemini-3.8-flash',
    contents: 'x',
    config: { responseMimeType: 'application/json', maxOutputTokens: 4096 }
  }, 'correção pontual de teste');

  assert.equal(chamadas.length, 4);
  assert.deepEqual(chamadas.map(item => item.config.maxOutputTokens), [4096, 8192, 16384, 32768]);
  assert.deepEqual(JSON.parse(resposta.text), { correcoes: [] });
});

test('interrompe explicitamente se o Gemini continuar truncando no limite máximo', async () => {
  let total = 0;
  const ai = {
    models: {
      generateContent: async () => {
        total += 1;
        return { text: '{"incompleto":', candidates: [{ finishReason: 'MAX_TOKENS' }] };
      }
    }
  };
  await assert.rejects(
    gerarConteudoGeminiComModelo(ai, {
      model: 'gemini-3.8-flash',
      contents: 'x',
      config: { responseMimeType: 'application/json', maxOutputTokens: 4096 }
    }, 'recuperação individual de teste'),
    error => error.code === 'GEMINI_MAX_TOKENS_EXHAUSTED'
  );
  assert.equal(total, 5);
});

test('não repete a chamada quando a resposta termina normalmente', async () => {
  let total = 0;
  const ai = {
    models: {
      generateContent: async () => {
        total += 1;
        return { text: '{"ok":true}', candidates: [{ finishReason: 'STOP' }] };
      }
    }
  };
  await gerarConteudoGeminiComModelo(ai, {
    model: 'gemini-3.8-flash',
    contents: 'x',
    config: { responseMimeType: 'application/json', maxOutputTokens: 4096 }
  }, 'redação acadêmica do TCC');
  assert.equal(total, 1);
});
