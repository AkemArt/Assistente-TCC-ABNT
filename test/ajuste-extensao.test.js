'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// Simula o Gemini: 1ª resposta com 947 palavras (o caso real do erro), depois a versão ajustada.
const genai = require('@google/genai');
const chamadas = [];
let modoAjuste = 'ok';
const base = 'O estudo relata melhora nos resultados observados na amostra educacional';
const enchimento = n => Array.from({ length: n }, (_, i) => 'palavra' + (i % 7)).join(' ');
function texto(extra) {
  const secoes = ['introducao', 'problemaPesquisa', 'objetivos', 'fundamentacaoTeorica', 'metodologia', 'discussao', 'conclusao'];
  const out = { limitacoes: ['O resumo não permite verificar todos os detalhes do artigo.'], verificacoes: ['Consultar o texto integral antes da versão final.'], evidencias: [] };
  for (const secao of secoes) {
    const sem = base + ' na seção ' + secao + ' ' + enchimento(extra) + '.';
    out[secao] = [sem + ' [F1]'];
    out.evidencias.push({ idParagrafo: secao + ':0', secao, indiceParagrafo: 0, fonteId: 'F1', paragrafo: sem + ' [F1]', trecho: 'reports improved student outcomes' });
  }
  return out;
}
genai.GoogleGenAI = class {
  constructor() {
    this.models = {
      generateContent: async req => {
        const p = String(req.contents);
        if (p.includes('CORREÇÃO OBRIGATÓRIA DE EXTENSÃO')) { chamadas.push('ajuste'); return { text: JSON.stringify(modoAjuste === 'ok' ? texto(70) : texto(140)) }; }
        if (p.includes('EVIDÊNCIAS PARA AUDITORIA')) {
          chamadas.push('auditoria');
          const lote = JSON.parse(p.split('EVIDÊNCIAS PARA AUDITORIA:\n')[1]);
          return { text: JSON.stringify({ avaliacoes: lote.map(l => ({ indice: l.indice, status: 'sustentada', justificativa: 'O trecho apoia diretamente a afirmação.' })) }) };
        }
        chamadas.push('redacao');
        return { text: JSON.stringify(texto(140)) };
      }
    };
  }
};
const { gerarTextoTCC, contarPalavrasSecoes } = require('../ia-tcc');
const fonte = {
  idFonte: 'F1', titulo: 'Estudo', autores: ['Silva, A.'], ano: 2023, revista: 'Revista X', tipo: 'article',
  resumo: 'This study reports improved student outcomes in the observed sample of higher education students.',
  statusTextoCompleto: 'Somente resumo disponível', doi: '10.1/abc'
};

test('texto longo demais (caso 947 palavras) é ajustado automaticamente em vez de falhar', async () => {
  process.env.GEMINI_API_KEY = 'chave-de-teste';
  chamadas.length = 0; modoAjuste = 'ok';
  assert.ok(contarPalavrasSecoes(texto(140)) > 625, 'fixture deve estourar a faixa de 2 páginas');
  const r = await gerarTextoTCC({ tema: 'IA na educação', objetivo: 'Analisar usos', fontes: [fonte], pageCount: 2 });
  assert.ok(chamadas.includes('ajuste'), 'deve pedir ajuste de extensão');
  assert.ok(chamadas.includes('auditoria'), 'deve auditar depois do ajuste');
  assert.ok(r && typeof r === 'object');
});

test('se a IA não conseguir ajustar, falha com a mensagem de extensão (sem gerar documento)', async () => {
  chamadas.length = 0; modoAjuste = 'ruim';
  await assert.rejects(
    gerarTextoTCC({ tema: 'IA na educação', objetivo: 'Analisar usos', fontes: [fonte], pageCount: 2 }),
    /acima da extensão máxima/
  );
  assert.equal(chamadas.filter(c => c === 'ajuste').length, 2);
});
