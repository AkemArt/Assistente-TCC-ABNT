const test = require('node:test');
const assert = require('node:assert/strict');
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

function validarZipOffice(buffer, nome) {
  assert.ok(Buffer.isBuffer(buffer), nome + ' deve ser retornado como Buffer.');
  assert.ok(buffer.length > 1000, nome + ' não pode estar vazio ou truncado.');
  assert.deepEqual([...buffer.subarray(0, 2)], [0x50, 0x4b], nome + ' deve possuir assinatura ZIP/Office.');
  assert.deepEqual([...buffer.subarray(-22, -18)], [0x50, 0x4b, 0x05, 0x06], nome + ' deve conter o diretório central ZIP no final.');
}

test('gera DOCX ABNT íntegro a partir de conteúdo estruturado', async () => {
  const docx = await generateTccDocx(project, pesquisa);
  validarZipOffice(docx, 'DOCX');
});

test('gera apresentação PPTX íntegra a partir do mesmo conteúdo', async () => {
  const pptx = await generateTccPptx(project, pesquisa);
  validarZipOffice(pptx, 'PPTX');
});
