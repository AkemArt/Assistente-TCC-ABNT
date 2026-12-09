const test = require('node:test');
const assert = require('node:assert/strict');
const { validarSecoes, diagnosticarSecoes } = require('../ia-tcc');

function estruturaValida() {
  return {
    introducao: ['Introdução com conteúdo acadêmico suficiente para validação.'],
    problemaPesquisa: ['Pergunta de pesquisa claramente delimitada para este estudo.'],
    objetivos: ['Objetivo geral e específicos descritos de forma clara.'],
    fundamentacaoTeorica: ['Fundamentação teórica com desenvolvimento conceitual suficiente.'],
    metodologia: ['Metodologia proposta e compatível com o objetivo informado.'],
    discussao: ['Discussão crítica relacionada às fontes e ao tema estudado.'],
    conclusao: ['Conclusão coerente com o objetivo e as limitações apresentadas.'],
    evidencias: [{
      secao: 'introducao',
      indiceParagrafo: 0,
      fonteId: 'F1',
      trecho: 'trecho literal extraído da fonte'
    }]
  };
}

test('aceita a estrutura mínima com metadados auxiliares opcionais ausentes', () => {
  const dados = estruturaValida();
  assert.equal(validarSecoes(dados), true);
  assert.deepEqual(diagnosticarSecoes(dados), []);
});

test('rejeita evidência sem trecho literal e informa o campo ausente', () => {
  const dados = estruturaValida();
  delete dados.evidencias[0].trecho;
  assert.equal(validarSecoes(dados), false);
  assert.match(diagnosticarSecoes(dados).join(' '), /trecho/);
});

test('rejeita seções textuais vazias ou com parágrafos curtos', () => {
  const dados = estruturaValida();
  dados.metodologia = ['curto'];
  assert.equal(validarSecoes(dados), false);
  assert.match(diagnosticarSecoes(dados).join(' '), /metodologia/);
});

test('rejeita chaves extras sem descartar silenciosamente o conteúdo', () => {
  const dados = estruturaValida();
  dados.resultadoInventado = ['não deve ser aceito'];
  assert.equal(validarSecoes(dados), false);
  assert.match(diagnosticarSecoes(dados).join(' '), /resultadoInventado/);
});
