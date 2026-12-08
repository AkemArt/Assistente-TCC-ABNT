const test = require('node:test');
const assert = require('node:assert/strict');

const { freeRouterPermitido, gerarComFreeRouter, FREE_MODEL, FREE_MODELS } = require('../ai-provider-manager');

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

test('provedor alternativo usa modelos de chat gratuitos explícitos', async () => {
  assert.equal(FREE_MODEL, 'nvidia/nemotron-3.5-lightning:free');
  assert.ok(FREE_MODELS.length >= 3);
  assert.ok(FREE_MODELS.every(model => model.endsWith(':free')));
  assert.ok(FREE_MODELS.includes('google/gemma-4-26b-a4b-it:free'));
  assert.ok(!FREE_MODELS.includes('baidu/ernie-5.5-flash-preview:free'));
});

test('gera conteúdo e preserva response.text', async () => {
  await withEnv({ AI_ALLOW_FREE_ROUTER: 'true', OPENROUTER_API_KEY: 'test-key' }, async () => {
    const originalFetch = global.fetch;
    let chamada;
    global.fetch = async (url, options) => {
      chamada = { url, options, body: JSON.parse(options.body) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: FREE_MODEL,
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
      assert.equal(chamada.body.model, FREE_MODEL);
      assert.deepEqual(chamada.body.reasoning, { enabled: false });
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

test('tenta o segundo modelo se o primeiro responder sem texto', async () => {
  await withEnv({ AI_ALLOW_FREE_ROUTER: 'true', OPENROUTER_API_KEY: 'test-key' }, async () => {
    const originalFetch = global.fetch;
    const models = [];
    global.fetch = async (_url, options) => {
      const body = JSON.parse(options.body);
      models.push(body.model);
      return {
        ok: true,
        status: 200,
        json: async () => models.length === 1
          ? { choices: [{ message: { reasoning: 'internal only' } }] }
          : { model: body.model, choices: [{ message: { content: 'Texto final utilizável.' } }] }
      };
    };
    try {
      const result = await gerarComFreeRouter({ contents: 'Escreva.' }, 'teste de fallback');
      assert.deepEqual(models, FREE_MODELS.slice(0, 2));
      assert.equal(result.text, 'Texto final utilizável.');
      assert.equal(result.model, FREE_MODELS[1]);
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

test('converte erro HTTP em erro identificável e tenta o fallback', async () => {
  await withEnv({ AI_ALLOW_FREE_ROUTER: 'true', OPENROUTER_API_KEY: 'test-key' }, async () => {
    const originalFetch = global.fetch;
    let chamadas = 0;
    global.fetch = async (_url, options) => {
      chamadas += 1;
      if (chamadas === 1) {
        return {
          ok: false,
          status: 429,
          statusText: 'Too Many Requests',
          json: async () => ({ error: { message: 'Daily limit reached' } })
        };
      }
      const body = JSON.parse(options.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ model: body.model, choices: [{ message: { content: 'Fallback OK.' } }] })
      };
    };
    try {
      const result = await gerarComFreeRouter({ contents: 'teste' }, 'fallback HTTP');
      assert.equal(chamadas, 2);
      assert.equal(result.text, 'Fallback OK.');
    } finally {
      global.fetch = originalFetch;
    }
  });
});
