const test = require('node:test');
const assert = require('node:assert/strict');

const { openAIFallbackPermitido } = require('../ai-provider-manager');

test('fallback OpenAI permanece desativado por padrão', () => {
  const flagAnterior = process.env.AI_ALLOW_PAID_OPENAI;
  const chaveAnterior = process.env.OPENAI_API_KEY;
  delete process.env.AI_ALLOW_PAID_OPENAI;
  process.env.OPENAI_API_KEY = 'chave-de-teste';

  assert.equal(openAIFallbackPermitido(), false);

  if (flagAnterior === undefined) delete process.env.AI_ALLOW_PAID_OPENAI;
  else process.env.AI_ALLOW_PAID_OPENAI = flagAnterior;
  if (chaveAnterior === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = chaveAnterior;
});

test('fallback OpenAI exige ativação explícita e chave', () => {
  const flagAnterior = process.env.AI_ALLOW_PAID_OPENAI;
  const chaveAnterior = process.env.OPENAI_API_KEY;

  process.env.AI_ALLOW_PAID_OPENAI = 'true';
  delete process.env.OPENAI_API_KEY;
  assert.equal(openAIFallbackPermitido(), false);

  process.env.OPENAI_API_KEY = 'chave-de-teste';
  assert.equal(openAIFallbackPermitido(), true);

  if (flagAnterior === undefined) delete process.env.AI_ALLOW_PAID_OPENAI;
  else process.env.AI_ALLOW_PAID_OPENAI = flagAnterior;
  if (chaveAnterior === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = chaveAnterior;
});
