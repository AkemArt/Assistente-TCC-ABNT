# Fluxo acadêmico integrado — plano de implementação

## Objetivo

Evoluir o Assistente TCC ABNT de um gerador de Word/PowerPoint para um ambiente acadêmico integrado, mantendo Discord como interface inicial, PostgreSQL/Neon como persistência e provedores de IA substituíveis.

## Princípios

- **Produção protegida:** desenvolver nesta branch; não alterar o serviço Railway de produção nem o banco Neon de produção durante a implementação.
- **Custo controlado:** priorizar APIs gratuitas e fontes abertas. Não chamar modelos pagos automaticamente; nenhum fallback pode gerar cobrança sem configuração explícita.
- **Rastreabilidade:** toda afirmação acadêmica apoiada por fonte deve apontar para um registro bibliográfico e, quando possível, para trecho verificável do texto consultado.
- **Integridade acadêmica:** a IA auxilia pesquisa, organização, compreensão e revisão. O estudante deve validar fontes, interpretar resultados e aprovar o texto final.
- **Acesso legal:** recuperar texto integral somente quando houver acesso aberto legítimo ou arquivo fornecido pelo usuário. Não contornar paywalls.
- **Migrações aditivas:** novas tabelas/colunas e índices; nunca apagar nem reescrever dados existentes.

## Arquitetura funcional

### 1. Pesquisa científica
- OpenAlex e Crossref como fontes bibliográficas iniciais.
- Normalização e deduplicação por DOI, OpenAlex ID e título.
- Armazenar título, autores, ano, periódico, DOI, URL oficial, resumo, licença/acesso aberto e estado da consulta do texto integral.
- Buscar PDF/texto integral somente em repositórios e URLs de acesso aberto.
- Exibir a origem e o estado de verificação de cada metadado.

### 2. Organização do projeto
- Projetos com problema, hipótese/pergunta, objetivo geral e específicos, metodologia, palavras-chave e capítulos.
- Biblioteca de fontes vinculada a cada projeto.
- Fichamentos com resumo, método, amostra, resultados, limitações, citações literais e página quando disponível.
- Notas e conceitos ligados a fontes e capítulos.
- Histórico de alterações e autoria das notas.

### 3. Estudo e compreensão
- Resumos por artigo, capítulo ou conjunto de fontes.
- Explicação de conceitos em linguagem simples e acadêmica.
- Comparação de métodos, amostras e resultados.
- Matriz de convergências, divergências e lacunas.
- Respostas sempre acompanhadas das fontes que sustentam a explicação.

### 4. Revisão e aprendizagem
- Flashcards gerados a partir de fontes/notas selecionadas.
- Banco de questões e simulados por capítulo.
- Perguntas de múltipla escolha e discursivas com gabarito comentado.
- Simulação de banca: pergunta, resposta do estudante e feedback com critérios explícitos.
- Não apresentar conteúdo gerado como fato quando não houver evidência recuperada.

### 5. Revisão textual
- Revisão ortográfica e gramatical.
- Clareza, coesão, concisão, repetições e consistência terminológica.
- Comparação antes/depois e justificativa das mudanças.
- Preservar sentido, citações, números, nomes e conclusões; não inventar fontes.
- O estudante aprova as alterações antes de substituir o texto original.

### 6. Entrega e apresentação
- Word editável com estrutura e estilos ABNT configuráveis por instituição.
- PowerPoint com roteiro, problema, objetivos, método, resultados, limitações e referências.
- Notas do apresentador e roteiro de fala para defesa.
- Relatório de fontes e pendências para conferência final.

## Modelo de dados proposto

As entidades abaixo devem ser introduzidas por migrações versionadas e idempotentes, após conferir o schema real do banco de testes:

- `tcc_sources`: metadados bibliográficos normalizados e identificadores externos.
- `tcc_project_sources`: vínculo N:N entre projetos e fontes, com estado de leitura.
- `tcc_notes`: fichamentos, notas e conceitos, com referência opcional à fonte e ao capítulo.
- `tcc_evidence`: trechos, páginas, URLs e vínculo entre afirmações e fontes.
- `tcc_study_sets`: conjuntos de estudo vinculados ao projeto.
- `tcc_flashcards`: frente, verso, origem e nível de dificuldade.
- `tcc_quiz_questions`: perguntas, alternativas, resposta e explicação.
- `tcc_review_runs`: histórico de revisões, texto original, sugestões e decisões do estudante.
- `tcc_generation_jobs`: tarefas de IA com provedor, etapa, status, tentativas e erro sanitizado.

Todas as tabelas devem ter chaves estrangeiras, timestamps e índices adequados. Dados pessoais devem permanecer mínimos e não devem ser enviados a provedores sem necessidade.

## Estratégia de IA

- Um contrato único de provedor para Gemini e OpenRouter Free.
- Roteamento por capacidade: geração estruturada, resumo e revisão podem usar provedor alternativo; tarefas que exigem grounding devem usar fonte de pesquisa verificável, sem fingir que um modelo alternativo executou grounding.
- Timeout por chamada, número máximo de tentativas, backoff com jitter e classificação de erros transitórios/permanentes.
- Resposta vazia, JSON inválido, recusa e limite de cota devem gerar estados e mensagens distintos.
- Persistir etapa e provedor usados sem registrar prompts privados ou chaves.
- Não repetir chamadas caras nem alternar infinitamente entre provedores.

## Fases e critérios de aceite

### Fase 0 — Estabilização
- Testes unitários para timeout, resposta vazia, JSON inválido, HTTP 429/5xx, indisponibilidade e fallback.
- Logs sanitizados e status de etapa visíveis.
- Geração de teste pequena concluída com Word e PowerPoint íntegros.
- Nenhuma publicação automática em produção.

### Fase 1 — Biblioteca de pesquisa e organização
- Importar e deduplicar fontes OpenAlex/Crossref.
- Vincular fontes ao projeto.
- Criar, editar e consultar fichamentos e notas.
- Migrações executadas primeiro no banco de testes.

### Fase 2 — Compreensão e estudo
- Resumo e explicação baseados nas fontes selecionadas.
- Comparação de artigos e matriz de lacunas.
- Flashcards e simulados persistidos.

### Fase 3 — Revisão textual
- Revisão com diff antes/depois.
- Aprovação explícita do estudante.
- Testes que garantam preservação de citações e números.

### Fase 4 — Defesa e entregáveis
- Simulado de banca com feedback.
- Word ABNT e PowerPoint usando o mesmo conjunto de fontes validado.
- Roteiro de apresentação e relatório de pendências.

### Fase 5 — Painel web
- Painel autenticado para projetos, fontes, notas, estudo e arquivos.
- Discord continua funcionando durante a transição.
- API e interface separadas da lógica de domínio.

## Primeiro marco técnico

Antes de ampliar funcionalidades, estabilizar e testar a geração atual. Em seguida, implementar a biblioteca de fontes e fichamentos como primeira funcionalidade persistente nova. Não executar migrações em produção até validar no banco de testes e revisar o plano de implantação.
