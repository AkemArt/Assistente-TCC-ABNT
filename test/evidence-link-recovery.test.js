'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validarEvidenciasTextuais, selecionarTrechoLiteralDaFonte } = require('../ia-tcc');

const fonte = {
  idFonte: 'F1',
  titulo: 'Estudo sobre IA no ensino superior',
  resumo: 'A inteligência artificial generativa pode apoiar atividades de aprendizagem no ensino superior quando utilizada com orientação pedagógica e avaliação crítica dos resultados.',
  statusTextoCompleto: 'Somente resumo disponível'
};

function dadosBase({ introducao, evidencias }) {
  return {
    introducao,
    problemaPesquisa: [],
    objetivos: [],
    fundamentacaoTeorica: [],
    metodologia: [],
    discussao: [],
    conclusao: [],
    evidencias
  };
}

test('recupera índice estrutural incorreto quando há um único parágrafo para a mesma fonte', () => {
  const paragrafo = 'A inteligência artificial generativa pode apoiar atividades de aprendizagem no ensino superior, desde que exista orientação pedagógica e avaliação crítica. [F1]';
  const resultado = validarEvidenciasTextuais(
    dadosBase({
      introducao: [paragrafo],
      evidencias: [{
        secao: 'introducao',
        indiceParagrafo: 7,
        fonteId: 'F1',
        trecho: 'pode apoiar atividades de aprendizagem no ensino superior'
      }]
    }),
    [fonte]
  );

  assert.equal(resultado.length, 1);
  assert.equal(resultado[0].fonteId, 'F1');
  assert.equal(resultado[0].paragrafo, paragrafo);
});

test('resolve vínculo pelo identificador canônico mesmo com cópia textual truncada e vários parágrafos da fonte', () => {
  const p0 = 'A inteligência artificial generativa pode apoiar atividades de aprendizagem no ensino superior com orientação pedagógica. [F1]';
  const p1 = 'A inteligência artificial generativa exige orientação pedagógica e avaliação crítica dos resultados no contexto universitário. [F1]';
  const resultado = validarEvidenciasTextuais(
    dadosBase({
      introducao: [p0, p1],
      evidencias: [{
        idParagrafo: 'introducao:1',
        secao: 'introducao',
        indiceParagrafo: 0,
        fonteId: 'F1',
        paragrafo: 'Texto truncado pelo modelo.',
        trecho: 'avaliação crítica dos resultados'
      }, {
        idParagrafo: 'introducao:0',
        secao: 'introducao',
        indiceParagrafo: 0,
        fonteId: 'F1',
        paragrafo: 'Texto parcial.',
        trecho: 'orientação pedagógica e avaliação crítica dos resultados'
      }]
    }),
    [fonte]
  );
  assert.equal(resultado.length, 2);
  assert.ok(resultado.some(item => item.paragrafo === p1));
  assert.ok(resultado.some(item => item.paragrafo === p0));
});

test('mantém o índice canônico quando a cópia textual auxiliar veio truncada', () => {
  const paragrafo = 'A inteligência artificial generativa pode apoiar atividades de aprendizagem no ensino superior, desde que exista orientação pedagógica e avaliação crítica dos resultados. [F1]';
  const resultado = validarEvidenciasTextuais(
    dadosBase({
      introducao: [paragrafo],
      evidencias: [{
        secao: 'introducao',
        indiceParagrafo: 0,
        fonteId: 'F1',
        paragrafo: 'A IA generativa pode apoiar a aprendizagem.',
        trecho: 'pode apoiar atividades de aprendizagem no ensino superior'
      }]
    }),
    [fonte]
  );
  assert.equal(resultado.length, 1);
  assert.equal(resultado[0].paragrafo, paragrafo);
});

test('recupera índice errado usando cópia parcial do parágrafo na mesma seção', () => {
  const paragrafo = 'A inteligência artificial generativa pode apoiar atividades de aprendizagem no ensino superior, desde que exista orientação pedagógica e avaliação crítica. [F1]';
  const resultado = validarEvidenciasTextuais(
    dadosBase({
      introducao: [paragrafo],
      evidencias: [{
        secao: 'introducao',
        indiceParagrafo: 8,
        fonteId: 'F1',
        paragrafo: 'A inteligência artificial generativa pode apoiar atividades de aprendizagem no ensino superior',
        trecho: 'pode apoiar atividades de aprendizagem no ensino superior'
      }]
    }),
    [fonte]
  );
  assert.equal(resultado.length, 1);
  assert.equal(resultado[0].fonteId, 'F1');
  assert.equal(resultado[0].paragrafo, paragrafo);
});

test('recupera vínculo quando modelo omite seção e índice, se há apenas um candidato para a fonte', () => {
  const paragrafo = 'A inteligência artificial generativa pode apoiar atividades de aprendizagem no ensino superior, desde que exista orientação pedagógica e avaliação crítica. [F1]';
  const resultado = validarEvidenciasTextuais(
    dadosBase({
      introducao: [paragrafo],
      evidencias: [{
        fonteId: 'F1',
        trecho: 'pode apoiar atividades de aprendizagem no ensino superior'
      }]
    }),
    [fonte]
  );

  assert.equal(resultado.length, 1);
  assert.equal(resultado[0].fonteId, 'F1');
  assert.equal(resultado[0].paragrafo, paragrafo);
});

