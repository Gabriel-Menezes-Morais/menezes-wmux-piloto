# wmux → MCP Events

Protótipo em Node.js para converter estados de agentes no wmux em eventos MCP com payload mínimo. A ponte do console remoto observa `finished`, `blocked` e `unblocked` em workspaces atuais e futuros; o serviço MCP publica `wmux.alert` para assinaturas com filtro por projeto. O repositório também contém hooks opcionais de Claude Code e Codex, fila local com deduplicação e retry, e testes com um receptor simulado.

## Executar localmente

Requer Node.js 24 ou superior. O projeto não instala dependências.

```powershell
npm test
node bin/pilot.mjs mcp-events serve
```

O serviço MCP escuta apenas em `127.0.0.1:47815`. Sem configuração adicional, o transporte da fila de hooks é `dry-run`. Copie `pilot.config.example.json` para `pilot.config.json` se quiser ajustar o projeto ou a porta local. O diretório `data/` é criado em tempo de execução e não deve ser versionado.

Para usar a ponte do console remoto, pareie este processo com uma instância local do wmux usando `node bin/pilot.mjs remote-console pair <arquivo-com-link>`. Depois rode `node bin/pilot.mjs remote-console run`. O link e a credencial de pareamento são privados; mantenha-os fora do repositório. A ponte lê avisos do console e descarta rótulos e texto dos agentes.

`activation/claude-settings.json` é um modelo: substitua `__PILOT_EMIT__` pelo caminho absoluto de `bin/emit.mjs` antes de usá-lo com Claude Code. Para hooks por projeto do Codex, `node bin/pilot.mjs codex-hooks install <projeto>` preenche esse caminho automaticamente a partir de `activation/codex-hooks.json`.

## Limites

- A ponte cobre os estados que o console remoto do wmux publica: término, bloqueio e desbloqueio. Ela não recebe `wmux notify`, sequências OSC ou fim de comando do shell.
- O wmux 2.61 não acompanha o ciclo do Codex por padrão. `bin/codex-wmux-state.mjs` traduz eventos dos hooks do Codex para `wmux report-agent`; a instalação e a confiança desses hooks são responsabilidade de quem opera a máquina.
- A conexão com um Dot exige um túnel MCP e uma assinatura de evento no ChatGPT. Este repositório não inclui credenciais, configuração de túnel, pareamentos, logs ou dados de sessões.
- Uma assinatura MCP expira e precisa ser renovada para continuar recebendo eventos.

Os testes exercitam o protocolo MCP, segurança do callback, deduplicação, retry e a ponte contra simuladores locais. Uma instalação real requer configurar os serviços e verificar a entrega no ambiente de destino.
