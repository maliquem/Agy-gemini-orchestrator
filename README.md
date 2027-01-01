# AGY Gemini Orchestrator (Carbon Loop)

Ponte MCP oficial (Streamable HTTP + OAuth 2.1 PKCE) para automatizar o loop:

**Carbon (Gemini Web) planeja → Model Router / Hydrogen / Helium / Neon (Antigravity `agy`) executa → Carbon revisa → Executor corrige**

Sem engenharia reversa de cookies, sem dependências externas (Node.js 22+ puro) e integrado diretamente à aba **Carbon Loop** do **AGY Toolkit**.

## Como iniciar localmente

```powershell
# Descobre projetos do Antigravity (~/.gemini/config/projects) e repositórios Git irmãos em workspaces (ex.: C:\src\*) em tempo real
node .\src\cli.mjs serve

# Ou adicionando raízes extras para varredura dinâmica / especificando repos explicitamente:
node .\src\cli.mjs serve --repo-roots "C:\src,D:\Repos"
node .\src\cli.mjs serve --repos "C:\src\MeuProjeto,C:\src\Outro" --executor auto --max-iterations 3
```

Na descoberta dinâmica, novos projetos abertos no Antigravity e novos repositórios `.git` criados dentro das raízes compartilhadas (`repoRoots` em `config.json`, `AGY_ORCHESTRATOR_REPO_ROOTS` ou `--repo-roots`) passam a aparecer automaticamente em `list_repos`/`orchestrator_guide`/`/healthz` sem reiniciar o servidor. Para travar uma lista estática de `allowedRepos` no `config.json`, defina `"dynamicDiscovery": false` (ou passe `--repos` / `AGY_ORCHESTRATOR_REPOS`).

## Fronteira de Pareto + Integração `model-router` (Engenharia & Tradução)

Por padrão (`--executor auto`), cada ciclo classifica dinamicamente `title + plan` usando diretamente o classificador do `agy-toolkit/modules/model-router` (calibrado no **AGY-EVAL-2026** + **CJK-BENCH-12**), ou aceita seleção explícita:

- **Engenharia (5 combinações de Pareto):**
  - **`helium-medium` (`Helium Mid`)**: leituras, buscas, docs, resumos de log, CSS/UI simples, QA visual de screenshots, QA determinístico `agy-vision` e ajustes pequenos (1–2 arquivos).
  - **`hydrogen-high` (`Hydrogen High`)**: executor principal de engenharia — features multi-arquivo, algoritmos/parsers/codecs, correções de bugs, testes, código VWF/ETE, ferramentas CLI/MCP e helpers comuns (checksums, compactação, escrita atômica).
  - **`helium-xhigh` (`Helium XHigh`)**: alta vazão paralela para arquitetura/redesign, `inserir-iso` / tabela de ponteiros, `/watcher` e varreduras mecânicas amplas.
  - **`neon-high` (`Neon High`)**: nível Pareto de primeira classe para engenharia — `/desempenho`, otimização de hot-path/algorítmica, MVCC/WAL/crash-recovery transacional, depuração de causa raiz sutil, 1º retry após `Hydrogen High` e `/analise` fallback.
  - **`neon-xhigh` (`Neon XHigh`)**: teto cirúrgico `XHigh` reservado estritamente para recomp PS1/PS2 (`psxrecomp`/`ps2recomp`/MIPS/SPU2), GPU/shaders (`Vulkan`/SPIR-V/GLSL/HLSL/WGSL), concorrência/segurança de memória (`deadlocks`, `race conditions`, `lock-free`, `use-after-free`, `UB`, `segfaults`), segurança/OAuth/JWT/cripto, `/auditoria` e 2º retry após falha em `Helium XHigh` ou `Neon High`.
- **Tradução Literária (`gametrans` / localização — 3 níveis Gemini de Pareto + opt-in Claude):**
  - **`helium-high` (`Helium High`)**: ~88% do volume geral (Passos 1–2 gerais, NPCs, sidequests, UI, `vwf_shorten_overflows`).
  - **`neon-high` (`Neon High`)**: cenas-chave dramáticas, revisão global cross-scene de vozes, Etapa 3A/3B, Juiz Cego A/B e votos do Passo 4.
  - **`carbon-high` (`Carbon High`)**: Bíblia de Localização, Glossário Vivo da série/jogo, poesia, piadas e trocadilhos homófonos (`opus-high` / `sonnet-high` disponíveis apenas como opt-in em ciclos de tradução, com fallback automático de cota `opus -> sonnet -> neon-high -> helium-high`).