test('recupera deslocamento de um índice quando há um único parágrafo vizinho com a mesma fonte', () => {
  const paragrafo = 'A inteligência artificial generativa pode apoiar atividades de aprendizagem no ensino superior, desde que exista orientação pedagógica e avaliação crítica. [F1]';
  const resultado = validarEvidenciasTextuais(
    dadosBase({
      introducao: [
        'Contextualização sem citação que antecede o parágrafo citado.',
        paragrafo
      ],
      evidencias: [{
        secao: 'introducao',
        indiceParagrafo: 0,
        fonteId: 'F1',
        trecho: 'pode apoiar atividades de aprendizagem no ensino superior'
      }]
    }),
    [fonte]
  );
  assert.equal(resultado.length, 1);
  assert.equal(resultado[0].fonteId, 'F1');
  assert.equal(resultado[0].paragrafo, paragrafo);
});

test('rejeita associação ambígua quando a mesma fonte aparece em mais de um parágrafo', () => {
  const p1 = 'A inteligência artificial generativa pode apoiar atividades de aprendizagem no ensino superior, desde que exista orientação pedagógica e avaliação crítica. [F1]';
  const p2 = 'A inteligência artificial generativa também pode apoiar atividades de aprendizagem no ensino superior com orientação pedagógica e revisão dos resultados. [F1]';

  assert.throws(
    () => validarEvidenciasTextuais(
      dadosBase({
        introducao: [p1, p2],
        evidencias: [{
          secao: 'introducao',
          indiceParagrafo: 9,
          fonteId: 'F1',
          trecho: 'pode apoiar atividades de aprendizagem no ensino superior'
        }]
      }),
      [fonte]
    ),
    /não pôde ser vinculada com segurança/
  );
});

test('prioriza o texto do parágrafo quando o índice estrutural aponta para outro marcador', () => {
  const p1 = 'A inteligência artificial generativa pode apoiar atividades de aprendizagem no ensino superior, desde que exista orientação pedagógica e avaliação crítica. [F2]';
  const p2 = 'A inteligência artificial generativa também pode apoiar atividades de aprendizagem no ensino superior com orientação pedagógica e revisão dos resultados. [F1]';
  const resultado = validarEvidenciasTextuais(
    dadosBase({
      introducao: [p1, p2],
      evidencias: [
        {
          secao: 'introducao',
          indiceParagrafo: 0,
          fonteId: 'F1',
          paragrafo: p2.replace(' [F1]', ''),
          trecho: 'pode apoiar atividades de aprendizagem no ensino superior'
        },
        {
          secao: 'introducao',
          indiceParagrafo: 0,
          fonteId: 'F2',
          paragrafo: p1.replace(' [F2]', ''),
          trecho: 'pode apoiar atividades de aprendizagem no ensino superior'
        }
      ]
    }),
    [fonte, { ...fonte, idFonte: 'F2' }]
  );
  assert.equal(resultado.length, 2);
  assert.equal(resultado.find(item => item.fonteId === 'F1').paragrafo, p2);
  assert.equal(resultado.find(item => item.fonteId === 'F2').paragrafo, p1);
});
test('ignora repetição idêntica da mesma evidência sem duplicar a afirmação', () => {
  const paragrafo = 'A inteligência artificial generativa pode apoiar atividades de aprendizagem no ensino superior, desde que exista orientação pedagógica e avaliação crítica. [F1]';
  const evidencia = {
    secao: 'introducao',
    indiceParagrafo: 0,
    fonteId: 'F1',
    trecho: 'pode apoiar atividades de aprendizagem no ensino superior'
  };
  const resultado = validarEvidenciasTextuais(
    dadosBase({ introducao: [paragrafo], evidencias: [evidencia, { ...evidencia }] }),
    [fonte]
  );
  assert.equal(resultado.length, 1);
  assert.equal(resultado[0].fonteId, 'F1');
});

test('consolida evidências divergentes para a mesma afirmação e fonte sem perder rastreabilidade', () => {
  const paragrafo = 'A inteligência artificial generativa pode apoiar atividades de aprendizagem no ensino superior, desde que exista orientação pedagógica e avaliação crítica. [F1]';
  const resultado = validarEvidenciasTextuais(
    dadosBase({
      introducao: [paragrafo],
      evidencias: [
        { secao: 'introducao', indiceParagrafo: 0, fonteId: 'F1', trecho: 'pode apoiar atividades de aprendizagem no ensino superior' },
        { secao: 'introducao', indiceParagrafo: 0, fonteId: 'F1', trecho: 'com orientação pedagógica e avaliação crítica dos resultados' }
      ]
    }),
    [fonte]
  );
  assert.equal(resultado.length, 1);
  assert.equal(resultado[0].fonteId, 'F1');
  assert.ok(fonte.resumo.toLowerCase().includes(resultado[0].trecho.toLowerCase()));
});


