const test = require('node:test');
const assert = require('node:assert/strict');
const { validarSecoes, diagnosticarSecoes, validarEvidenciasTextuais } = require('../ia-tcc');

function estruturaValida() {
  return {
    introducao: ['Introdução com conteúdo acadêmico suficiente para validação. [F1]'],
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
      afirmacao: 'Introdução com conteúdo acadêmico suficiente para validação',
      trecho: 'trecho literal extraído da fonte'
    }]
  };
}

test('aceita a estrutura mínima com metadados auxiliares opcionais ausentes', () => {
  const dados = estruturaValida();
  assert.equal(validarSecoes(dados), true);
  assert.deepEqual(diagnosticarSecoes(dados), []);
});

test('rejeita evidência cuja fonte não aparece no parágrafo indicado', () => {
  const dados = estruturaValida();
  dados.introducao = ['Introdução acadêmica sem marcador de fonte no texto.'];
  assert.equal(validarSecoes(dados), false);
  assert.match(diagnosticarSecoes(dados).join(' '), /não corresponde de forma única a um parágrafo com o mesmo marcador/);
});

test('rejeita marcador de fonte sem registro de evidência correspondente', () => {
  const dados = estruturaValida();
  dados.evidencias = [];
  assert.equal(validarSecoes(dados), false);
  assert.match(diagnosticarSecoes(dados).join(' '), /evidencias/);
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

test('consolida trechos literais divergentes para a mesma afirmação e fonte', () => {
  const paragrafo = 'A inteligência artificial generativa pode apoiar aprendizagem ativa e feedback personalizado no ensino superior [F1].';
  const dados = {
    introducao: [paragrafo],
    problemaPesquisa: ['Pergunta de pesquisa claramente delimitada para este estudo.'],
    objetivos: ['Objetivo geral e específicos descritos de forma clara.'],
    fundamentacaoTeorica: ['Fundamentação teórica com desenvolvimento conceitual suficiente.'],
    metodologia: ['Metodologia proposta e compatível com o objetivo informado.'],
    discussao: ['Discussão crítica relacionada às fontes e ao tema estudado.'],
    conclusao: ['Conclusão coerente com o objetivo e as limitações apresentadas.'],
    evidencias: [
      { secao: 'introducao', indiceParagrafo: 0, fonteId: 'F1', afirmacao: 'A inteligência artificial generativa pode apoiar aprendizagem ativa e feedback personalizado no ensino superior', trecho: 'dados recentes demonstram resultados positivos consistentes' },
      { secao: 'introducao', indiceParagrafo: 0, fonteId: 'F1', afirmacao: 'A inteligência artificial generativa pode apoiar aprendizagem ativa e feedback personalizado no ensino superior', trecho: 'inteligência artificial generativa pode apoiar' }
    ]
  };
  const fontes = [{
    idFonte: 'F1',
    titulo: 'Estudo sobre IA generativa no ensino superior',
    resumo: 'O artigo informa que inteligência artificial generativa pode apoiar aprendizagem ativa. Também descreve que dados recentes demonstram resultados positivos consistentes em determinados contextos.'
  }];

  const resultado = validarEvidenciasTextuais(dados, fontes);
  assert.equal(resultado.length, 1);
  assert.equal(resultado[0].fonteId, 'F1');
  assert.equal(resultado[0].trecho, 'inteligência artificial generativa pode apoiar');
});

test('continua rejeitando trechos que não existem no texto da fonte', () => {
  const dados = {
    introducao: ['A inteligência artificial generativa pode apoiar aprendizagem ativa [F1].'],
    problemaPesquisa: ['Pergunta de pesquisa claramente delimitada para este estudo.'],
    objetivos: ['Objetivo geral e específicos descritos de forma clara.'],
    fundamentacaoTeorica: ['Fundamentação teórica com desenvolvimento conceitual suficiente.'],
    metodologia: ['Metodologia proposta e compatível com o objetivo informado.'],
    discussao: ['Discussão crítica relacionada às fontes e ao tema estudado.'],
    conclusao: ['Conclusão coerente com o objetivo e as limitações apresentadas.'],
    evidencias: [{ secao: 'introducao', indiceParagrafo: 0, fonteId: 'F1', trecho: 'afirmação inexistente na publicação científica' }]
  };
  const fontes = [{
    idFonte: 'F1',
    titulo: 'Estudo acadêmico',
    resumo: 'Este resumo apresenta conteúdo diferente e não contém a afirmação citada.'
  }];

  assert.throws(
    () => validarEvidenciasTextuais(dados, fontes),
    /não foi localizado e não existe excerto literal suficientemente relacionado/
  );
});
