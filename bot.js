require('dotenv').config();

const {
  Client,
  GatewayIntentBits,
  Events,
  MessageFlags,
  EmbedBuilder,
  AttachmentBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  REST,
  Routes,
  SlashCommandBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle
} = require('discord.js');

const db = require('./database');
const stats = require('./stats');
const tccProjects = require('./tcc-projects');
const academicLibrary = require('./tcc-academic-library');
const generationQueue = require('./tcc-generation-queue');
const auth = require('./auth');
const feedback = require('./feedback');
const { gerarRascunhoComPesquisa } = require('./ia-tcc');

const http = require('http');
const crypto = require('crypto');

console.log('🚀 Iniciando bot Discord...');

const BOT_TOKEN = process.env.TOKEN || process.env.DISCORD_TOKEN;

if (!BOT_TOKEN) {
  console.error('❌ TOKEN/DISCORD_TOKEN não configurado.');
  process.exit(1);
}

if (!process.env.DATABASE_URL) {
  console.warn('⚠️ DATABASE_URL não configurado. O comando /presenca pode falhar.');
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds]
});

const cooldown = new Map();
const pendingTccProjects = new Map();
let authInitialization = Promise.resolve();

function describeError(error) {
  // Preserva a causa técnica para diagnóstico, removendo credenciais e tokens.
  const message = String(error?.message || 'Erro sem mensagem')
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [redigido]')
    .replace(/(api[_-]?key|token|authorization|password|secret)(\s*[=:]\s*)[^\s&,;]+/gi, '$1$2[redigido]')
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s]+/gi, '$1[redigido]')
    .slice(0, 700);
  return {
    name: error?.name || 'Error',
    code: error?.code,
    status: error?.status,
    method: error?.method,
    message
  };
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timeout de ${ms}ms em: ${label}`));
    }, ms);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

function formatarBarraProgresso(percentual, etapa) {
  const p = Math.max(0, Math.min(100, Math.round(percentual)));
  const preenchidos = Math.round(p / 10);
  return `**${p}%** [${'█'.repeat(preenchidos)}${'░'.repeat(10 - preenchidos)}]\n${etapa}`;
}

// Serializa as edições da resposta original para evitar alterações concorrentes.
const progressEditQueues = new WeakMap();

async function safeProgress(interaction, content, label) {
  const anterior = progressEditQueues.get(interaction) || Promise.resolve();
  const atualizacao = anterior.then(() => interaction.editReply({ content }));
  // Uma falha não interrompe a fila; a próxima edição só começa após a atual terminar.
  progressEditQueues.set(interaction, atualizacao.catch(() => {}));

  try {
    // O limite evita que uma requisição lenta do Discord segure a geração.
    // A fila continua aguardando a requisição original antes da próxima edição.
    await withTimeout(atualizacao, 10000, `${label}_discord_progress`);
    return true;
  } catch (error) {
    console.warn(`⚠️ [${label}] Falha/timeout ao atualizar o progresso no Discord:`, describeError(error));
    return false;
  }
}

function buildTccPageCountMenu(customId) {
  const select = new StringSelectMenuBuilder()
    .setCustomId(customId)
    .setPlaceholder('Selecione a quantidade de páginas')
    .addOptions(
      { label: '2 páginas', value: '2', description: 'Teste curto de geração' },
      { label: '4 páginas', value: '4' },
      { label: '6 páginas', value: '6' },
      { label: '8 páginas', value: '8' },
      { label: '10 páginas', value: '10', description: 'Trabalho curto' },
      { label: '15 páginas', value: '15' },
      { label: '20 páginas', value: '20' },
      { label: '25 páginas', value: '25' },
      { label: '30 páginas', value: '30' },
      { label: '40 páginas', value: '40' },
      { label: '50 páginas', value: '50' },
      { label: '60 páginas', value: '60' }
    );
  return new ActionRowBuilder().addComponents(select);
}

async function processTccProject(interaction, project, totalLabel) {
  console.log(`📥 [${totalLabel}] Seleção de páginas recebida: ${project.pageCount}. Iniciando processamento.`);

  // Atualiza a resposta imediatamente após o deferReply, antes de operações no banco.
  await safeProgress(
    interaction,
    '🚀 **TCC iniciado — preparando o ambiente**\n' +
      formatarBarraProgresso(5, 'Registrando seu projeto e preparando a pesquisa acadêmica...'),
    totalLabel
  );

  let saved = project.savedProjectId ? { id: project.savedProjectId } : { id: 'novo' };
  if (!project.savedProjectId) {
    try {
      console.log(`🗄️ [${totalLabel}] Salvando projeto no banco...`);
      saved = await withTimeout(
        tccProjects.saveProject(project),
        30000,
        `${totalLabel}_save_project`
      );
      console.log(`✅ [${totalLabel}] Projeto salvo no banco. ID: ${saved?.id || 'não retornado'}`);
      if (!saved || !saved.id || saved.id === 'novo' || saved.id === 'sem-id') {
        throw new Error('O banco não confirmou o salvamento do projeto.');
      }
      project.savedProjectId = saved.id;
      stats.recordEvent({
        userId: interaction.user.id,
        username: interaction.user.username,
        guildId: interaction.guildId,
        eventType: 'tcc_started'
      }).catch(error => {
        console.error(`⚠️ [${totalLabel}] Falha ao registrar início do TCC:`, describeError(error));
      });
    } catch (dbErr) {
      console.error(`❌ [${totalLabel}] Não foi possível salvar o projeto no banco:`, describeError(dbErr));
      throw new Error('Não foi possível salvar seu projeto no banco de dados. Nenhum documento será apresentado como concluído. Tente novamente mais tarde.');
    }
  } else {
    console.log(`♻️ [${totalLabel}] Retomando projeto já salvo no banco. ID: ${saved.id}`);
  }

  // Atualização visual limitada a 8s: falha do Discord não pode bloquear a pesquisa.
  await safeProgress(interaction, '📚 **Preparando sua pesquisa acadêmica**\n' + formatarBarraProgresso(15, 'Consultando OpenAlex e Crossref, validando artigos, DOI e autoria...'), totalLabel);

  // Uma única pesquisa e uma única redação servem de base aos dois documentos.
  console.log(`🔎 [${totalLabel}] Iniciando pesquisa OpenAlex/Crossref e geração acadêmica.`);
  const pesquisa = await withTimeout(
    tccProjects.generateTccResearch(project, async (percentual, etapa) => {
      await safeProgress(interaction, '🔬 **Pesquisa e redação acadêmica em andamento**\n' + formatarBarraProgresso(percentual, etapa), totalLabel);
    }),
    540000,
    `${totalLabel}_academic_research`
  );
  console.log(`✅ [${totalLabel}] Pesquisa acadêmica concluída. Preparando os documentos.`);

  await safeProgress(interaction, '🧾 **Pesquisa e revisão concluídas**\n' + formatarBarraProgresso(90, 'Montando o Word ABNT e a apresentação PowerPoint...'), totalLabel);

  const [docxBuffer, pptxBuffer] = await Promise.all([
    tccProjects.generateTccDocx(project, pesquisa),
    tccProjects.generateTccPptx(project, pesquisa)
  ]);

  await safeProgress(interaction, '📄 **Documentos quase prontos**\n' + formatarBarraProgresso(96, 'Validando integridade do Word e PowerPoint...'), totalLabel);

  const rawDocx = Buffer.isBuffer(docxBuffer) ? docxBuffer : Buffer.from(docxBuffer || []);
  const rawPptx = Buffer.isBuffer(pptxBuffer) ? pptxBuffer : Buffer.from(pptxBuffer || []);

  if (!rawDocx.length || !rawPptx.length) {
    throw new Error('A geração terminou sem produzir os dois arquivos. O envio foi cancelado para evitar anexos vazios.');
  }

  // DOCX e PPTX são contêineres ZIP. Verifica a assinatura antes de anexar,
  // para não enviar buffers vazios, HTML de erro ou arquivos corrompidos.
  const assinaturaZip = Buffer.from([0x50, 0x4b]);
  if (
    rawDocx.length < 1000 ||
    rawPptx.length < 1000 ||
    !rawDocx.subarray(0, 2).equals(assinaturaZip) ||
    !rawPptx.subarray(0, 2).equals(assinaturaZip)
  ) {
    throw new Error('Os documentos foram gerados, mas a validação de integridade do Word ou PowerPoint falhou. O envio foi cancelado.');
  }

  console.log(
    `📦 [${totalLabel}] Arquivos validados — DOCX: ${rawDocx.length} bytes; PPTX: ${rawPptx.length} bytes.`
  );

  const criarAnexos = () => [
    new AttachmentBuilder(rawDocx, { name: `TCC_ABNT_projeto_${saved.id}.docx` }),
    new AttachmentBuilder(rawPptx, { name: `Apresentacao_TCC_projeto_${saved.id}.pptx` })
  ];
  const mensagemArquivos = `✅ **100% concluído!** Projeto nº ${saved.id}: Word ABNT e PowerPoint gerados e anexados. Confira os links dos artigos e valide as fontes com seu orientador.`;

  // A resposta original já foi deferida como ephemeral. Editá-la é mais
  // confiável do que criar um segundo webhook com followUp e evita duplicatas.
  try {
    const resposta = await interaction.editReply({
      content: mensagemArquivos,
      files: criarAnexos(),
      embeds: []
    });

    const quantidadeAnexos = resposta?.attachments?.size;
    if (quantidadeAnexos !== 2) {
      throw new Error(`Discord não confirmou os dois anexos (retornou ${quantidadeAnexos ?? 0}).`);
    }

    console.log(`✅ [${totalLabel}] Discord confirmou os dois anexos na resposta privada original.`);
    stats.recordEvent({
      userId: interaction.user.id,
      username: interaction.user.username,
      guildId: interaction.guildId,
      eventType: 'document_generated'
    }).catch(error => {
      console.error(`⚠️ [${totalLabel}] Falha ao registrar entrega dos documentos:`, describeError(error));
    });
    return;
  } catch (privateError) {
    console.error(
      `❌ [${totalLabel}] Falha ao anexar os arquivos à resposta privada original:`,
      describeError(privateError)
    );
  }

  // Nunca publicar TCCs com dados pessoais em canal público como fallback.
  // Tenta DM privada; se as DMs estiverem bloqueadas, informa a falha.
  try {
    const dm = await interaction.user.send({
      content: mensagemArquivos,
      files: criarAnexos()
    });
    if (!dm?.attachments || dm.attachments.size !== 2) {
      throw new Error('A mensagem privada não confirmou os dois anexos.');
    }
    console.log(`✅ [${totalLabel}] Discord confirmou a entrega dos dois arquivos por mensagem direta.`);
    stats.recordEvent({
      userId: interaction.user.id,
      username: interaction.user.username,
      guildId: interaction.guildId,
      eventType: 'document_generated'
    }).catch(error => {
      console.error(`⚠️ [${totalLabel}] Falha ao registrar entrega dos documentos:`, describeError(error));
    });
    await interaction.editReply({
      content: '✅ Os documentos foram enviados por mensagem direta. Confira sua caixa de entrada privada no Discord.',
      files: [],
      embeds: []
    }).catch(() => {});
  } catch (dmError) {
    console.error(
      `❌ [${totalLabel}] Também não foi possível entregar os arquivos por mensagem direta:`,
      describeError(dmError)
    );
    await interaction.editReply({
      content: '⚠️ Os documentos foram gerados e validados, mas o Discord não conseguiu anexá-los à resposta nem enviar uma mensagem direta. Verifique se suas mensagens diretas estão habilitadas e tente novamente. O projeto permanece registrado.',
      files: [],
      embeds: []
    }).catch(() => {});
    throw new Error('Arquivos gerados, mas a entrega privada pelo Discord falhou.');
  }
}

function buildKeepConnectedMenu(currentValue = true) {
  const select = new StringSelectMenuBuilder()
    .setCustomId('auth_keep_connected_select')
    .setPlaceholder('Escolha uma opção: Sim ou Não')
    .addOptions(
      {
        label: 'Sim — Manter conectado',
        description: 'Mantém a sessão ativa automaticamente nos próximos acessos',
        value: 'sim',
        default: Boolean(currentValue)
      },
      {
        label: 'Não — Não manter conectado',
        description: 'Sessão sem persistência automática após sair',
        value: 'nao',
        default: !currentValue
      }
    );

  return new ActionRowBuilder().addComponents(select);
}

const RATING_DESCRIPTIONS = {
  1: '1 — Menos gostei',
  2: '2 — Muito ruim',
  3: '3 — Ruim',
  4: '4 — Abaixo do esperado',
  5: '5 — Regular',
  6: '6 — Razoável',
  7: '7 — Bom',
  8: '8 — Muito bom',
  9: '9 — Ótimo',
  10: '10 — Gostei muito'
};

function buildRatingMenu() {
  const options = [];
  for (let n = 1; n <= 10; n += 1) {
    let description = 'Avaliação intermediária';
    if (n === 1) description = 'Menos gostei';
    else if (n === 10) description = 'Gostei muito';

    options.push({
      label: `Nota ${n}`,
      description,
      value: String(n)
    });
  }

  const select = new StringSelectMenuBuilder()
    .setCustomId('avaliar_nota_select')
    .setPlaceholder('1 (Menos gostei) a 10 (Gostei muito)')
    .addOptions(options);

  return new ActionRowBuilder().addComponents(select);
}

function buildImprovementButton(feedbackId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`abrir_melhorias_${feedbackId}`)
      .setLabel('Escrever o que precisa melhorar')
      .setStyle(ButtonStyle.Primary)
  );
}

// ======================================================
// COMANDOS SLASH
// ======================================================

function getSlashCommands() {
  return [
    new SlashCommandBuilder()
      .setName('cadastrar_testes')
      .setDescription('Criar conta com e-mail e senha de 8 números'),

    new SlashCommandBuilder()
      .setName('login_testes')
      .setDescription('Entrar na sua conta com e-mail e senha de 8 números'),

    new SlashCommandBuilder()
      .setName('logout')
      .setDescription('Sair da sua sessão atual no bot'),

    new SlashCommandBuilder()
      .setName('manter_conectado')
      .setDescription('Escolher por múltipla escolha (Sim/Não) se deseja manter conectado'),

    new SlashCommandBuilder()
      .setName('avaliar')
      .setDescription('Avaliar de 1 (menos gostei) a 10 (gostei muito) e escrever melhorias'),

    new SlashCommandBuilder()
      .setName('avaliacoes_tcc')
      .setDescription('Consultar avaliações recebidas (restrito ao administrador)'),

    new SlashCommandBuilder()
      .setName('usuarios_tcc')
      .setDescription('Consultar utilizadores registados e sessões (restrito ao administrador)'),

    new SlashCommandBuilder()
      .setName('presenca')
      .setDescription('Registrar presença'),

    new SlashCommandBuilder()
      .setName('iniciar_tcc')
      .setDescription('Iniciar um novo projeto de TCC (Word + PowerPoint)'),

    new SlashCommandBuilder()
      .setName('iniciar_tcc_testes')
      .setDescription('TESTES: iniciar um projeto de TCC no ambiente de testes'),

    new SlashCommandBuilder()
      .setName('testar_arquivos_testes')
      .setDescription('TESTES: gerar e enviar Word e PowerPoint fictícios, sem usar IA'),

    new SlashCommandBuilder()
      .setName('meus_tccs')
      .setDescription('Listar seus projetos acadêmicos'),

    new SlashCommandBuilder()
      .setName('pesquisar_fontes')
      .setDescription('Pesquisar artigos e salvar na biblioteca de um projeto')
      .addIntegerOption(option => option.setName('projeto').setDescription('Número do projeto em /meus_tccs').setRequired(true).setMinValue(1))
      .addStringOption(option => option.setName('tema').setDescription('Tema específico para a pesquisa (opcional)').setRequired(false).setMaxLength(250)),

    new SlashCommandBuilder()
      .setName('bibliografia_tcc')
      .setDescription('Consultar as fontes salvas na biblioteca do projeto')
      .addIntegerOption(option => option.setName('projeto').setDescription('Número do projeto em /meus_tccs').setRequired(true).setMinValue(1)),

    new SlashCommandBuilder()
      .setName('fichamento')
      .setDescription('Salvar fichamento, citação ou anotação acadêmica')
      .addIntegerOption(option => option.setName('projeto').setDescription('Número do projeto em /meus_tccs').setRequired(true).setMinValue(1))
      .addStringOption(option => option.setName('tipo').setDescription('Tipo de anotação').setRequired(true)
        .addChoices(
          { name: 'Fichamento', value: 'fichamento' },
          { name: 'Resumo', value: 'summary' },
          { name: 'Conceito', value: 'concept' },
          { name: 'Citação', value: 'quote' },
          { name: 'Capítulo', value: 'chapter' },
          { name: 'Anotação geral', value: 'general' }
        ))
      .addStringOption(option => option.setName('conteudo').setDescription('Conteúdo do fichamento ou anotação').setRequired(true).setMaxLength(4000))
      .addIntegerOption(option => option.setName('fonte').setDescription('ID da fonte na bibliografia (opcional)').setRequired(false).setMinValue(1))
      .addStringOption(option => option.setName('titulo').setDescription('Título da anotação (opcional)').setRequired(false).setMaxLength(100))
      .addStringOption(option => option.setName('pagina').setDescription('Página consultada (opcional)').setRequired(false).setMaxLength(30)),

    new SlashCommandBuilder()
      .setName('meus_fichamentos')
      .setDescription('Consultar os fichamentos salvos no projeto')
      .addIntegerOption(option => option.setName('projeto').setDescription('Número do projeto em /meus_tccs').setRequired(true).setMinValue(1)),

    new SlashCommandBuilder()
      .setName('estatisticas')
      .setDescription('Ver estatísticas de uso do bot de TCC'),

    new SlashCommandBuilder()
      .setName('rascunho_tcc')
      .setDescription('Gerar um rascunho académico com IA')
      .addStringOption(option =>
        option
          .setName('tema')
          .setDescription('Tema do seu TCC')
          .setRequired(true)
      )
      .addStringOption(option =>
        option
          .setName('objetivo')
          .setDescription('Objetivo principal do TCC')
          .setRequired(false)
      )
  ].map(command => command.toJSON());
}

async function syncSlashCommands(client) {
  const rest = new REST({ version: '10' }).setToken(BOT_TOKEN);
  const commands = getSlashCommands();
  const appId = process.env.CLIENT_ID || client.user?.id;

  if (!appId) {
    console.warn('⚠️ CLIENT_ID não encontrado. Não foi possível sincronizar os comandos.');
    return;
  }

  try {
    if (process.env.GUILD_ID) {
      await rest.put(
        Routes.applicationGuildCommands(appId, process.env.GUILD_ID),
        { body: commands }
      );

      console.log(`✅ Slash commands sincronizados na guild ${process.env.GUILD_ID}.`);
    } else {
      await rest.put(
        Routes.applicationCommands(appId),
        { body: commands }
      );

      console.log('✅ Slash commands globais sincronizados.');
    }
  } catch (error) {
    console.error('❌ Erro ao sincronizar slash commands:', describeError(error));
  }
}

async function ensureAuthenticated(interaction) {
  try {
    await authInitialization;
    const status = await auth.isUserLoggedIn(interaction.user.id);
    if (status.loggedIn) {
      return true;
    }

    const msg =
      status.reason === 'not_registered'
        ? '🔒 Para usar este comando, faça primeiro o seu registo com `/cadastrar_testes`.'
        : '🔒 A sua sessão foi encerrada. Faça `/login_testes` para continuar.';

    if (interaction.deferred) {
      await interaction.editReply({ content: msg }).catch(() => {});
    } else if (interaction.replied) {
      await interaction.followUp({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
    } else {
      await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
    }
    return false;
  } catch (error) {
    console.error('❌ Erro ao verificar sessão do utilizador:', describeError(error));
    if (interaction.deferred) {
      await interaction.editReply({ content: '❌ Não foi possível verificar o seu estado de login agora.' }).catch(() => {});
    } else if (interaction.replied) {
      await interaction.followUp({ content: '❌ Não foi possível verificar o seu estado de login agora.', flags: MessageFlags.Ephemeral }).catch(() => {});
    } else {
      await interaction.reply({
        content: '❌ Não foi possível verificar o seu estado de login agora.',
        flags: MessageFlags.Ephemeral
      });
    }
    return false;
  }
}

// ======================================================
// WORKER PERSISTENTE DE GERAÇÃO
// ======================================================

let filaTccEmExecucao = false;
let filaTccTimer = null;
let filaTccVerificacaoPontual = null;
// Consultar o banco a cada minuto mantém o Neon gratuito ligado 24h e estoura a cota mensal
// de horas de computação. A consulta periódica é rara; retomadas usam um timer pontual.
const FILA_TCC_INTERVALO_MS = 15 * 60 * 1000;

function agendarVerificacaoFilaTcc(atrasoMs) {
  if (filaTccVerificacaoPontual) clearTimeout(filaTccVerificacaoPontual);
  const espera = Math.max(5000, Math.min(Number(atrasoMs) || 0, 2 * 60 * 60 * 1000));
  filaTccVerificacaoPontual = setTimeout(() => {
    filaTccVerificacaoPontual = null;
    processarProximaGeracaoDaFila().catch(error => {
      console.error('❌ Erro na verificação pontual da fila:', describeError(error));
    });
  }, espera);
  if (typeof filaTccVerificacaoPontual.unref === 'function') filaTccVerificacaoPontual.unref();
}

async function processarProximaGeracaoDaFila() {
  if (filaTccEmExecucao || !client.isReady()) return;
  filaTccEmExecucao = true;
  let item = null;
  let lockHeartbeat = null;
  try {
    // Recupera tarefas cujo processo foi encerrado inesperadamente. O heartbeat
    // abaixo mantém tarefas realmente ativas fora da janela de recuperação.
    const recuperadas = await generationQueue.recoverStaleGenerations(20);
    if (recuperadas) {
      console.warn(`♻️ Fila: ${recuperadas} tarefa(s) interrompida(s) recuperada(s).`);
    }
    item = await generationQueue.claimNextGeneration();
    if (!item) return;
    lockHeartbeat = setInterval(() => {
      generationQueue.touchGenerationLock(item.id).catch(error => {
        console.error(`⚠️ [FILA #${item.id}] Falha ao renovar bloqueio da tarefa:`, describeError(error));
      });
    }, 60 * 1000);
    if (typeof lockHeartbeat.unref === 'function') lockHeartbeat.unref();

    const project = {
      ...(item.project_data || {}),
      userId: String(item.discord_user_id),
      username: String(item.discord_username || 'aluno'),
      guildId: item.guild_id ? String(item.guild_id) : null
    };
    if (!project.title || !project.pageCount || !project.savedProjectId) {
      throw new Error('Tarefa na fila sem dados essenciais ou sem vínculo com o projeto original.');
    }

    const usuario = await client.users.fetch(String(item.discord_user_id));
    let mensagemDiscordId = null;
    const interactionFila = {
      user: usuario,
      guildId: item.guild_id || null,
      editReply: async payload => {
        if (Array.isArray(payload.files) && payload.files.length) {
          const enviada = await usuario.send({
            content: payload.content || 'Seu projeto acadêmico foi concluído.',
            files: payload.files
          });
          const anexos = enviada?.attachments?.size || 0;
          mensagemDiscordId = enviada?.id || null;
          return { id: mensagemDiscordId, attachments: { size: anexos } };
        }
        return { attachments: { size: 0 } };
      }
    };

    console.log(`🔄 [FILA #${item.id}] Retomando geração para o usuário ${item.discord_user_id}.`);
    await processTccProject(interactionFila, project, `fila-${item.id}`);
    await generationQueue.markGenerationCompleted(item.id, mensagemDiscordId);
    console.log(`✅ [FILA #${item.id}] Word e PowerPoint entregues por DM; tarefa concluída.`);
  } catch (error) {
    const mensagemErro = String(error?.message || 'Falha desconhecida no processamento da fila.');
    console.error(`❌ [FILA #${item?.id || 'sem-id'}] Falha no worker:`, describeError(error));
    if (item) {
      const tentativa = Number(item.attempts || 1);
      const cotaEsgotada = /RESOURCE_EXHAUSTED|You exceeded your current quota|check your plan and billing|quota exceeded|insufficient quota|billing details/i.test(mensagemErro);
      const erroTemporario = cotaEsgotada ||
        /\b429\b|\b500\b|\b502\b|\b503\b|\b504\b|UNAVAILABLE|INTERNAL|overloaded|temporarily unavailable|timeout|ECONNRESET|ETIMEDOUT/i.test(mensagemErro);
      const erroDeConteudoRecuperavel =
        /A auditoria não confirmou|faixa esperada para|extensão (?:mínima|máxima)|estrutura incompleta/i.test(mensagemErro);
      if (!erroTemporario && erroDeConteudoRecuperavel && tentativa < 3) {
        // A IA é não determinista: uma nova geração costuma passar na auditoria.
        const retryConteudo = new Date(Date.now() + 2 * 60 * 1000);
        await generationQueue.markGenerationWaiting(item.id, retryConteudo, mensagemErro);
        console.log(`🔁 [FILA #${item.id}] Texto reprovado na validação; nova geração agendada para ${retryConteudo.toISOString()} (tentativa ${tentativa}/3).`);
        agendarVerificacaoFilaTcc(retryConteudo.getTime() - Date.now() + 5000);
      } else if (erroTemporario && tentativa < 8) {
        // Sobrecarga 503/UNAVAILABLE costuma ser transitória: começa em 2 min
        // e aumenta progressivamente até 30 min. Cota da conta mantém espera maior.
        const falhaServicoGemini = /HTTP\s*503|\b503\b|UNAVAILABLE|INTERNAL|overloaded|temporarily unavailable/i.test(mensagemErro);
        const atrasoMs = falhaServicoGemini
          ? Math.min(30, 2 ** Math.min(tentativa, 5)) * 60 * 1000
          : null;
        // Respeita RetryInfo.retryDelay / "Please retry in..." do Gemini,
        // inclusive quando o provedor retorna o detalhe dentro de JSON aninhado.
        const retryAt = atrasoMs
          ? new Date(Date.now() + atrasoMs)
          : generationQueue.calcularRetryAtDaFalha(mensagemErro, tentativa);
        await generationQueue.markGenerationWaiting(item.id, retryAt, mensagemErro);
        console.log(`⏳ [FILA #${item.id}] Nova tentativa agendada para ${retryAt.toISOString()}.`);
        agendarVerificacaoFilaTcc(retryAt.getTime() - Date.now() + 5000);
      } else {
        await generationQueue.markGenerationFailed(item.id, mensagemErro);
        console.error(`🛑 [FILA #${item.id}] Tarefa marcada como falha permanente após ${tentativa} tentativa(s).`);
      }
    }
  } finally {
    if (lockHeartbeat) clearInterval(lockHeartbeat);
    filaTccEmExecucao = false;
  }
}