test('localiza trecho literal quando o PDF quebra uma palavra com hífen no fim da linha', () => {
  const textoCompleto = 'A inteligência artificial pode apoiar a aprendi-\nzagem no ensino superior, desde que haja orientação pedagógica e avaliação crítica dos resultados.';
  const paragrafo = 'A inteligência artificial pode apoiar a aprendizagem no ensino superior com orientação pedagógica e avaliação crítica. [F1]';
  const resultado = validarEvidenciasTextuais(
    dadosBase({
      introducao: [paragrafo],
      evidencias: [{
        secao: 'introducao',
        indiceParagrafo: 0,
        fonteId: 'F1',
        trecho: 'pode apoiar a aprendizagem no ensino superior'
      }]
    }),
    [{ ...fonte, textoCompleto }]
  );

  assert.equal(resultado.length, 1);
  assert.equal(resultado[0].fonteId, 'F1');
});

test('normaliza ligaturas tipográficas comuns em texto extraído de PDF', () => {
  const textoCompleto = 'A análise cientíﬁca dos resultados exige avaliação crítica e orientação pedagógica.';
  const paragrafo = 'A análise científica dos resultados exige avaliação crítica. [F1]';
  const resultado = validarEvidenciasTextuais(
    dadosBase({
      introducao: [paragrafo],
      evidencias: [{
        secao: 'introducao',
        indiceParagrafo: 0,
        fonteId: 'F1',
        trecho: 'análise científica dos resultados'
      }]
    }),
    [{ ...fonte, textoCompleto }]
  );

  assert.equal(resultado.length, 1);
  assert.equal(resultado[0].fonteId, 'F1');
});

test('não aceita trecho parcial dentro de palavra maior e só recupera passagem literal alternativa', () => {
  const textoCompleto = 'O estudo descreve aprendizagem artificialidade e resultados sem correspondência literal.';
  const paragrafo = 'O estudo descreve aprendizagem e resultados. [F1]';
  const trechoInvalido = 'aprendizagem artificial e resultados';

  const resultado = validarEvidenciasTextuais(
    dadosBase({
      introducao: [paragrafo],
      evidencias: [{
        secao: 'introducao',
        indiceParagrafo: 0,
        fonteId: 'F1',
        trecho: trechoInvalido
      }]
    }),
    [{ ...fonte, textoCompleto }]
  );

  assert.equal(resultado.length, 1);
  assert.notEqual(resultado[0].trecho, trechoInvalido);
  assert.ok(textoCompleto.includes(resultado[0].trecho));
  assert.match(resultado[0].trecho, /artificialidade/);
});


test('recupera globalmente uma cópia textual única quando o modelo informa a seção errada', () => {
  const paragrafo = 'A inteligência artificial generativa pode apoiar atividades de aprendizagem no ensino superior, desde que exista orientação pedagógica e avaliação crítica. [F1]';
  const resultado = validarEvidenciasTextuais({
    ...dadosBase({ introducao: [], evidencias: [{
      secao: 'introducao',
      indiceParagrafo: 0,
      fonteId: 'F1',
      paragrafo: 'A inteligência artificial generativa pode apoiar atividades de aprendizagem no ensino superior com orientação pedagógica e avaliação crítica',
      trecho: 'pode apoiar atividades de aprendizagem no ensino superior'
    }]}),
    fundamentacaoTeorica: [paragrafo]
  }, [fonte]);

  assert.equal(resultado.length, 1);
  assert.equal(resultado[0].paragrafo, paragrafo);
});

test('recompõe palavra hifenizada na quebra de linha ao extrair trecho literal da fonte', () => {
  const textoCompleto = 'O estudo demonstra que a aprendi-\nzagem colaborativa melhora a participação dos estudantes em atividades acadêmicas.';
  const paragrafo = 'A aprendizagem colaborativa melhora a participação dos estudantes em atividades acadêmicas. [F1]';
  const trechoExtraido = selecionarTrechoLiteralDaFonte(paragrafo, textoCompleto);
  assert.match(trechoExtraido, /aprendizagem colaborativa melhora/);
});


test('preserva os vínculos originais quando a IA omite ou troca marcadores na correção', () => {
  const { preservarMarcadoresOriginais } = require('../ia-tcc');
  const original = 'A primeira afirmação é apoiada por uma fonte. [F1] [F3]';
  const corrigido = 'A formulação revisada removeu os IDs e introduziu outro. [F2]';
  const resultado = preservarMarcadoresOriginais(corrigido, original);

  assert.equal(resultado, 'A formulação revisada removeu os IDs e introduziu outro. [F1] [F3]');
  assert.deepEqual([...new Set(resultado.match(/\[F\d+\]/g) || [])], ['[F1]', '[F3]']);
});

test('não inventa marcadores quando o parágrafo original não possui fontes', () => {
  const { preservarMarcadoresOriginais } = require('../ia-tcc');
  assert.equal(
    preservarMarcadoresOriginais('Texto revisado. [F9]', 'Texto original sem fonte.'),
    'Texto revisado.'
  );
});