## Gate `/analise` em sessão única (subagente de mesmo modelo e esforço)

Por padrão (`autoAnalise: true`), cada rodada abre **apenas 1 sessão mestre** (`CreateConversation` por rodada = 1). Antes de encerrar, a própria sessão mestre materializa o diff e chama `invoke_subagent` **1 única vez** com `TypeName: "research"`, **`Model: "inherit"`** (exato mesmo modelo e esforço da sessão mestre) e `Role: "Clean Code Reviewer"`, aplicando também a checagem **Craft, SOTA & Optimization Bar** (*"Would the user have to ask to redo this?"* — flagrando atalhos MVP ingênuos, gargalos de hot-path, alocações desnecessárias, degradação silenciosa de qualidade e pior caso não verificado, sem isentar `shortcut:`/`ponytail:` sem limite real de hardware/API), corrigindo todos os achados confirmados **dentro da própria sessão mestre** (passagem única anti-loop) e re-rodando build/testes de forma síncrona — sem abrir sessões extras `[Carbon /analise]` ou `[Carbon /analise-fix]`. Essa trava de 1 subagente ao final vale apenas para a revisão `/analise` do diff final e não restringe os subagentes paralelos (4–8 por onda) de `/traducao` e `/revisar-traducao`. Use `--no-analise`, `AGY_ORCHESTRATOR_AUTO_ANALISE=0` ou `run_analise: false` no `start_cycle` para desativar.

## Prompt Shaper, perfis de QA e Evidence Gate

- **4 perfis de prompt (todos os prompts enviados ao Antigravity em inglês):** `strict_guided` (Helium engenharia), `structured_workhorse` (Hydrogen), `goal_guardrailed` (Neon engenharia, com Blast-Radius Lock) e `literary_l10n` (`helium-high`, `neon-high` em tradução/revisão/`game_l10n`, Claude e Carbon em `/traducao` e `/revisar-traducao` — com Blast-Radius Lock e fan-out paralelo autorizado de 4–8 subagentes por onda via shards disjuntos em `scratch/l10n_shards/` + redução atômica no mestre).
- **Contrato implícito de Qualidade Máxima e Otimização (Anti-MVP — `buildMaxQualityDirectiveBlock`):** injetado automaticamente em prompts de implementação e correção (`buildImplementPrompt` e `buildFixPrompt`), exigindo comparar a abordagem ingênua com a melhor opção SOTA viável dentro do orçamento real de CPU/GPU/memória/latência, vetando atalhos MVP ingênuos (ex.: blend linear com ghosting, polling lento no lugar de eventos, fallbacks que degradam qualidade silenciosamente e hot-paths sem medição) e cobrando metas mensuráveis + verificação de pior caso.
- **Repo Brain incremental (`repo_brain`):** indexa estrutura, alvos, comandos de build/teste e notas persistentes (`pitfall`, `invariant`, `quality_bar`, `command`, `note`). Notas `quality_bar` dividem a prioridade máxima (**rank 2**, junto com `invariant`, acima de `pitfall`/`command`/`note`) e são colhidas automaticamente de lições anti-atalho/qualidade em revisões `changes_requested` e resumos de correção do `/analise` (ou registradas manualmente via ferramenta MCP `repo_brain`).
- **Opções no `start_cycle`:** `verification_profile` (`auto | recomp_gfx | game_l10n | desktop_ui | headless_core`), `visual_targets` (cenas/estados obrigatórios), `immutable_files` (caminhos travados contra edição em todos os perfis) e `enforce_evidence_gate` (padrão live `true`; `AGY_ORCHESTRATOR_AUTO_EVIDENCE_GATE=0` desativa globalmente). Quando ligado e faltar evidência (build/testes após última edição, `agy-vision` em `recomp_gfx`/`game_l10n`, ou inspeção visual PNG em perfis visuais/UI), o orquestrador despacha automaticamente até 1 rodada de correção antes de liberar `awaiting_review`.
- **Comunicação em 2 camadas:** o canal **Orquestrador ↔ Worker** usa 100% inglês técnico de alta precisão (cobrindo arquivos, causas-raiz, `Verification:`, `/analise:` e pendências), enquanto a resposta final **Carbon → Usuária** (no idioma da usuária) é humanizada, bem detalhada e sem jargão técnico pesado — cobrindo explicitamente o que foi feito, o que foi consertado, o que não foi feito/consertado, o que precisa de outra sessão e todos os arquivos mexidos (relatório técnico denso apenas sob demanda explícita).

## Loop autônomo contínuo do Carbon

