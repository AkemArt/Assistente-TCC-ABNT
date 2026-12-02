const test = require('node:test');
const assert = require('node:assert/strict');

const { freeRouterPermitido, FREE_MODEL } = require('../ai-provider-manager');

function withEnv(values, fn) {
  const previous = {};
  for (const key of Object.keys(values)) {
    previous[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  try { fn(); }
  finally {
    for (const key of Object.keys(values)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

test('OpenRouter Free permanece desativado por padrão', () => {
  withEnv({ AI_ALLOW_FREE_ROUTER: undefined, OPENROUTER_API_KEY: 'test-key' }, () => {
    assert.equal(freeRouterPermitido(), false);
  });
});

test('OpenRouter Free exige ativação explícita e chave', () => {
  withEnv({ AI_ALLOW_FREE_ROUTER: 'true', OPENROUTER_API_KEY: undefined }, () => {
    assert.equal(freeRouterPermitido(), false);
  });
  withEnv({ AI_ALLOW_FREE_ROUTER: 'true', OPENROUTER_API_KEY: 'test-key' }, () => {
    assert.equal(freeRouterPermitido(), true);
  });
});

test('provedor alternativo está fixado no roteador gratuito', () => {
  assert.equal(FREE_MODEL, 'openrouter/free');
});