async function iniciarWorkerFilaTcc() {
  await generationQueue.initGenerationQueue();
  const recuperadas = await generationQueue.recoverStaleGenerations(20);
  if (recuperadas) console.log(`♻️ Fila: ${recuperadas} tarefa(s) recuperada(s) após interrupção.`);
  await processarProximaGeracaoDaFila();
  if (filaTccTimer) clearInterval(filaTccTimer);
  filaTccTimer = setInterval(() => {
    processarProximaGeracaoDaFila().catch(error => {
      console.error('❌ Erro no ciclo do worker da fila:', describeError(error));
    });
  }, FILA_TCC_INTERVALO_MS);
  console.log('🟢 Worker da fila de TCC ativo; consulta periódica ao Neon a cada 15 minutos, com retomadas agendadas.');
}

// ======================================================
// INICIALIZAÇÃO
// ======================================================

client.once(Events.ClientReady, () => {
  console.log(`🤖 Bot logado como ${client.user.tag}`);

  syncSlashCommands(client);

  authInitialization = auth.initAuth().catch(error => {
    console.error('❌ Falha ao preparar tabela de utilizadores:', describeError(error));
    throw error;
  });

  feedback.initFeedback().catch(error => {
    console.error('❌ Falha ao preparar tabela de avaliações:', error);
  });

  stats.initStats().catch(error => {
    console.error('❌ Falha ao preparar estatísticas:', error);
  });

  tccProjects.initTccProjects().catch(error => {
    console.error('❌ Falha ao preparar projetos de TCC:', error);
  });

  academicLibrary.initAcademicLibrary().catch(error => {
    console.error('❌ Falha ao preparar biblioteca acadêmica:', describeError(error));
  });

  iniciarWorkerFilaTcc().catch(error => {
    console.error('❌ Falha ao iniciar worker da fila de TCC:', describeError(error));
  });
});

