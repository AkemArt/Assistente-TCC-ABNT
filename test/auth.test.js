const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../database');
const auth = require('../auth');

function mockDatabase(handler) {
  const originalQuery = db.query;
  db.query = async (sql, params = []) => handler(String(sql), params);
  return () => { db.query = originalQuery; };
}

test('cadastro rejeita e-mail inválido sem consultar o banco', async () => {
  let calls = 0;
  const restore = mockDatabase(async () => { calls += 1; return { rows: [], rowCount: 0 }; });
  try {
    const result = await auth.registerUser({
      discordUserId: 'discord-test-1',
      discordUsername: 'aluno-teste',
      email: 'email-invalido',
      password: '12345678'
    });
    assert.equal(result.ok, false);
    assert.match(result.message, /e-mail válido/i);
    assert.equal(calls, 0);
  } finally {
    restore();
  }
});

test('cadastro rejeita senha que não tenha exatamente oito dígitos', async () => {
  let calls = 0;
  const restore = mockDatabase(async () => { calls += 1; return { rows: [], rowCount: 0 }; });
  try {
    const result = await auth.registerUser({
      discordUserId: 'discord-test-2',
      discordUsername: 'aluno-teste',
      email: 'aluno@example.com',
      password: '1234abcd'
    });
    assert.equal(result.ok, false);
    assert.match(result.message, /exatamente 8 números/i);
    assert.equal(calls, 0);
  } finally {
    restore();
  }
});

test('cadastro não duplica uma conta Discord já registrada', async () => {
  const restore = mockDatabase(async (sql) => {
    assert.match(sql, /SELECT id, email FROM tcc_users/);
    return { rows: [{ id: '1', email: 'existente@example.com' }], rowCount: 1 };
  });
  try {
    const result = await auth.registerUser({
      discordUserId: 'discord-existente',
      discordUsername: 'aluno-teste',
      email: 'novo@example.com',
      password: '12345678'
    });
    assert.equal(result.ok, false);
    assert.match(result.message, /já está registada/i);
  } finally {
    restore();
  }
});

test('cadastro grava senha derivada e normaliza o e-mail', async () => {
  const statements = [];
  const restore = mockDatabase(async (sql, params) => {
    statements.push({ sql, params });
    if (/SELECT id, email FROM tcc_users/.test(sql)) return { rows: [], rowCount: 0 };
    if (/SELECT id FROM tcc_users/.test(sql)) return { rows: [], rowCount: 0 };
    if (/INSERT INTO tcc_users/.test(sql)) return { rows: [{ id: '7' }], rowCount: 1 };
    throw new Error('Consulta inesperada no teste de cadastro.');
  });
  try {
    const result = await auth.registerUser({
      discordUserId: 'discord-novo',
      discordUsername: 'aluno-teste',
      email: ' ALUNO@EXAMPLE.COM ',
      password: '12345678'
    });
    assert.equal(result.ok, true);
    assert.equal(result.email, 'aluno@example.com');
    const insert = statements.find(item => /INSERT INTO tcc_users/.test(item.sql));
    assert.ok(insert);
    assert.equal(insert.params[2], 'aluno@example.com');
    assert.notEqual(insert.params[3], '12345678');
    assert.match(insert.params[3], /^[a-f0-9]{32}:[a-f0-9]{128}$/);
  } finally {
    restore();
  }
});
