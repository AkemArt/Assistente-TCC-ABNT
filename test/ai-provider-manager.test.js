const test = require('node:test');
const assert = require('node:assert/strict');

const { freeRouterPermitido, gerarComFreeRouter, FREE_MODEL } = require('../ai-provider-manager');

async function withEnv(values, fn) {
  const previous = {};
  for (const key of Object.keys(values)) {
    previous[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  try { return await fn(); }
  finally {
    for (const key of Object.keys(values)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

test('OpenRouter Free permanece desativado por padrão', async () => {
  await withEnv({ AI_ALLOW_FREE_ROUTER: undefined, OPENROUTER_API_KEY: 'test-key' }, () => {
    assert.equal(freeRouterPermitido(), false);
  });
});

test('OpenRouter Free exige ativação explícita e chave', async () => {
  await withEnv({ AI_ALLOW_FREE_ROUTER: 'true', OPENROUTER_API_KEY: undefined }, () => {
    assert.equal(freeRouterPermitido(), false);
  });
  await withEnv({ AI_ALLOW_FREE_ROUTER: 'true', OPENROUTER_API_KEY: 'test-key' }, () => {
    assert.equal(freeRouterPermitido(), true);
  });
});

test('provedor alternativo está fixado no roteador gratuito', async () => {
  assert.equal(FREE_MODEL, 'openrouter/free');
});

test('gera conteúdo pelo endpoint compatível e preserva response.text', async () => {
  await withEnv({ AI_ALLOW_FREE_ROUTER: 'true', OPENROUTER_API_KEY: 'test-key' }, async () => {
    const originalFetch = global.fetch;
    let chamada;
    global.fetch = async (url, options) => {
      chamada = { url, options, body: JSON.parse(options.body) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: 'provider/free-model',
          choices: [{ message: { content: '{"ok":true}' } }]
        })
      };
    };

    try {
      const result = await gerarComFreeRouter({
        contents: 'Retorne JSON válido.',
        config: { responseMimeType: 'application/json', temperature: 0.1, maxOutputTokens: 300 }
      }, 'teste unitário');

      assert.equal(chamada.url, 'https://openrouter.ai/api/v1/chat/completions');
      assert.equal(chamada.options.headers.Authorization, 'Bearer test-key');
      assert.equal(chamada.body.model, 'openrouter/free');
      assert.deepEqual(chamada.body.response_format, { type: 'json_object' });
      assert.equal(chamada.body.max_tokens, 300);
      assert.equal(result.text, '{"ok":true}');
      assert.deepEqual(result.candidates, []);
      assert.equal(result.provider, 'openrouter-free');
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('não chama a rede quando o provedor gratuito está desativado', async () => {
  await withEnv({ AI_ALLOW_FREE_ROUTER: 'false', OPENROUTER_API_KEY: 'test-key' }, async () => {
    const originalFetch = global.fetch;
    let chamadas = 0;
    global.fetch = async () => { chamadas += 1; throw new Error('Não deveria chamar'); };
    try {
      await assert.rejects(
        gerarComFreeRouter({ contents: 'teste' }, 'teste'),
        /desativado ou sem chave/
      );
      assert.equal(chamadas, 0);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('converte erro HTTP em erro identificável sem ocultar o status', async () => {
  await withEnv({ AI_ALLOW_FREE_ROUTER: 'true', OPENROUTER_API_KEY: 'test-key' }, async () => {
    const originalFetch = global.fetch;
    global.fetch = async () => ({
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
      json: async () => ({ error: { message: 'Daily limit reached' } })
    });
    try {
      await assert.rejects(
        gerarComFreeRouter({ contents: 'teste' }, 'teste'),
        error => error.status === 429 && error.provider === 'openrouter-free' &&
          /Daily limit reached/.test(error.message)
      );
    } finally {
      global.fetch = originalFetch;
    }
  });
});