client.on('error', error => {
  console.error('❌ Erro no cliente Discord:', error);
});

process.on('unhandledRejection', reason => {
  console.error('❌ Unhandled Rejection:', reason);
});

process.on('uncaughtException', error => {
  console.error('❌ Uncaught Exception:', error);
});

// ======================================================
// EMOJIS DAS MATÉRIAS
// ======================================================

function getEmojiForClass(className) {
  const name = className.toLowerCase();

  if (
    name.includes('matematica') ||
    name.includes('cálculo') ||
    name.includes('calculo') ||
    name.includes('math')
  ) return '🧮';

  if (
    name.includes('fisica') ||
    name.includes('física') ||
    name.includes('phys')
  ) return '⏳';

  if (
    name.includes('quimica') ||
    name.includes('química') ||
    name.includes('chem')
  ) return '🧪';

  if (name.includes('biolo')) return '🧬';

  if (
    name.includes('program') ||
    name.includes('web') ||
    name.includes('comput') ||
    name.includes('dev')
  ) return '💻';

  if (name.includes('historia') || name.includes('história')) return '📜';

  if (
    name.includes('portugues') ||
    name.includes('português') ||
    name.includes('literatura') ||
    name.includes('redacao')
  ) return '📚';

  if (name.includes('geografia')) return '🗺️';

  if (
    name.includes('ingles') ||
    name.includes('inglês') ||
    name.includes('english')
  ) return '🇬🇧';

  return '🏫';
}

// ======================================================
// EVENTO PRINCIPAL DE INTERAÇÕES DO DISCORD
// ======================================================

