
const { REST, Routes, SlashCommandBuilder } = require('discord.js');
require('dotenv').config();

const commands = [
  new SlashCommandBuilder()
    .setName('presenca')
    .setDescription('Registrar presença'),

  new SlashCommandBuilder()
    .setName('chamada')
    .setDescription('Abrir o sistema atual de chamada'),

  new SlashCommandBuilder()
    .setName('iniciar_tcc')
    .setDescription('Iniciar um novo projeto de TCC'),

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
    .setDescription('Gerar um rascunho acadêmico com inteligência artificial')
    .addStringOption(option =>
      option
        .setName('tema')
        .setDescription('Tema do seu TCC')
        .setRequired(true)
    )
    .addStringOption(option =>
      option
        .setName('objetivo')
        .setDescription('Objetivo principal do trabalho')
        .setRequired(false)
    )
].map(cmd => cmd.toJSON());

const rest = new REST({ version: '10' }).setToken(
  process.env.TOKEN || process.env.DISCORD_TOKEN
);

(async () => {
  try {
    console.log('Registrando comandos...');

    if (process.env.GUILD_ID) {
      await rest.put(
        Routes.applicationGuildCommands(
          process.env.CLIENT_ID,
          process.env.GUILD_ID
        ),
        { body: commands }
      );

      console.log('Comandos registrados no servidor!');
    } else {
      await rest.put(
        Routes.applicationCommands(process.env.CLIENT_ID),
        { body: commands }
      );

      console.log('Comandos globais registrados!');
    }
  } catch (err) {
    console.error('Erro ao registrar comandos:', err);
  }
})();
