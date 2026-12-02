const test = require('node:test');
const assert = require('node:assert/strict');
const {
  criarBibliotecaAcademica,
  normalizarDoi,
  validarUrlHttps
} = require('../tcc-academic-library');

function fakeDb() {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (/INSERT INTO tcc_sources/.test(sql)) {
        return { rows: [{ id: 91, title: params[2], doi_normalized: params[0] || null, openalex_id: params[1] || null }] };
      }
      if (/INSERT INTO tcc_project_sources/.test(sql)) return { rows: [{ project_id: params[0], source_id: params[1] }] };
      if (/INSERT INTO tcc_notes/.test(sql)) return { rows: [{ id: 8, content: params[5] }] };
      if (/INSERT INTO tcc_evidence/.test(sql)) return { rows: [{ id: 4, excerpt: params[4] }] };
      if (/UPDATE tcc_project_sources/.test(sql)) return { rows: [{ project_id: params[0], source_id: params[1], reading_status: params[2] }] };
      if (/SELECT s\.\*/.test(sql)) return { rows: [{ id: 91, title: 'Fonte teste' }] };
      if (/SELECT n\.\*/.test(sql)) return { rows: [{ id: 8, content: 'Nota teste' }] };
      return { rows: [], rowCount: 0 };
    }
  };
}

test('normaliza DOI e rejeita links que não sejam HTTPS', () => {
  assert.equal(normalizarDoi('https://doi.org/10.1000/ABC'), '10.1000/abc');
  assert.equal(normalizarDoi('doi: 10.1000/ABC'), '10.1000/abc');
  assert.equal(validarUrlHttps('https://example.org/paper'), 'https://example.org/paper');
  assert.equal(validarUrlHttps('http://example.org/paper'), null);
  assert.equal(validarUrlHttps('javascript:alert(1)'), null);
});

test('cria as tabelas da biblioteca com migrações aditivas e índices', async () => {
  const db = fakeDb();
  const library = criarBibliotecaAcademica({ db });
  await library.initAcademicLibrary();
  assert.equal(db.calls.length, 8);
  assert.ok(db.calls.some(call => call.sql.includes('CREATE TABLE IF NOT EXISTS tcc_sources')));
  assert.ok(db.calls.some(call => call.sql.includes('CREATE TABLE IF NOT EXISTS tcc_project_sources')));
  assert.ok(db.calls.some(call => call.sql.includes('CREATE TABLE IF NOT EXISTS tcc_notes')));
  assert.ok(db.calls.some(call => call.sql.includes('CREATE TABLE IF NOT EXISTS tcc_evidence')));
});

test('salva fonte identificada por DOI e vincula ao projeto', async () => {
  const db = fakeDb();
  const library = criarBibliotecaAcademica({ db });
  const result = await library.saveSource({
    titulo: 'Pesquisa de exemplo',
    autores: ['Ana Silva'],
    ano: 2024,
    doi: 'https://doi.org/10.1000/ABC',
    link: 'https://example.org/paper',
    pdfUrl: 'http://not-secure.example/paper.pdf',
    acessoAberto: true
  }, { projectId: 12, addedBy: 'discord-user' });
  assert.equal(result.id, 91);
  const insert = db.calls.find(call => call.sql.includes('INSERT INTO tcc_sources'));
  assert.equal(insert.params[0], '10.1000/abc');
  assert.equal(insert.params[8], 'https://example.org/paper');
  assert.equal(insert.params[9], null);
  assert.equal(db.calls.filter(call => call.sql.includes('INSERT INTO tcc_project_sources')).length, 1);
});

test('não aceita fonte sem DOI ou OpenAlex ID', async () => {
  const library = criarBibliotecaAcademica({ db: fakeDb() });
  await assert.rejects(library.saveSource({ titulo: 'Fonte sem identificador' }), /DOI ou identificador OpenAlex/);
  await assert.rejects(library.saveSource({ titulo: '' }), /título da fonte/);
});

test('salva fichamento e evidência e valida status de leitura', async () => {
  const db = fakeDb();
  const library = criarBibliotecaAcademica({ db });
  const note = await library.saveNote({ projectId: 12, noteType: 'fichamento', title: 'Método', content: 'Resumo do método' });
  assert.equal(note.id, 8);
  const evidence = await library.saveEvidence({
    projectId: 12, sourceId: 91, claimText: 'A afirmação de exemplo',
    excerpt: 'Trecho extraído da fonte', sourceUrl: 'https://example.org/paper'
  });
  assert.equal(evidence.id, 4);
  const status = await library.updateReadingStatus(12, 91, 'read', 'Leitura concluída');
  assert.equal(status.reading_status, 'read');
  await assert.rejects(library.updateReadingStatus(12, 91, 'invalid'), /Status de leitura inválido/);
});

test('lista fontes e notas de um projeto', async () => {
  const library = criarBibliotecaAcademica({ db: fakeDb() });
  assert.equal((await library.listProjectSources(12)).length, 1);
  assert.equal((await library.listNotes(12)).length, 1);
});