client.on(Events.InteractionCreate, async interaction => {

  // ====================================================
  // 1. MENUS DE MÚLTIPLA ESCOLHA (SELECT MENUS)
  // ====================================================

  if (interaction.isStringSelectMenu()) {
    if (interaction.customId.startsWith('tcc_pages_')) {
      const pending = pendingTccProjects.get(interaction.customId);
      if (!pending || pending.userId !== interaction.user.id) {
        return interaction.reply({ content: '⚠️ Esta etapa expirou ou pertence a outro usuário. Inicie novamente com /iniciar_tcc.', flags: MessageFlags.Ephemeral });
      }
      pendingTccProjects.delete(interaction.customId);
      const pageCount = Number(interaction.values[0]);
      if (![2, 4, 6, 8, 10, 15, 20, 25, 30, 40, 50, 60].includes(pageCount)) {
        return interaction.reply({ content: 'Quantidade de páginas inválida. Inicie novamente com /iniciar_tcc.', flags: MessageFlags.Ephemeral });
      }
      const project = { ...pending.project, pageCount: String(pageCount) };
      const totalLabel = `iniciar_tcc_${interaction.user.id}_${Date.now()}`;
      console.log(`🧭 [${totalLabel}] Discord recebeu a seleção de ${pageCount} páginas.`);
      console.time(totalLabel);
      try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await processTccProject(interaction, project, totalLabel);
      } catch (error) {
        console.error(`❌ [${totalLabel}] Falha ao iniciar TCC:`, describeError(error), error);
        const erroTexto = String(error?.message || '');
        const erroDeConfiguracao = /GEMINI_API_KEY|GOOGLE_API_KEY/i.test(erroTexto);
        const erroDeCota = /You exceeded your current quota|check your plan and billing|quota exceeded|insufficient quota|RESOURCE_EXHAUSTED|billing details/i.test(erroTexto);
        const erroTemporario = erroDeCota ||
          /Falha na API Gemini/i.test(erroTexto) && /HTTP\s*(429|500|502|503|504)|\b(429|500|502|503|504)\b|UNAVAILABLE|overloaded|temporarily unavailable|ECONNRESET|ETIMEDOUT|fetch failed|timed?\s*out|timeout/i.test(erroTexto);

        let mensagem;
        if (erroDeConfiguracao) {
          mensagem =
            '⚠️ **Não foi possível iniciar a geração do seu TCC.**\n\n' +
            'O serviço de inteligência artificial não está configurado corretamente no servidor. ' +
            'Seu pedido não foi concluído. Avise a administração para verificar a configuração. ' +
            'Não envie senhas ou chaves de API pelo Discord.';
        } else if (erroTemporario) {
          try {
            const itemFila = await generationQueue.enqueueGeneration(project, erroTexto);
            mensagem = erroDeCota
              ? '⏸️ **A cota gratuita do Gemini foi atingida neste momento.**\n\n' +
                '✅ Seus dados do TCC foram preservados na fila de retomada.\n' +
                `🧾 **Protocolo:** #${itemFila.id}\n\n` +
                '**O que fazer agora:** não precisa preencher o TCC novamente nem iniciar outro pedido igual. ' +
                'O sistema fará novas tentativas automáticas quando o serviço permitir. ' +
                'A disponibilidade da cota depende do limite e da renovação definidos pelo Google; não consigo garantir um horário exato.\n\n' +
                'Você pode consultar o uso da API em https://aistudio.google.com/usage. ' +
                'Se o bot estiver online, acompanhe também o canal #status-do-bot.'
              : '⏳ **O serviço de inteligência artificial está temporariamente instável.**\n\n' +
                '✅ Seus dados do TCC foram preservados na fila de retomada.\n' +
                `🧾 **Protocolo:** #${itemFila.id}\n\n` +
                'Não precisa preencher tudo novamente. O sistema fará novas tentativas automáticas. ' +
                'Aguarde a recuperação e acompanhe o canal #status-do-bot. ' +
                'Você receberá o resultado pelo Discord quando a geração for concluída.';
            console.log(`🗃️ [${totalLabel}] Projeto ${itemFila.id} preservado na fila após falha temporária/cota Gemini.`);
            agendarVerificacaoFilaTcc(150 * 1000);
          } catch (queueError) {
            console.error(`❌ [${totalLabel}] Não foi possível registrar a fila de retomada:`, describeError(queueError));
            mensagem =
              '⚠️ **O serviço de inteligência artificial está indisponível e não consegui confirmar que seu pedido entrou na fila.**\n\n' +
              'Por segurança, não vou afirmar que o TCC foi salvo ou que será gerado automaticamente. ' +
              'Guarde os dados que informou e tente novamente quando o serviço voltar. ' +
              'Se o problema persistir, avise a administração pelo canal #status-do-bot.';
          }
        } else if (/429|limite de requisições|OpenAlex|Crossref/i.test(erroTexto)) {
          mensagem =
            '📚 **O serviço de pesquisa acadêmica atingiu temporariamente um limite de consultas.**\n\n' +
            'A geração não foi concluída nesta tentativa. Aguarde alguns minutos antes de tentar novamente. ' +
            'Se voltar a acontecer, acompanhe o canal #status-do-bot.';
        } else if (/Timeout/i.test(erroTexto)) {
          mensagem =
            '⏱️ **A geração do TCC demorou mais que o limite permitido.**\n\n' +
            'Não foi possível confirmar a conclusão dos arquivos. Aguarde um pouco e verifique se recebeu uma mensagem do bot antes de iniciar outro pedido, para evitar duplicidade.';
        } else if (/JSON inválido|reconstruir um JSON|estrutura incompleta|resposta (?:da IA )?(?:veio vazia|truncada)|MAX_TOKENS/i.test(erroTexto)) {
          // Falha de formato/truncamento da resposta da IA: não é problema de citação.
          mensagem =
            '🤖 **A IA devolveu uma resposta incompleta durante a revisão do TCC.**\n\n' +
            'Isso é uma falha técnica de formato da resposta, não um problema nas suas fontes ou citações. ' +
            'Por segurança, nenhum documento foi liberado. ' +
            'Tente novamente em alguns minutos; se repetir, informe à administração o horário desta tentativa.';
        } else if (/extensão (?:mínima|máxima)|faixa esperada para/i.test(erroTexto)) {
          mensagem =
            '📏 **A IA não conseguiu ajustar o tamanho do texto para a quantidade de páginas escolhida.**\n\n' +
            'O sistema já tentou corrigir a extensão automaticamente. Nenhum documento foi liberado. ' +
            'Tente novamente em instantes; se repetir, escolha outra quantidade de páginas ou avise a administração.';
        } else if (/evidência|evidencias|afirmação|afirmações|sustentação|sustentacao|fonte literal|parágrafo citado/i.test(erroTexto)) {
          mensagem =
            '📚 **A revisão das evidências acadêmicas precisa de ajustes.**\n\n' +
            'A pesquisa ou a redação encontrou uma citação que não conseguiu vincular com segurança ao texto recuperado. ' +
            'Por isso, os documentos não foram liberados e esta falha não significa que a fila do banco tenha falhado. ' +
            'Nenhuma fonte foi inventada nem a validação científica foi desativada. ' +
            'A equipe técnica está revisando a correspondência entre parágrafos, trechos e artigos.';
        } else {
          mensagem =
            '❌ **Não consegui concluir a geração do seu TCC.**\n\n' +
            'Nenhum documento será apresentado como concluído sem ter sido gerado. ' +
            'O projeto inicial pode estar salvo, mas esta falha não confirma que ele entrou na fila de retomada. ' +
            'Tente novamente mais tarde e, se o erro continuar, informe à administração o horário desta tentativa.';
        }
        await interaction.editReply({ content: mensagem, embeds: [], files: [] }).catch(() => {});
      } finally {
        console.timeEnd(totalLabel);
      }
      return;
    }
    if (interaction.customId === 'auth_keep_connected_select') {
      // Confirma o clique antes da consulta ao Neon para evitar expiração da interação.
      await interaction.deferUpdate();
      const selectedValue = interaction.values[0];
      const enabled = selectedValue === 'sim';

      try {
        await authInitialization;
        const updated = await auth.setKeepConnected(interaction.user.id, enabled);
        if (!updated) {
          return interaction.editReply({
            content: '⚠️ Ainda não tem conta registada. Use `/cadastrar_testes` primeiro.',
            components: []
          });
        }

        return interaction.editReply({
          content:
            `⚙️ Preferência guardada para **${updated.email}**: ` +
            `manter conectado = **${updated.keep_connected ? 'Sim' : 'Não'}**.`,
          components: []
        });
      } catch (error) {
        console.error('❌ Erro ao guardar escolha de manter conectado:', describeError(error));
        return interaction.editReply({
          content: '❌ Não foi possível guardar a sua escolha agora.',
          components: []
        });
      }
    }

    if (interaction.customId === 'avaliar_nota_select') {
      const notaNum = Number(interaction.values[0]);
      const ratingLabel = RATING_DESCRIPTIONS[notaNum] || `Nota ${notaNum}`;

      try {
        const savedLogin = await auth.getSavedLogin(interaction.user.id).catch(() => null);
        const created = await feedback.saveRating({
          discordUserId: interaction.user.id,
          discordUsername: interaction.user.username,
          userEmail: savedLogin?.email || savedLogin?.saved_email || null,
          ratingLabel
        });

        return interaction.update({
          content:
            `⭐ Nota selecionada: **${ratingLabel}**.\n` +
            'Agora clique no botão abaixo para escrever **o que precisa melhorar**:',
          components: [buildImprovementButton(created.id)]
        });
      } catch (error) {
        console.error('❌ Erro ao guardar nota de avaliação:', describeError(error));
        return interaction.reply({
          content: '❌ Não foi possível guardar a sua nota agora.',
          flags: MessageFlags.Ephemeral
        });
      }
    }

    return;
  }

  // ====================================================
  // 2. BOTÕES
  // ====================================================

  if (interaction.isButton()) {
    if (interaction.customId.startsWith('abrir_melhorias_')) {
      const feedbackId = interaction.customId.replace('abrir_melhorias_', '').trim();

      const modal = new ModalBuilder()
        .setCustomId(`melhorias_modal_${feedbackId}`)
        .setTitle('O que precisa melhorar?');

      const improvementInput = new TextInputBuilder()
        .setCustomId('feedback_improvements')
        .setLabel('O que precisa melhorar?')
        .setStyle(TextInputStyle.Paragraph)
        .setMinLength(2)
        .setMaxLength(2000)
        .setRequired(true)
        .setPlaceholder('Escreva o que podemos melhorar no bot');

      modal.addComponents(
        new ActionRowBuilder().addComponents(improvementInput)
      );

      return interaction.showModal(modal);
    }

    if (interaction.customId.startsWith('presenca_aula_')) {
      const parts = interaction.customId.split('_');

      const sessionId = parseInt(parts[2], 10);
      const classId = parseInt(parts[3], 10);

      const userId = interaction.user.id;
      const username = interaction.user.username;
      const guildId = interaction.guild?.id || 'guild_default';

      try {
        const mappingRes = await db.query(
          `SELECT real_name
           FROM discord_mappings
           WHERE LOWER(discord_username) = LOWER($1)`,
          [username]
        );

        if (mappingRes.rowCount === 0) {
          return interaction.reply({
            content:
              '⚠️ A sua conta ainda não está vinculada. ' +
              'Digite `/presenca` para vincular primeiro.',
            flags: MessageFlags.Ephemeral
          });
        }

        const mappedName = mappingRes.rows[0].real_name;

        const classRes = await db.query(
          'SELECT name FROM classes WHERE id = $1',
          [classId]
        );

        const className = classRes.rowCount > 0
          ? classRes.rows[0].name
          : 'Aula';

        const checkAtt = await db.query(
          `SELECT 1
           FROM attendances
           WHERE class_session_id = $1
           AND student_name = $2`,
          [sessionId, mappedName]
        );

        if (checkAtt.rowCount === 0) {
          await db.query(
            `INSERT INTO attendances
             (class_session_id, class_id, student_name, login_at, student_id)
             VALUES ($1, $2, $3, NOW(), $4)`,
            [sessionId, classId, mappedName, userId]
          );
        }

        await db.query(
          `INSERT INTO presencas (user_id, username, guild_id, data)
           VALUES ($1, $2, $3, NOW())`,
          [userId, username, guildId]
        );

        const total = await db.query(
          `SELECT COUNT(*) AS total
           FROM presencas
           WHERE user_id = $1 AND guild_id = $2`,
          [userId, guildId]
        );

        const totalPresencas = total.rows[0].total;

        const embed = new EmbedBuilder()
          .setTitle('✅ Presença Confirmada!')
          .setDescription(
            `Olá, **${mappedName}**!\n` +
            `A sua presença foi registada na disciplina: **${className}**!`
          )
          .addFields(
            { name: '📅 Disciplina', value: className, inline: true },
            { name: '📊 Total no Discord', value: String(totalPresencas), inline: true }
          )
          .setColor('#10B981')
          .setFooter({ text: 'Mercury Class' })
          .setTimestamp();

        await interaction.update({
          embeds: [embed],
          components: []
        });
      } catch (error) {
        console.error('Erro ao clicar no botão de presença:', error);

        if (!interaction.replied && !interaction.deferred) {
          await interaction.reply({
            content: '❌ Erro ao registar presença na disciplina selecionada.',
            flags: MessageFlags.Ephemeral
          });
        }
      }
    }

    return;
  }

  // ====================================================
  // 3. ENVIO DE FORMULÁRIOS (MODALS)
  // ====================================================

  if (interaction.isModalSubmit()) {

    if (interaction.customId.startsWith('melhorias_modal_')) {
      const feedbackId = interaction.customId.replace('melhorias_modal_', '').trim();
      const improvementNotes = interaction.fields.getTextInputValue('feedback_improvements').trim();

      try {
        const updated = await feedback.updateImprovementNotes({
          feedbackId,
          discordUserId: interaction.user.id,
          improvementNotes
        });

        if (!updated.ok) {
          return interaction.reply({
            content: `⚠️ ${updated.message}`,
            flags: MessageFlags.Ephemeral
          });
        }

        return interaction.reply({
          content:
            `✅ ${updated.message}\n` +
            `• Nota: **${updated.ratingInput}**\n` +
            `• O que precisa melhorar: ${improvementNotes}`,
          flags: MessageFlags.Ephemeral
        });
      } catch (error) {
        console.error('❌ Erro ao salvar melhorias:', describeError(error));
        return interaction.reply({
          content: '❌ Não foi possível salvar o que precisa melhorar agora.',
          flags: MessageFlags.Ephemeral
        });
      }
    }

    if (interaction.customId === 'cadastrar_modal') {
      // Confirma a interação antes de consultar o Neon. O Discord exige ACK em até 3 s.
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      console.log('🔐 [AUTH_REGISTER] Formulário recebido; confirmação enviada ao Discord.');

      try {
        await authInitialization;
        const emailInput = interaction.fields.getTextInputValue('auth_email').trim();
        const passwordInput = interaction.fields.getTextInputValue('auth_password').trim();

        console.log('🔐 [AUTH_REGISTER] Iniciando validação e consulta ao banco.');
        const result = await auth.registerUser({
          discordUserId: interaction.user.id,
          discordUsername: interaction.user.username,
          email: emailInput,
          password: passwordInput
        });

        if (!result.ok) {
          console.warn('⚠️ [AUTH_REGISTER] Cadastro recusado pela validação/regra de negócio.');
          return interaction.editReply({ content: `⚠️ ${result.message}` });
        }

        console.log('✅ [AUTH_REGISTER] Registro inserido e sessão iniciada.');
        return interaction.editReply({
          content:
            `✅ ${result.message}\n` +
            'Deseja manter conectado nas próximas vezes? Escolha uma opção abaixo:',
          components: [buildKeepConnectedMenu(true)]
        });
      } catch (error) {
        console.error('❌ [AUTH_REGISTER] Falha técnica no cadastro:', describeError(error));
        return interaction.editReply({
          content: '❌ Erro ao concluir o registo. A interação foi recebida, mas o banco não confirmou a operação. Tente novamente.'
        }).catch(replyError => {
          console.error('❌ [AUTH_REGISTER] Não foi possível atualizar a resposta:', describeError(replyError));
        });
      }
    }

    if (interaction.customId === 'login_modal') {
      // Evita que a latência do banco expire a interação do formulário.
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      console.log('🔐 [AUTH_LOGIN] Formulário recebido; confirmação enviada ao Discord.');

      try {
        await authInitialization;
        const emailInput = interaction.fields.getTextInputValue('auth_email').trim();
        const passwordInput = interaction.fields.getTextInputValue('auth_password').trim();

        console.log('🔐 [AUTH_LOGIN] Iniciando validação e consulta ao banco.');
        const result = await auth.loginUser({
          discordUserId: interaction.user.id,
          discordUsername: interaction.user.username,
          email: emailInput,
          password: passwordInput
        });

        if (!result.ok) {
          console.warn('⚠️ [AUTH_LOGIN] Login recusado pela validação/regra de negócio.');
          return interaction.editReply({ content: `⚠️ ${result.message}` });
        }

        const saved = await auth.getSavedLogin(interaction.user.id);
        const currentKeep = saved?.keep_connected !== false;

        console.log('✅ [AUTH_LOGIN] Login concluído e sessão consultada.');
        return interaction.editReply({
          content:
            `✅ ${result.message}\n` +
            'Deseja manter conectado? Escolha uma opção abaixo:',
          components: [buildKeepConnectedMenu(currentKeep)]
        });
      } catch (error) {
        console.error('❌ [AUTH_LOGIN] Falha técnica no login:', describeError(error));
        return interaction.editReply({
          content: '❌ Erro ao realizar o login. A interação foi recebida, mas não foi possível concluir a operação. Tente novamente.'
        }).catch(replyError => {
          console.error('❌ [AUTH_LOGIN] Não foi possível atualizar a resposta:', describeError(replyError));
        });
      }
    }

    if (interaction.customId === 'iniciar_tcc_modal') {
      // Confirma o modal antes da consulta ao Neon para respeitar o limite de 3 s do Discord.
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const allowed = await ensureAuthenticated(interaction);
      if (!allowed) return;

      const project = {
        userId: interaction.user.id,
        username: interaction.user.username,
        guildId: interaction.guildId,
        studentName: interaction.fields.getTextInputValue('tcc_aluno').trim(),
        advisorName: interaction.fields.getTextInputValue('tcc_orientador').trim(),
        institution: interaction.fields.getTextInputValue('tcc_curso_instituicao').trim(),
        course: interaction.fields.getTextInputValue('tcc_curso_instituicao').trim(),
        courseAndInstitution: interaction.fields.getTextInputValue('tcc_curso_instituicao').trim(),
        title: interaction.fields.getTextInputValue('tcc_titulo').trim(),
        objective: interaction.fields.getTextInputValue('tcc_objetivo').trim()
      };

      const customId = `tcc_pages_${interaction.user.id}_${Date.now()}`;
      pendingTccProjects.set(customId, { userId: interaction.user.id, project, createdAt: Date.now() });

      // Remove etapas abandonadas após 15 minutos.
      for (const [key, value] of pendingTccProjects.entries()) {
        if (Date.now() - value.createdAt > 15 * 60 * 1000) pendingTccProjects.delete(key);
      }

      return interaction.editReply({
        content: '📄 **Quantas páginas você deseja para o seu TCC?**\nA quantidade escolhida orientará a extensão do texto. A paginação final pode variar conforme a formatação, tabelas e referências.',
        components: [buildTccPageCountMenu(customId)]
      });
    }

    if (interaction.customId === 'vincular_modal') {
      const realName = interaction.fields
        .getTextInputValue('real_name_input')
        .trim();

      const username = interaction.user.username.toLowerCase();

      try {
        await db.query(
          `INSERT INTO discord_mappings (discord_username, real_name)
           VALUES ($1, $2)
           ON CONFLICT (discord_username)
           DO UPDATE SET real_name = EXCLUDED.real_name`,
          [username, realName]
        );

        await interaction.reply({
          content:
            `✅ Conta vinculada com sucesso a **${realName}**!\n` +
            'Digite o comando `/presenca` novamente para registar a sua presença.',
          flags: MessageFlags.Ephemeral
        });
      } catch (error) {
        console.error('Erro ao vincular conta:', error);

        await interaction.reply({
          content: '❌ Erro ao vincular a sua conta.',
          flags: MessageFlags.Ephemeral
        });
      }
    }

    return;
  }

  // ====================================================
  // 4. COMANDOS SLASH
  // ====================================================

  if (!interaction.isChatInputCommand()) return;

  stats.recordEvent({
    userId: interaction.user.id,
    username: interaction.user.username,
    guildId: interaction.guildId,
    eventType: 'command',
    commandName: interaction.commandName
  }).catch(error => {
    console.error('⚠️ Falha ao registar uso do comando:', describeError(error));
  });

  if (interaction.commandName === 'testar_arquivos_testes') {
    // Teste de entrega: gera Word e PowerPoint fictícios SEM usar IA, pesquisa ou cota.
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const projetoTeste = {
        studentName: 'Estudante de Teste',
        advisorName: 'Orientador de Teste',
        institution: 'Instituição de Teste',
        course: 'Administração',
        courseAndInstitution: 'Administração — Instituição de Teste',
        title: 'Teste técnico de geração e entrega de arquivos',
        objective: 'Verificar a geração e o envio dos arquivos pelo Discord.',
        pageCount: '2',
        city: 'São Paulo',
        year: new Date().getFullYear()
      };
      const pesquisaTeste = {
        secoes: {
          introducao: ['Este é um conteúdo fictício para testar a geração e o envio dos arquivos (SILVA, 2020).'],
          problemaPesquisa: ['O envio dos arquivos pelo Discord está funcionando?'],
          objetivos: ['Verificar a integridade e a entrega do Word e do PowerPoint.'],
          fundamentacaoTeorica: ['Conteúdo demonstrativo, sem valor acadêmico (SILVA, 2020).'],
          metodologia: ['Teste técnico automatizado, sem uso de inteligência artificial.'],
          discussao: ['Se você recebeu os dois arquivos, a entrega está funcionando.'],
          conclusao: ['A geração e o envio dos arquivos foram concluídos.'],
          limitacoes: ['Conteúdo fictício usado somente neste teste.'],
          verificacoes: ['Não utilize este conteúdo como trabalho acadêmico.']
        },
        referencias: ['SILVA, João. Título de exemplo. Revista de Teste, v. 1, n. 1, p. 1-10, 2020.'],
        fontesCitadas: [],
        relatorioPesquisa: 'TESTE TÉCNICO — conteúdo fictício.'
      };
      const [docx, pptx] = await Promise.all([
        tccProjects.generateTccDocx(projetoTeste, pesquisaTeste),
        tccProjects.generateTccPptx(projetoTeste, pesquisaTeste)
      ]);
      const docxBuf = Buffer.from(docx || []);
      const pptxBuf = Buffer.from(pptx || []);
      const zip = Buffer.from([0x50, 0x4b]);
      if (docxBuf.length < 1000 || pptxBuf.length < 1000 ||
          !docxBuf.subarray(0, 2).equals(zip) || !pptxBuf.subarray(0, 2).equals(zip)) {
        throw new Error('Os arquivos de teste foram gerados, mas falharam na validação de integridade.');
      }
      const resposta = await interaction.editReply({
        content: `✅ **Teste de arquivos concluído.** Word (${docxBuf.length} bytes) e PowerPoint (${pptxBuf.length} bytes) gerados sem usar IA. Se os dois anexos aparecem abaixo, a entrega pelo Discord está funcionando.`,
        files: [
          new AttachmentBuilder(docxBuf, { name: 'TCC_ABNT_teste.docx' }),
          new AttachmentBuilder(pptxBuf, { name: 'Apresentacao_TCC_teste.pptx' })
        ]
      });
      console.log(`🧪 [testar_arquivos_testes] Anexos confirmados pelo Discord: ${resposta?.attachments?.size ?? 0}/2.`);
    } catch (error) {
      console.error('❌ [testar_arquivos_testes] Falha:', describeError(error));
      await interaction.editReply({
        content: '❌ O teste de arquivos falhou: ' + String(error?.message || 'erro desconhecido').slice(0, 300),
        files: []
      }).catch(() => {});
    }
    return;
  }

  if (interaction.commandName === 'avaliar') {
    return interaction.reply({
      content:
        '⭐ **O quanto você gostou do bot?**\n' +
        'Escolha uma nota de **1** (menos gostei) a **10** (gostei muito) no menu abaixo:',
      components: [buildRatingMenu()],
      flags: MessageFlags.Ephemeral
    });
  }

  if (interaction.commandName === 'avaliacoes_tcc') {
    if (!process.env.OWNER_USER_ID || String(interaction.user.id) !== String(process.env.OWNER_USER_ID)) {
      return interaction.reply({
        content: '🔒 Este comando é exclusivo do administrador do bot.',
        flags: MessageFlags.Ephemeral
      });
    }

    try {
      const items = await feedback.listFeedback(15);
      if (!items.length) {
        return interaction.reply({
          content: '⭐ Ainda não existem avaliações registadas.',
          flags: MessageFlags.Ephemeral
        });
      }

      const linhas = items.map((fb, idx) => {
        const who = fb.user_email ? `${fb.user_email} (@${fb.discord_username})` : `@${fb.discord_username}`;
        const melhorias = fb.improvement_notes || '(não preenchido)';
        return (
          `${idx + 1}. **Nota:** ${fb.rating_input} — *${who}*\n` +
          `   **Melhorar:** ${melhorias}`
        );
      });

      const embed = new EmbedBuilder()
        .setTitle('⭐ Avaliações Recebidas (Apenas Administrador)')
        .setDescription(linhas.join('\n\n').slice(0, 4000))
        .setColor('#5865F2')
        .setFooter({ text: `Exibindo até ${items.length} avaliação(ões) mais recentes` })
        .setTimestamp();

      return interaction.reply({
        embeds: [embed],
        flags: MessageFlags.Ephemeral
      });
    } catch (error) {
      console.error('❌ Erro ao consultar avaliações:', describeError(error));
      return interaction.reply({
        content: '❌ Erro ao consultar as avaliações.',
        flags: MessageFlags.Ephemeral
      });
    }
  }

  if (interaction.commandName === 'cadastrar_testes') {
    const modal = new ModalBuilder()
      .setCustomId('cadastrar_modal')
      .setTitle('Registo • Assistente TCC');

    const emailInput = new TextInputBuilder()
      .setCustomId('auth_email')
      .setLabel('O seu e-mail')
      .setStyle(TextInputStyle.Short)
      .setMinLength(5)
      .setMaxLength(160)
      .setRequired(true)
      .setPlaceholder('exemplo@email.com');

    const passwordInput = new TextInputBuilder()
      .setCustomId('auth_password')
      .setLabel('Senha com 8 números (ex.: 12345678)')
      .setStyle(TextInputStyle.Short)
      .setMinLength(8)
      .setMaxLength(8)
      .setRequired(true)
      .setPlaceholder('8 dígitos numéricos');

    modal.addComponents(
      new ActionRowBuilder().addComponents(emailInput),
      new ActionRowBuilder().addComponents(passwordInput)
    );

    return interaction.showModal(modal);
  }

  if (interaction.commandName === 'login_testes') {
    // Não consultar o banco antes de abrir o modal: a resposta inicial do Discord expira em 3 s.
    const modal = new ModalBuilder()
      .setCustomId('login_modal')
      .setTitle('Login • Assistente TCC');

    const emailInput = new TextInputBuilder()
      .setCustomId('auth_email')
      .setLabel('O seu e-mail')
      .setStyle(TextInputStyle.Short)
      .setMinLength(5)
      .setMaxLength(160)
      .setRequired(true);

    const passwordInput = new TextInputBuilder()
      .setCustomId('auth_password')
      .setLabel('A sua senha de 8 números')
      .setStyle(TextInputStyle.Short)
      .setMinLength(8)
      .setMaxLength(8)
      .setRequired(true)
      .setPlaceholder('8 dígitos numéricos');

    modal.addComponents(
      new ActionRowBuilder().addComponents(emailInput),
      new ActionRowBuilder().addComponents(passwordInput)
    );

    return interaction.showModal(modal);
  }

  if (interaction.commandName === 'logout') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      await authInitialization;
      await auth.logoutUser(interaction.user.id);
      return interaction.editReply('👋 Sessão encerrada e modo manter conectado desativado.');
    } catch (error) {
      console.error('❌ Erro no /logout:', describeError(error));
      return interaction.editReply('❌ Não foi possível encerrar a sessão agora.');
    }
  }

  if (interaction.commandName === 'manter_conectado') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      await authInitialization;
      const saved = await auth.getSavedLogin(interaction.user.id);
      if (!saved) {
        return interaction.editReply('⚠️ Ainda não tem conta registada. Use `/cadastrar_testes` primeiro.');
      }

      return interaction.editReply({
        content:
          `⚙️ Conta **${saved.email}** — escolha se deseja manter conectado:`,
        components: [buildKeepConnectedMenu(saved.keep_connected)]
      });
    } catch (error) {
      console.error('❌ Erro no /manter_conectado:', describeError(error));
      return interaction.editReply('❌ Não foi possível carregar a opção de manter conectado.');
    }
  }

  if (interaction.commandName === 'usuarios_tcc') {
    if (!process.env.OWNER_USER_ID || String(interaction.user.id) !== String(process.env.OWNER_USER_ID)) {
      return interaction.reply({
        content: '🔒 Este comando é exclusivo do administrador do bot.',
        flags: MessageFlags.Ephemeral
      });
    }

    try {
      const users = await auth.listRegisteredUsers();
      if (!users.length) {
        return interaction.reply({
          content: '📋 Ainda não existem utilizadores registados na tabela `tcc_users`.',
          flags: MessageFlags.Ephemeral
        });
      }

      const linhas = users.slice(0, 20).map((u, idx) => {
        const estado = u.is_logged_in ? '🟢 Online' : '⚪ Offline';
        const manter = u.keep_connected ? 'Sim' : 'Não';
        const salvo = u.saved_email || u.email;
        return (
          `${idx + 1}. **${u.email}** (@${u.discord_username} • ID: \`${u.discord_user_id}\`)\n` +
          `   Estado: ${estado} | E-mail salvo: \`${salvo}\` | Manter conectado: **${manter}**`
        );
      });

      const embed = new EmbedBuilder()
        .setTitle('🔐 Registo de Utilizadores (Apenas Administrador)')
        .setDescription(linhas.join('\n\n').slice(0, 4000))
        .setColor('#5865F2')
        .setFooter({ text: `Total de registos: ${users.length}` })
        .setTimestamp();

      return interaction.reply({
        embeds: [embed],
        flags: MessageFlags.Ephemeral
      });
    } catch (error) {
      console.error('❌ Erro ao consultar utilizadores:', describeError(error));
      return interaction.reply({
        content: '❌ Erro ao consultar a lista de utilizadores registados.',
        flags: MessageFlags.Ephemeral
      });
    }
  }

  if (interaction.commandName === 'rascunho_tcc') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const allowed = await ensureAuthenticated(interaction);
    if (!allowed) return;

    const tema = interaction.options.getString('tema');
    const objetivo = interaction.options.getString('objetivo') || '';

    try {
      const resultado = await gerarRascunhoComPesquisa({
        tema,
        objetivo,
        limite: 5
      });

      const arquivo = new AttachmentBuilder(
        Buffer.from(resultado.texto || 'A IA não retornou texto.', 'utf8'),
        { name: 'rascunho_tcc.txt' }
      );

      stats.recordEvent({
        userId: interaction.user.id,
        username: interaction.user.username,
        guildId: interaction.guildId,
        eventType: 'ai_draft_generated'
      }).catch(() => {});

      return interaction.editReply({
        content:
          '📚 **O seu rascunho académico está pronto!**\n' +
          `🔍 Foram encontradas ${(resultado.fontes || []).length} fontes académicas.\n` +
          'Confira os títulos, autores e links; leia as fontes antes de utilizar as informações no TCC e reveja o texto com o seu orientador.',
        files: [arquivo]
      });
    } catch (error) {
      console.error('Erro ao gerar rascunho com pesquisa académica:', error);

      const erroTexto = String(error?.message || '');
      const indisponibilidade = /429|quota|RESOURCE_EXHAUSTED|rate.?limit|503|502|504|UNAVAILABLE|overloaded|temporarily unavailable|ECONNRESET|ETIMEDOUT/i.test(erroTexto);
      return interaction.editReply({
        content: indisponibilidade
          ? '⏸️ **A geração está temporariamente indisponível.** Sua solicitação não foi apresentada como concluída e nenhum arquivo foi gerado. Aguarde alguns minutos e tente novamente. Se o problema continuar, acompanhe o canal #status-do-bot.'
          : '❌ **Não foi possível gerar o rascunho ou pesquisar as fontes.** Nenhum arquivo foi gerado. Tente novamente mais tarde ou revise o tema. Se o bot estiver indisponível, acompanhe o canal #status-do-bot.'
      });
    }
  }

  if (interaction.commandName === 'meus_tccs') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const allowed = await ensureAuthenticated(interaction);
    if (!allowed) return;
    try {
      const projetos = await academicLibrary.getUserProjects(interaction.user.id);
      if (!projetos.length) {
        return interaction.editReply('📚 Você ainda não tem projetos cadastrados. Use `/iniciar_tcc` para começar.');
      }
      const linhas = projetos.map(p => `**#${p.id} — ${String(p.title || 'Sem título').slice(0, 120)}**`).join('\n').slice(0, 1500);
      return interaction.editReply('📚 **Seus projetos acadêmicos**\n' + linhas + '\n\nUse o número do projeto nos comandos `/pesquisar_fontes` e `/fichamento`.');
    } catch (error) {
      console.error('Erro ao listar projetos acadêmicos:', describeError(error));
      return interaction.editReply('❌ Não foi possível consultar seus projetos agora.');
    }
  }

  if (interaction.commandName === 'pesquisar_fontes') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const allowed = await ensureAuthenticated(interaction);
    if (!allowed) return;
    const projectId = interaction.options.getInteger('projeto');
    const tema = interaction.options.getString('tema');
    try {
      const projeto = await academicLibrary.getOwnedProject(projectId, interaction.user.id);
      if (!projeto) return interaction.editReply('🔒 Projeto não encontrado na sua conta.');
      const fontes = await tccProjects.searchAcademicSources({
        title: tema || projeto.title,
        objective: projeto.objective || ''
      }, 8);
      if (!Array.isArray(fontes)) throw new Error('A pesquisa não retornou uma lista válida de fontes.');
      let salvas = 0;
      for (const fonte of fontes) {
        await academicLibrary.saveSource(fonte, { projectId, addedBy: interaction.user.id });
        salvas += 1;
      }
      const lista = fontes.map((f, i) =>
        `**${i + 1}. ${String(f.titulo || '').slice(0, 180)}**\n` +
        `${(f.autores || []).slice(0, 3).join('; ')} (${f.ano || 's.d.'}) · DOI: ${f.doi || 'não informado'}\n` +
        `${f.urlPaginaArtigo || f.link || ''}`
      ).join('\n\n').slice(0, 1500);
      return interaction.editReply(`🔎 Pesquisa concluída: **${salvas} fonte(s) adicionadas ou atualizadas** na biblioteca do projeto #${projectId}.\n\n` + lista);
    } catch (error) {
      console.error('Erro ao pesquisar fontes:', describeError(error));
      return interaction.editReply('❌ Não foi possível pesquisar e salvar as fontes. ' + String(error?.message || '').slice(0, 500));
    }
  }

  if (interaction.commandName === 'bibliografia_tcc') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const allowed = await ensureAuthenticated(interaction);
    if (!allowed) return;
    const projectId = interaction.options.getInteger('projeto');
    try {
      const projeto = await academicLibrary.getOwnedProject(projectId, interaction.user.id);
      if (!projeto) return interaction.editReply('🔒 Projeto não encontrado na sua conta.');
      const fontes = await academicLibrary.listProjectBibliography(projectId, { limit: 8 });
      if (!fontes.length) return interaction.editReply('📚 A biblioteca deste projeto ainda está vazia. Use `/pesquisar_fontes`.');
      const linhas = fontes.map((f, i) =>
        `**${i + 1}. ${String(f.title || '').slice(0, 150)}**\n` +
        `${Array.isArray(f.authors) ? f.authors.slice(0, 3).join('; ') : ''} (${f.publication_year || 's.d.'})\n` +
        `ABNT: ${String(f.reference_abnt || '').slice(0, 260)}\n` +
        `Leitura: ${f.reading_status} · DOI: ${f.doi_normalized || 'não informado'}`
      ).join('\n\n').slice(0, 1600);
      return interaction.editReply(`📖 **Bibliografia — projeto #${projectId}**\n` + linhas);
    } catch (error) {
      console.error('Erro ao listar bibliografia:', describeError(error));
      return interaction.editReply('❌ Não foi possível consultar a bibliografia.');
    }
  }

  if (interaction.commandName === 'fichamento') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const allowed = await ensureAuthenticated(interaction);
    if (!allowed) return;
    const projectId = interaction.options.getInteger('projeto');
    const sourceId = interaction.options.getInteger('fonte');
    const tipo = interaction.options.getString('tipo');
    const titulo = interaction.options.getString('titulo') || '';
    const conteudo = interaction.options.getString('conteudo');
    const pagina = interaction.options.getString('pagina') || '';
    try {
      const projeto = await academicLibrary.getOwnedProject(projectId, interaction.user.id);
      if (!projeto) return interaction.editReply('🔒 Projeto não encontrado na sua conta.');
      const fontes = await academicLibrary.listProjectSources(projectId, { limit: 100 });
      if (sourceId && !fontes.some(f => Number(f.id) === sourceId)) {
        return interaction.editReply('⚠️ Essa fonte não está vinculada à biblioteca do projeto.');
      }
      const nota = await academicLibrary.saveNote({
        projectId, sourceId: sourceId || null, noteType: tipo,
        title: titulo, content: conteudo, pageLabel: pagina,
        createdBy: interaction.user.id
      });
      return interaction.editReply(`✅ ${tipo === 'fichamento' ? 'Fichamento' : 'Anotação'} salvo com sucesso. ID: #${nota.id}.`);
    } catch (error) {
      console.error('Erro ao salvar fichamento:', describeError(error));
      return interaction.editReply('❌ Não foi possível salvar seu fichamento. ' + String(error?.message || '').slice(0, 300));
    }
  }

  if (interaction.commandName === 'meus_fichamentos') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const allowed = await ensureAuthenticated(interaction);
    if (!allowed) return;
    const projectId = interaction.options.getInteger('projeto');
    try {
      const projeto = await academicLibrary.getOwnedProject(projectId, interaction.user.id);
      if (!projeto) return interaction.editReply('🔒 Projeto não encontrado na sua conta.');
      const notas = await academicLibrary.listNotes(projectId, { limit: 20 });
      if (!notas.length) return interaction.editReply('📝 Ainda não há fichamentos neste projeto.');
      const lista = notas.map((n, i) =>
        `**${i + 1}. ${n.title || n.note_type}** · ${n.source_title || 'Sem fonte vinculada'}\n${String(n.content).slice(0, 450)}`
      ).join('\n\n').slice(0, 1600);
      return interaction.editReply(`📝 **Fichamentos do projeto #${projectId}**\n` + lista);
    } catch (error) {
      console.error('Erro ao consultar fichamentos:', describeError(error));
      return interaction.editReply('❌ Não foi possível consultar os fichamentos.');
    }
  }

  if (interaction.commandName === 'estatisticas') {
    const allowedRoleId = process.env.STATS_ROLE_ID;
    const isAdmin = interaction.memberPermissions?.has('Administrator');
    const hasAllowedRole = Boolean(
      allowedRoleId &&
      interaction.member?.roles?.cache?.has(allowedRoleId)
    );

    if (!isAdmin && !hasAllowedRole) {
      return interaction.reply({
        content: '🔒 Este comando é restrito à equipa autorizada.',
        flags: MessageFlags.Ephemeral
      });
    }

    try {
      const data = await stats.getSummary();
      const totals = data.totals;

      const bars = data.commands.length
        ? data.commands
            .slice(0, 5)
            .map(item => `**/${item.command_name}** — ${item.total} uso(s)`)
            .join('\n')
        : 'Ainda não há comandos registados.';

      const embed = new EmbedBuilder()
        .setTitle('📊 Estatísticas do Bot TCC')
        .setDescription(
          'Indicadores calculados a partir dos eventos registados desde a ativação das estatísticas.'
        )
        .addFields(
          { name: '👥 Utilizadores únicos', value: String(totals.unique_users), inline: true },
          { name: '📅 Ativos nas últimas 24h', value: String(totals.active_today), inline: true },
          { name: '🗓️ Ativos em 7 dias', value: String(totals.active_week), inline: true },
          { name: '📈 Ativos em 30 dias', value: String(totals.active_month), inline: true },
          { name: '📚 TCCs iniciados', value: String(totals.tccs_started), inline: true },
          { name: '📄 Documentos gerados', value: String(totals.documents_generated), inline: true },
          { name: '⌨️ Comandos mais usados', value: bars, inline: false },
          {
            name: '🌐 Painel web',
            value: 'Consulte `/admin/tcc-stats` no site quando o servidor web estiver configurado.',
            inline: false
          }
        )
        .setColor('#5865F2')
        .setTimestamp();

      return interaction.reply({
        embeds: [embed],
        flags: MessageFlags.Ephemeral
      });
    } catch (error) {
      console.error('Erro ao montar estatísticas:', error);

      return interaction.reply({
        content:
          'Não consegui consultar as estatísticas. Confira se o PostgreSQL está configurado e se o bot já inicializou as tabelas.',
        flags: MessageFlags.Ephemeral
      });
    }
  }

  if (['iniciar_tcc', 'iniciar_tcc_testes'].includes(interaction.commandName)) {
    // A autenticação é validada no envio do modal, após deferReply, para evitar timeout do Discord.
    const modal = new ModalBuilder()
      .setCustomId('iniciar_tcc_modal')
      .setTitle('Novo projeto de TCC');

    const aluno = new TextInputBuilder()
      .setCustomId('tcc_aluno')
      .setLabel('Nome completo do aluno')
      .setStyle(TextInputStyle.Short)
      .setMinLength(3)
      .setMaxLength(100)
      .setRequired(true);

    const cursoInstituicao = new TextInputBuilder()
      .setCustomId('tcc_curso_instituicao')
      .setLabel('Curso e Instituição (ex.: ADS - MODULO)')
      .setStyle(TextInputStyle.Short)
      .setMinLength(3)
      .setMaxLength(150)
      .setRequired(true);

    const orientador = new TextInputBuilder()
      .setCustomId('tcc_orientador')
      .setLabel('Nome do professor orientador')
      .setStyle(TextInputStyle.Short)
      .setMinLength(2)
      .setMaxLength(100)
      .setRequired(true);

    const titulo = new TextInputBuilder()
      .setCustomId('tcc_titulo')
      .setLabel('Título ou tema do trabalho')
      .setStyle(TextInputStyle.Paragraph)
      .setMinLength(3)
      .setMaxLength(250)
      .setRequired(true);

    const objetivo = new TextInputBuilder()
      .setCustomId('tcc_objetivo')
      .setLabel('Objetivo principal do projeto')
      .setStyle(TextInputStyle.Paragraph)
      .setMinLength(10)
      .setMaxLength(1000)
      .setRequired(true)
      .setPlaceholder('Explique o que o projeto pretende investigar, analisar ou desenvolver.');

    modal.addComponents(
      new ActionRowBuilder().addComponents(aluno),
      new ActionRowBuilder().addComponents(cursoInstituicao),
      new ActionRowBuilder().addComponents(orientador),
      new ActionRowBuilder().addComponents(titulo),
      new ActionRowBuilder().addComponents(objetivo)
    );

    return interaction.showModal(modal);
  }

  if (interaction.commandName === 'presenca') {
    const userId = interaction.user.id;
    const username = interaction.user.username;
    const guildId = interaction.guild.id;

    if (cooldown.has(userId)) {
      return interaction.reply({
        content: '⏳ Aguarde alguns segundos antes de tentar novamente.',
        flags: MessageFlags.Ephemeral
      });
    }

    cooldown.set(userId, true);
    setTimeout(() => {
      cooldown.delete(userId);
    }, 5000);

    try {
      const hoje = new Date().toISOString().split('T')[0];

      const check = await db.query(
        `SELECT 1
         FROM presencas
         WHERE user_id = $1
         AND guild_id = $2
         AND data::date = $3`,
        [userId, guildId, hoje]
      );

      if (check.rows.length > 0) {
        return interaction.reply({
          content: '⚠️ Já marcou presença hoje!',
          flags: MessageFlags.Ephemeral
        });
      }

      const mappingRes = await db.query(
        `SELECT real_name
         FROM discord_mappings
         WHERE LOWER(discord_username) = LOWER($1)`,
        [username]
      );

      if (mappingRes.rowCount === 0) {
        const modal = new ModalBuilder()
          .setCustomId('vincular_modal')
          .setTitle('👾 Vincular Conta | Mercury Class');

        const realNameInput = new TextInputBuilder()
          .setCustomId('real_name_input')
          .setLabel('O seu Nome Completo (como na chamada)')
          .setStyle(TextInputStyle.Short)
          .setMinLength(3)
          .setMaxLength(100)
          .setRequired(true)
          .setPlaceholder('Ex: Ygor Belarmino da silva');

        modal.addComponents(
          new ActionRowBuilder().addComponents(realNameInput)
        );

        return interaction.showModal(modal);
      }

      const mappedName = mappingRes.rows[0].real_name;

      const activeSessions = await db.query(
        `SELECT cs.id, cs.class_id, c.name AS class_name
         FROM class_sessions cs
         JOIN classes c ON c.id = cs.class_id
         WHERE cs.active = true
         ORDER BY cs.start_time DESC`
      );

      if (activeSessions.rowCount === 0) {
        await db.query(
          `INSERT INTO presencas (user_id, username, guild_id, data)
           VALUES ($1, $2, $3, NOW())`,
          [userId, username, guildId]
        );

        const total = await db.query(
          `SELECT COUNT(*) AS total
           FROM presencas
           WHERE user_id = $1 AND guild_id = $2`,
          [userId, guildId]
        );

        const totalPresencas = total.rows[0].total;

        const embed = new EmbedBuilder()
          .setTitle('✅ Presença Registada')
          .setDescription(
            `Olá, **${mappedName}**!\n` +
            'A sua presença geral no Discord foi confirmada (nenhuma aula ativa de momento).'
          )
          .addFields(
            { name: '📅 Hoje', value: 'Confirmada', inline: true },
            { name: '📊 Total', value: String(totalPresencas), inline: true }
          )
          .setColor('#5865F2')
          .setFooter({ text: 'Mercury Class' })
          .setTimestamp();

        return interaction.reply({
          embeds: [embed]
        });
      }

      if (activeSessions.rowCount === 1) {
        const sessionId = activeSessions.rows[0].id;
        const classId = activeSessions.rows[0].class_id;
        const className = activeSessions.rows[0].class_name;

        const checkAtt = await db.query(
          `SELECT 1
           FROM attendances
           WHERE class_session_id = $1
           AND student_name = $2`,
          [sessionId, mappedName]
        );

        if (checkAtt.rowCount === 0) {
          await db.query(
            `INSERT INTO attendances
             (class_session_id, class_id, student_name, login_at, student_id)
             VALUES ($1, $2, $3, NOW(), $4)`,
            [sessionId, classId, mappedName, userId]
          );
        }

        await db.query(
          `INSERT INTO presencas (user_id, username, guild_id, data)
           VALUES ($1, $2, $3, NOW())`,
          [userId, username, guildId]
        );

        const total = await db.query(
          `SELECT COUNT(*) AS total
           FROM presencas
           WHERE user_id = $1 AND guild_id = $2`,
          [userId, guildId]
        );

        const totalPresencas = total.rows[0].total;

        const embed = new EmbedBuilder()
          .setTitle('✅ Presença Registada')
          .setDescription(
            `Olá, **${mappedName}**!\n` +
            `📖 **Chamada Escolar:** Presença confirmada na aula ativa de **${className}**!`
          )
          .addFields(
            { name: '📅 Disciplina', value: className, inline: true },
            { name: '📊 Total', value: String(totalPresencas), inline: true }
          )
          .setColor('#5865F2')
          .setFooter({ text: 'Mercury Class' })
          .setTimestamp();

        return interaction.reply({
          embeds: [embed]
        });
      }

      const embed = new EmbedBuilder()
        .setTitle('🏫 Escolha a sua Aula')
        .setDescription(
          `Olá, **${mappedName}**!\n` +
          'Identificámos mais de uma aula ativa de momento. ' +
          'Clique no botão correspondente para registar a sua presença:'
        )
        .setColor('#5865F2')
        .setFooter({ text: 'Mercury Class' })
        .setTimestamp();

      const row = new ActionRowBuilder();

      activeSessions.rows.slice(0, 5).forEach(session => {
        const emoji = getEmojiForClass(session.class_name);

        row.addComponents(
          new ButtonBuilder()
            .setCustomId(
              `presenca_aula_${session.id}_${session.class_id}`
            )
            .setLabel(`${emoji} ${session.class_name}`.slice(0, 80))
            .setStyle(ButtonStyle.Primary)
        );
      });

      return interaction.reply({
        embeds: [embed],
        components: [row]
      });
    } catch (error) {
      console.error('Erro no comando /presenca:', error);

      if (!interaction.replied && !interaction.deferred) {
        return interaction.reply({
          content: '❌ Erro ao processar o comando `/presenca`.',
          flags: MessageFlags.Ephemeral
        });
      }
    }
  }
});