Para planos ou roadmaps com múltiplas tarefas/fases, o Carbon executa o ciclo **`Planeja → start_cycle → poll_cycle → Verifica → submit_review`** continuamente no mesmo turno até concluir **100% do plano**, sem parar a cada tarefa aprovada para pedir permissão para continuar (só cede o turno quando tudo terminar, se a fila de build ficar bloqueada por outro repositório por ≥3 polls seguidos, ou diante de bloqueio externo real).

Na inicialização, o servidor exibe o endpoint MCP e o **Pairing Code** (`XXXX-XXXX`), que também aparece no monitor do **AGY Toolkit**.

## Conectar ao Gemini Web (quando quiser ativar HTTPS)

1. Exponha a porta `4877` via HTTPS com Tailscale Funnel ou Cloudflare Tunnel, ex.:
   ```powershell
   tailscale funnel 4877
   ```
2. Reinicie o servidor passando `--public-url https://<sua-url>`:
   ```powershell
   node .\src\cli.mjs serve --public-url https://<sua-url>
   ```
3. No Gemini Web (idioma em **English**), adicione o conector MCP `https://<sua-url>/mcp` e aprove o OAuth digitando o **Pairing Code**.
4. No primeiro turno no Carbon, peça: *"Chame `orchestrator_guide` e planeje `<sua tarefa>`"*.

## Visibilidade no Antigravity

- **Sessão ao vivo no Antigravity (`ConversationService`):** quando o servidor é iniciado de dentro do Antigravity (herdando `ANTIGRAVITY_LS_ADDRESS` e `ANTIGRAVITY_CSRF_TOKEN`), cada rodada abre uma conversa real no projeto correspondente (`[Carbon #1] ...`, `[Carbon Fix #2] ...`) para você acompanhar a execução ao vivo. Fora do Antigravity, faz fallback automático para o `agy` CLI (`--backend auto|conversation|cli`).
- **AGY Toolkit → aba `Carbon Loop`:** mostra o estado do servidor, Pairing Code, stepper visual do loop, plano completo do Carbon, revisão/veredito do Carbon, passos ao vivo do Neon/Helium, `git diff` e botões **Pausar / Retomar / Parar**.
- **Markdown local:** cada ciclo é salvo em `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-toolkit\carbon-loop\latest-cycle.md`.
- **MCP local (`stdio`):** `node .\src\cli.mjs stdio` permite ler ciclos/planos do Carbon de qualquer sessão Antigravity.

## Testes

```powershell
npm test
npm run desktop:test
```

## AGY Desktop (`desktop/`)

Aplicativo nativo Windows (Tauri v2 + WebView2) que unifica o **Carbon Loop**, o **Antigravity** e o **AGY Toolkit** em um único workspace 24/7 com anti-throttling.

### Como iniciar ou compilar

```powershell
# Compilar binário release (gera desktop/src-tauri/target/release/agy-desktop.exe)
npm run desktop:build

# Iniciar em modo release
npm run desktop:run
```

Você também pode abrir diretamente `desktop/src-tauri/target/release/agy-desktop.exe` após o build.

### Recursos integrados (AGY 10x)

