const test = require('node:test');
const assert = require('node:assert/strict');

const {
  erroFalhaRedeGemini,
  erroGeminiTransitorio,
  obterTimeoutGeminiMs,
  obterLimiteSaidaTcc,
  obterLimiteReparoJson,
  obterDiagnosticoRespostaGemini
} = require('../ia-tcc');

async function withEnv(value, fn) {
  const anterior = process.env.GEMINI_TIMEOUT_MS;
  if (value === undefined) delete process.env.GEMINI_TIMEOUT_MS;
  else process.env.GEMINI_TIMEOUT_MS = String(value);
  try { return await fn(); }
  finally {
    if (anterior === undefined) delete process.env.GEMINI_TIMEOUT_MS;
    else process.env.GEMINI_TIMEOUT_MS = anterior;
  }
}

test('identifica timeout e falhas comuns de rede do Gemini', () => {
  assert.equal(erroFalhaRedeGemini(Object.assign(new Error('request timed out'), { name: 'TimeoutError' })), true);
  assert.equal(erroFalhaRedeGemini(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } })), true);
  assert.equal(erroFalhaRedeGemini(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), true);
  assert.equal(erroFalhaRedeGemini(new Error('invalid API key')), false);
});

test('classifica indisponibilidade transitória, mas não confunde cota esgotada com rede', () => {
  assert.equal(erroGeminiTransitorio(Object.assign(new Error('HTTP 503 service unavailable'), { status: 503 })), true);
  assert.equal(erroGeminiTransitorio(Object.assign(new Error('network timeout'), { name: 'TimeoutError' })), true);
  assert.equal(erroGeminiTransitorio(new Error('You exceeded your current quota; check your plan and billing')), false);
});

test('usa timeout padrão de três minutos e respeita limites configuráveis', async () => {
  await withEnv(undefined, () => assert.equal(obterTimeoutGeminiMs(), 180000));
  await withEnv(45000, () => assert.equal(obterTimeoutGeminiMs(), 45000));
  await withEnv(1000, () => assert.equal(obterTimeoutGeminiMs(), 30000));
  await withEnv(900000, () => assert.equal(obterTimeoutGeminiMs(), 600000));
  await withEnv('invalido', () => assert.equal(obterTimeoutGeminiMs(), 180000));
});

test('usa orçamento de saída suficiente para JSON acadêmico com evidências', () => {
  assert.equal(obterLimiteSaidaTcc(2), 16384);
  assert.equal(obterLimiteSaidaTcc(4), 16384);
  assert.equal(obterLimiteSaidaTcc(10), 16384);
  assert.equal(obterLimiteSaidaTcc(15), 32768);
  assert.equal(obterLimiteSaidaTcc(60), 32768);
});

test('duplica o orçamento de tokens na recuperação de JSON sem ultrapassar 32.768', () => {
  assert.equal(obterLimiteReparoJson(8192), 16384);
  assert.equal(obterLimiteReparoJson(16384), 32768);
  assert.equal(obterLimiteReparoJson(32768), 32768);
  assert.equal(obterLimiteReparoJson(undefined), 16384);
});

test('lê finish reason e contagem de tokens do formato real de resposta Gemini', () => {
  assert.deepEqual(
    obterDiagnosticoRespostaGemini({
      candidates: [{ finishReason: 'MAX_TOKENS' }],
      usageMetadata: { candidatesTokenCount: 8192, promptTokenCount: 12000 }
    }),
    { finishReason: 'MAX_TOKENS', completionTokens: 8192, promptTokens: 12000 }
  );
});