// ======================================================
// SERVIDOR HTTP (HEALTH-CHECK PARA O RAILWAY)
// ======================================================

const PORT = process.env.PORT || 3000;

function validarTokenWorker(authorization, tokenEsperado) {
  if (!tokenEsperado || !authorization) return false;
  const recebido = String(authorization).replace(/^Bearer\s+/i, '');
  const a = Buffer.from(recebido);
  const b = Buffer.from(String(tokenEsperado));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const server = http.createServer((req, res) => {
  // Liveness: confirma que o processo HTTP está vivo. Não acoplar ao estado do Discord,
  // pois uma reconexão transitória do gateway não deve fazer o Railway reiniciar o serviço.
  if ((req.method === 'GET' || req.method === 'HEAD') && req.url === '/healthz') {
    const payload = JSON.stringify({
      status: 'online',
      discordReady: client.isReady(),
      service: process.env.RAILWAY_SERVICE_NAME || 'Assistente-TCC-ABNT',
      timestamp: new Date().toISOString()
    });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(req.method === 'HEAD' ? undefined : payload);
    return;
  }

  // Verificação profunda para o UptimeRobot (NÃO usar como healthcheck do Railway, para que
  // uma falha do banco não cause reinícios em loop). Responde 503 se o banco não responder.
  if ((req.method === 'GET' || req.method === 'HEAD') && req.url === '/healthz/deep') {
    (async () => {
      const verificacoes = {
        discord: client.isReady(),
        banco: false,
        geminiConfigurado: Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)
      };
      try {
        await Promise.race([
          db.query('SELECT 1'),
          new Promise((_, rejeitar) => setTimeout(() => rejeitar(new Error('timeout')), 5000))
        ]);
        verificacoes.banco = true;
      } catch (error) {
        console.error('❌ [healthz/deep] Banco indisponível:', describeError(error));
      }
      const saudavel = verificacoes.discord && verificacoes.banco;
      res.writeHead(saudavel ? 200 : 503, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify({
        status: saudavel ? 'ok' : 'degraded',
        ...verificacoes,
        timestamp: new Date().toISOString()
      }));
    })();
    return;
  }

  // Readiness separado: útil para diagnóstico, mas não usado como liveness pelo Railway.
  if ((req.method === 'GET' || req.method === 'HEAD') && req.url === '/readyz') {
    const pronto = client.isReady();
    const payload = JSON.stringify({
      status: pronto ? 'ready' : 'waiting_for_discord',
      discordReady: pronto,
      timestamp: new Date().toISOString()
    });
    res.writeHead(pronto ? 200 : 503, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(pronto ? {} : { 'Retry-After': '15' })
    });
    res.end(req.method === 'HEAD' ? undefined : payload);
    return;
  }

  if (req.method === 'POST' && req.url === '/internal/queue/tick') {
    const tokenEsperado = process.env.QUEUE_WORKER_TOKEN;
    if (!tokenEsperado) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('QUEUE_WORKER_TOKEN não configurado.');
      return;
    }
    if (!validarTokenWorker(req.headers.authorization, tokenEsperado)) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Não autorizado.');
      return;
    }
    if (!client.isReady()) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '15' });
      res.end('Bot ainda inicializando. Tente novamente.');
      return;
    }
    processarProximaGeracaoDaFila().catch(error => {
      console.error('❌ Falha ao acionar worker por HTTP:', describeError(error));
    });
    res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ accepted: true, message: 'Verificação da fila iniciada.' }));
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('OK');
});

server.listen(PORT, () => {
  console.log(`🌐 Servidor HTTP ativo na porta ${PORT}`);
});

client.login(BOT_TOKEN);