- **Login Google Persistente & Guardião de RAM Inteligente (`RAM Guard`):** todas as abas Gemini e Antigravity Remoto compartilham um único perfil em `%LOCALAPPDATA%\AGYDesktop\webview2-profile` com `--disable-background-timer-throttling`, hibernação manual e **auto-hibernação configurável** no modal **Host** ou na Paleta de Comandos (`Desligado`, `10 min`, `20 min`, `45 min`) — preservando automaticamente abas em streaming, com decisão pendente ou visíveis na tela dividida.
- **Paleta Global de Comandos (`Ctrl+K`) & Atalhos Cross-WebView:** abra projetos, troque ou acorde abas, divida a tela (`Ctrl+\`), inverta painéis (`Ctrl+Shift+\`), alterne proporções (`50:50` / `65:35`), ajuste o Guardião de RAM ou repare o túnel MCP público mesmo com o foco dentro de qualquer WebView filho.
- **Workspaces de Projetos em 1 Clique:** no menu **Conversas Gemini** ou na Paleta `Ctrl+K`, clique em qualquer repositório descoberto para abrir/acordar a conversa dedicada daquele projeto — ou acione o botão lateral de divisão para abrir **Projeto + AGY Toolkit** lado a lado instantaneamente.
- **Central AGY Fixa com Feed Rico de Ciclos, Mini-Galeria `agy-vision` & `Ver Diff`:** dock redimensionável à esquerda com cartões interativos de decisão, filtro por **Decisões / Ciclos / Sistema**, cartões de ciclo com `diffStatShort`, duração e tokens combinados, miniaturas sob demanda das evidências visuais (`agy-vision` com cache em memória) e modal dedicado **Ver Diff** com visualizador de imagens e diff unificado colorido.
- **Monitoramento e Auto-Reparo do Túnel MCP Público (Tailscale Funnel):** acompanha a saúde do túnel público (`publicUrl` / `tunnelHealthy`), sinaliza instabilidade direto no cabeçalho da Central AGY e no modal **Host**, e oferece reparo em 1 clique (`Reparar túnel`).
- **Modo Tela Dividida Dual-Stage com Presets:** organize duas abas lado a lado (Centro e Direita) com o botão **Dividir** (`Ctrl+\`), troca rápida (**Inverter painéis**, `Ctrl+Shift+\`), presets instantâneos **`50:50`** e **`65:35`**, divisor arrastável e **duplo clique no divisor** para restaurar a proporção padrão (`54%`).
- **Antigravity Hub em 3 Camadas com Sessões Reais:** conecta-se às sessões existentes do usuário em `~/.gemini/antigravity` via proxy autenticado do daemon/LS ao vivo (com fallback standalone `agy --hub --app_data_dir=antigravity`), mantendo histórico e trajetórias reais sem sobrescrever o bridge local.
- **Host Nativo ao Vivo do AGY Toolkit (`127.0.0.1:4878`):** serve o painel web do **AGY Toolkit** diretamente em loopback com RPC `monitor_snapshot` protegido por CSRF por boot e telemetria real da máquina, fila e Carbon Loop (sem dados demonstrativos).
- **Menu Consolidado de Conversas Gemini & Abas Arrastáveis:** botão único de conversas Gemini na barra superior com auto-nomeação pelo DOM, renomeação personalizada com restauração imediata, associação por repositório e reordenação por arrastar e soltar nas abas e na lista de conversas.
- **Instalador Inteligente de Plugins de Terceiros:** o modal **Plugins** instala, atualiza e remove repositórios GitHub ou pastas locais em `~/.gemini/config/plugins/`, roteando automaticamente hooks, MCP, skills, cápsula superior e painéis web.
- **Cápsula Usage Monitor na Barra Superior:** exibe `tokens/s`, cota `5h` e cota `Semanal` em tempo real com alertas automáticos de cota e acesso em 1 clique ao painel web (ou instalação em 1 clique quando ausente).
- **Google Drive (OAuth 2.0 PKCE em 1 clique) & Monitoramento Nativo do Google Colab:** botão **Drive** na barra superior abre o modal unificado **Google Drive e Colab** (autenticação OAuth 2.0 PKCE direta via API v3 sem depender de Google Drive for Desktop ou `rclone`, com fallback opcional para pasta local/`rclone`), navegador de arquivos com abertura em 1 clique de notebooks `.ipynb` em aba nativa **Colab** (ou lado a lado na direita), envio/download confinados ao repositório, gerenciamento de lotes Colab vigiados (`Lotes Colab`) e barra de progresso ao vivo (`#drv-slot`) na Central AGY. Abas **Colab** compartilham o login persistente do WebView2 e ficam protegidas contra auto-hibernação em segundo plano.
- **Modo Multi-PC Remoto:** no modal **Host**, alterne entre **Local 24/7** e **PC Remoto** apontando para a URL do servidor remoto (requer `"allowRemoteBridge": true` no servidor e autenticação via cabeçalho `X-Agy-Bridge-Token`).

## Google Drive & Google Colab (OAuth 2.0 PKCE, CLI e MCP)

O orquestrador integra transferência de pacotes pesados (texturas, lotes de upscale/OCR, `.zip`/`.7z`) e acompanhamento de notebooks GPU/TPU diretamente com a **Google Drive API v3** usando **OAuth 2.0 PKCE local** (sem precisar instalar DriveFS ou `rclone`; pasta local do Drive e `rclone` continuam suportados como fallback).

### 1. Autenticação rápida (1 clique)

- **Pelo AGY Desktop:** clique em **Drive** na barra superior (ou `Ctrl+K` → **Google Drive e lotes Colab**), abra **Configurar**, cole o JSON OAuth Desktop do Google Cloud (ou Client ID) e clique em **Conectar Google (OAuth)**.
- **Pela CLI:**
  ```powershell
  # Configurar credencial OAuth Desktop e abrir login no navegador
  node .\src\cli.mjs drive auth --client-json .\client_secret.json --folder AGY-Colab

  # Verificar status, conta conectada e uso de armazenamento
  node .\src\cli.mjs drive status
  ```

### 2. Comandos CLI (`cli.mjs drive`)

```powershell
# Listar pasta ou buscar arquivos (notebooks .ipynb já trazem colabUrl)
node .\src\cli.mjs drive list --path AGY-Colab --query upscale

# Enviar arquivo do repositório para o Drive (com validação de confinamento e bloqueio de segredos)
node .\src\cli.mjs drive upload --repo MeuJogo --src work/pack_in.zip --dest AGY-Colab/MeuJogo/pack_in.zip

# Baixar do Drive para o repositório (verificação MD5 em streaming + rename atômico)
node .\src\cli.mjs drive download --repo MeuJogo --path AGY-Colab/MeuJogo/pack_out.zip --dest work/drive/pack_out.zip

# Registrar vigia automático de saída do Google Colab (baixa assim que o notebook gerar versão nova)
node .\src\cli.mjs drive watch --repo MeuJogo --path AGY-Colab/MeuJogo/pack_out.zip --dest work/colab/pack_out.zip --notebook https://colab.research.google.com/drive/<ID>

# Listar ou cancelar lotes vigiados
node .\src\cli.mjs drive jobs
node .\src\cli.mjs drive cancel --job-id <JOB_ID>
```

### 3. Ferramentas MCP para Carbon e sessões Worker

Sessões conectadas ao servidor HTTP (`serve`) têm acesso completo; no modo `stdio`, as ferramentas de leitura (`drive_status`, `drive_list`) funcionam por padrão e as operações de escrita (`drive_upload`, `drive_download`, `colab_watch_job`) exigem iniciar com `node .\src\cli.mjs stdio --allow-drive`:

- `drive_status`: estado da conexão, backend ativo (`api`, `local_fs`, `rclone`), armazenamento, transferências em curso e lotes vigiados.
- `drive_list`: lista pastas e arquivos no Drive, anotando notebooks `.ipynb` / Colab com `isNotebook: true` e `colabUrl`.
- `drive_upload`: envia arquivos do repositório permitido para o Drive com progresso em tempo real no AGY Desktop (`#drv-slot`).
- `drive_download`: baixa arquivos por `file_id` ou `drive_path` com verificação MD5 em streaming e escrita atômica.
- `colab_watch_job`: cria (`action="watch"`), lista (`"list"`) ou cancela (`"cancel"`) lotes vigiados que baixam automaticamente a saída do Colab assim que concluída.

## AGY Carbon Bridge (Extensão Chrome + Esteira Contínua)

Extensão MV3 para conectar o Carbon no Gemini Web diretamente ao companion local do Orchestrator (`http://127.0.0.1:4877`).

1. **Reinicie o servidor local uma vez** para ativar os endpoints `/bridge/*` na porta `4877` (use `restart` para parar uma instância antiga com segurança, ou `--force` se houver ciclos em execução):
   ```powershell
   node .\src\cli.mjs restart
   ```
2. **Carregue a extensão no Chrome:** abra `chrome://extensions`, ative o **Modo do desenvolvedor**, clique em **Carregar sem compactação** e selecione a pasta `c:\src\Agy-gemini-orchestrator\extension`.
3. **Abas do Gemini já abertas:** ao instalar ou reiniciar, a extensão anexa `logic.js` e `content.js` automaticamente e marca as abas `https://gemini.google.com/*` como `autoDiscardable: false` para não dormirem durante longas rodadas.

### Controles principais

- **Modo Contínuo:** quando o Carbon conclui uma fase e pergunta se pode avançar, dispara a esteira configurada e envia automaticamente o prompt para iniciar a próxima fase até o plano atingir 100% (`ALL_PHASES_COMPLETE`).
- **Auto-Reconectar:** detecta quedas de stream/banners de erro no Gemini Web ou ciclos parados em `awaiting_review` e envia um prompt de retomada com backoff exponencial e circuit breaker.
- **Commit / Merge / Push:** executa o pipeline Git no repositório vinculado (respeitando o **Test Gate** e impedindo commit de arquivos secretos como `.env` ou `credentials.json`).
- **Drive Backup:** copia de forma incremental para o Google Drive arquivos e pastas ignorados pelo Git (texturas, patches `.xdelta`/`.bps`, dumps e pacotes `.zip`/`.7z`/`.pak`).
- **Copiar Diagnóstico para Carbon:** gera um relatório Markdown + JSON com os códigos de saúde (`OK_HEALTHY`, `ERR_*`), auditoria dos seletores do Gemini e logs recentes para colar direto no chat.
