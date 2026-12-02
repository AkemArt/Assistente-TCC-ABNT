# Assistente TCC ABNT 🤖📚

## Sobre o projeto

O **Assistente TCC ABNT** é um bot desenvolvido para o Discord com o objetivo de auxiliar estudantes na organização, elaboração e estruturação de Trabalhos de Conclusão de Curso (TCC).

O projeto reúne recursos de autenticação, geração de documentos acadêmicos e apresentação, pesquisa e apoio com inteligência artificial, avaliação dos usuários e acompanhamento de projetos.

## Funcionalidades

- **Autenticação e sessão:** cadastro (`/cadastrar`) e login (`/login`) por e-mail com senha numérica de 8 dígitos (hash criptográfico via `crypto`), encerramento via `/logout` e preferência de manter conectado (**Sim** / **Não**) por menu de múltipla escolha (`/manter_conectado`).
- **Criação e organização de projetos de TCC:** registro de dados do aluno, curso/instituição, orientador, tema/título e quantidade de folhas (`/iniciar_tcc`).
- **Geração de documentos e apresentações:** criação de arquivos **Word (.docx)** formatados na estrutura ABNT e **PowerPoint (.pptx)** temáticos para revisão.
- **Rascunho acadêmico com IA:** geração de rascunhos com apoio de inteligência artificial e busca de fontes acadêmicas (`/rascunho_tcc`).
- **Avaliação de usuários:** comando `/avaliar` com seleção de nota de **1** (*menos gostei*) a **10** (*gostei muito*) em múltipla escolha e modal para escrever **o que precisa melhorar?**.
- **Comandos administrativos e estatísticas:** consultas restritas ao administrador (`/usuarios_tcc` e `/avaliacoes_tcc`) e métricas de uso (`/estatisticas`).
- **Histórico de trabalhos (em desenvolvimento):** consulta de projetos salvos para reutilizar ou apagar do histórico.

## Tecnologias utilizadas

- **JavaScript** e **Node.js**
- **Discord.js**
- **PostgreSQL** (`tcc_users`, `tcc_avaliacoes`, `tcc_projects` e tabelas de apoio)
- **Google Gemini AI**
- **Microsoft Word (.docx)** e **PowerPoint (.pptx)**

## Documentação

Na pasta `docs`, estão disponíveis os relatórios e diagramas que apresentam a estrutura, o fluxo e a evolução do projeto.

## Status

🚧 Projeto em desenvolvimento (autenticação por e-mail + senha de 8 dígitos, menu de manter conectado e avaliação de 1 a 10 implementados; histórico de trabalhos com reutilização/exclusão em andamento).

## Autoria

Projeto desenvolvido como iniciativa de aprendizagem e aplicação prática de conhecimentos em Análise e Desenvolvimento de Sistemas.

## Provedores de IA e política de custos

- **Gemini:** provedor principal para redação e pesquisa com Google Search Grounding.
- **OpenRouter Free:** alternativa opcional para etapas de geração de texto/JSON sem ferramentas de busca. O modelo é fixado em `openrouter/free`, que seleciona modelos gratuitos disponíveis. Não é usado para simular Google Grounding.
- **Custo zero:** a variante gratuita tem preço de US$ 0 por tokens, mas a conta gratuita tem limites publicados de 50 requisições/dia e 20/minuto. Requisições malsucedidas também podem consumir a cota diária. Não compre créditos nem habilite modelos pagos se a prioridade for custo zero. Consulte [modelos gratuitos e limites](https://openrouter.ai/collections/free-models) e [Free Models Router](https://openrouter.ai/openrouter/free).
- **Ativação:** configure `OPENROUTER_API_KEY` e `AI_ALLOW_FREE_ROUTER=true`. Por padrão, o fallback permanece desativado.
- **OpenAI:** nenhuma integração ou chamada à OpenAI API é necessária; ChatGPT Plus/Free não fornece créditos de API.
- **Pesquisa:** tarefas que exigem Google Search Grounding permanecem exclusivamente no Gemini. A alternativa não fabrica metadados de grounding.
- **Recuperação:** a fila persistente PostgreSQL existente continua responsável por retomar trabalhos. A geração Word/PowerPoint e a estrutura do banco não são substituídas.

Variáveis opcionais:

```env
OPENROUTER_API_KEY=
AI_ALLOW_FREE_ROUTER=false
```

Execute os testes com `npm test`.


## Monitoramento e avisos de disponibilidade

O servidor HTTP disponibiliza `GET /healthz` para monitoramento externo. A rota responde **200** somente quando o processo do Discord está conectado e pronto; durante a inicialização ou quando o bot não está pronto, responde **503**. O endpoint não expõe tokens nem dados dos usuários.

### Configurar o canal #status-do-bot

1. No servidor do Discord, crie um canal de texto chamado `#status-do-bot`.
2. Nas permissões do canal, permita que os membros leiam as mensagens e impeça que membros comuns enviem mensagens.
3. Para alertas mesmo quando o bot estiver desligado, configure um monitor externo HTTP (por exemplo, UptimeRobot) para consultar `https://SEU-ENDERECO-PUBLICO/healthz` a cada 5 minutos.
4. No monitor externo, configure uma integração de notificação do Discord ou webhook para publicar no canal `#status-do-bot` quando o monitor ficar **Down** e quando voltar a **Up**. Use um webhook criado nas configurações do próprio canal. Guarde a URL do webhook em local seguro e nunca a publique no GitHub.
5. Personalize os avisos para dizer que a indisponibilidade pode ser causada por hospedagem, reinicialização ou falha de rede. O monitor detecta que o serviço não responde; ele **não consegue confirmar sozinho** que a causa foi o fim dos créditos do Railway nem prever o horário exato da renovação.

**Importante:** o endpoint e as mensagens do bot não conseguem funcionar enquanto o Railway mantém o serviço desligado. O aviso de queda depende do monitor externo, que precisa permanecer ativo independentemente do Railway. A fila de tarefas só poderá retomar o processamento quando o bot voltar e o banco PostgreSQL continuar acessível.
