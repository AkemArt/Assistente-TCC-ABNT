const test = require('node:test');
const assert = require('node:assert/strict');
const { inflateRawSync } = require('node:zlib');
const { generateTccDocx, generateTccPptx } = require('../tcc-projects');

const project = {
  studentName: 'Estudante de teste',
  advisorName: 'Orientador de teste',
  institution: 'Instituição de teste',
  course: 'Curso de teste',
  courseAndInstitution: 'Curso de teste — Instituição de teste',
  title: 'Aplicação de métodos de análise de dados em um estudo demonstrativo',
  objective: 'Avaliar a organização de um projeto acadêmico.',
  pageCount: '2',
  city: 'São Paulo',
  year: 2026
};

const pesquisa = {
  secoes: {
    introducao: ['Este é um parágrafo demonstrativo para validar a montagem do documento Word.'],
    problemaPesquisa: ['Como organizar um projeto acadêmico de forma verificável?'],
    objetivos: ['Avaliar a estrutura e a integridade dos documentos gerados.'],
    fundamentacaoTeorica: ['A fundamentação teórica deverá ser preenchida com fontes reais e verificadas na geração final.'],
    metodologia: ['Será adotada uma metodologia demonstrativa para este teste técnico de formatação.'],
    discussao: ['O teste verifica somente a integridade dos arquivos, não a qualidade científica do conteúdo.'],
    conclusao: ['A geração do arquivo deverá produzir um contêiner Office íntegro.'],
    limitacoes: ['Conteúdo fictício usado exclusivamente no teste automatizado.'],
    verificacoes: ['Não utilizar este conteúdo como trabalho acadêmico.']
  },
  referencias: [],
  fontesCitadas: [],
  relatorioPesquisa: 'TESTE TÉCNICO — conteúdo demonstrativo, não destinado a uso acadêmico.'
};

function extrairArquivosZip(buffer, nome) {
  assert.ok(Buffer.isBuffer(buffer), nome + ' deve ser retornado como Buffer.');
  assert.ok(buffer.length > 1000, nome + ' não pode estar vazio ou truncado.');
  assert.equal(buffer.readUInt32LE(0), 0x04034b50, nome + ' deve começar com um cabeçalho ZIP local.');

  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.notEqual(eocd, -1, nome + ' deve conter o diretório central ZIP.');

  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  const arquivos = new Map();
  let cursor = centralOffset;

  for (let i = 0; i < totalEntries; i++) {
    assert.equal(buffer.readUInt32LE(cursor), 0x02014b50, nome + ' possui entrada inválida no diretório central.');
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const fileName = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);

    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50, nome + ' possui cabeçalho local inválido.');
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataOffset, dataOffset + compressedSize);
    let data;

    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = inflateRawSync(compressed);
    else assert.fail(nome + ' usa método ZIP não suportado: ' + method);

    assert.equal(data.length, uncompressedSize, nome + ' contém tamanho descompactado inconsistente em ' + fileName);
    arquivos.set(fileName, data);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return arquivos;
}

function validarDocumentoOffice(buffer, nome, arquivoPrincipal, marcador) {
  const arquivos = extrairArquivosZip(buffer, nome);
  assert.ok(arquivos.has('[Content_Types].xml'), nome + ' deve conter [Content_Types].xml.');
  assert.ok(arquivos.has(arquivoPrincipal), nome + ' deve conter ' + arquivoPrincipal + '.');
  const tipos = arquivos.get('[Content_Types].xml').toString('utf8');
  const principal = arquivos.get(arquivoPrincipal).toString('utf8');
  assert.match(tipos, /<Types[\\s>]/, nome + ' deve conter os tipos de conteúdo Office.');
  assert.ok(principal.includes(marcador), nome + ' deve conter a estrutura XML principal esperada.');
}

test('gera DOCX ABNT íntegro e com XML principal válido', async () => {
  const docx = await generateTccDocx(project, pesquisa);
  validarDocumentoOffice(docx, 'DOCX', 'word/document.xml', '<w:document');
});

test('gera apresentação PPTX íntegra e com XML principal válido', async () => {
  const pptx = await generateTccPptx(project, pesquisa);
  validarDocumentoOffice(pptx, 'PPTX', 'ppt/presentation.xml', '<p:presentation');
});
