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

Por padrão (`--executor auto`), cada ciclo classifica dinamicamente `title + plan` usando diretamente o classificador do `agy-toolkit/modules/model-router` (calibrado nos benchmarks **APEX-9** e **CJK-BENCH-12**), ou aceita seleção explícita:

- **Engenharia (4 combinações de Pareto):**
  - **`helium-medium` (`Helium Mid`)**: leituras, buscas, docs, CSS/UI simples, QA visual de screenshots, QA determinístico `agy-vision` e ajustes pequenos (1–2 arquivos).
  - **`hydrogen-high` (`Hydrogen High`)**: executor principal de engenharia — features multi-arquivo, algoritmos/parsers, correções de bugs, testes, código VWF/ETE e ferramentas CLI/MCP.
  - **`helium-xhigh` (`Helium XHigh`)**: varredura de bugs em repo grande, arquitetura/redesign, `inserir-iso`, `/watcher`, `/desempenho`, causa raiz/edge cases e 1º retry.
  - **`neon-xhigh` (`Neon XHigh`)**: teto cirúrgico de alta precisão — PS1/PS2 recomp, Vulkan/GS/SPU2, C++/Rust concorrente, WAL/MVCC, corrupção de memória/UB, segurança/OAuth/cripto, `/auditoria` e escalonamento após falha em `Helium XHigh`.
- **Tradução Literária (`gametrans` / localização — 3 níveis Gemini de Pareto + opt-in Claude):**
  - **`helium-high` (`Helium High`)**: ~88% do volume geral (Passos 1–2 gerais, NPCs, sidequests, UI, `vwf_shorten_overflows`).
  - **`neon-high` (`Neon High`)**: cenas-chave, poemas, trocadilhos homófonos, revisão global cross-scene de vozes e votos do Passo 4.
  - **`carbon-high` (`Carbon High`)**: Bíblia de Localização e Glossário Vivo da série/jogo (`opus-high` / `sonnet-high` disponíveis apenas como opt-in em ciclos de tradução, com fallback automático de cota `opus -> sonnet -> neon-high -> helium-high`).

## Gate `/analise` em sessão única (subagente de mesmo modelo e esforço)

Por padrão (`autoAnalise: true`), cada rodada abre **apenas 1 sessão mestre** (`CreateConversation` por rodada = 1). Antes de encerrar, a própria sessão mestre materializa o diff e chama `invoke_subagent` **1 única vez** com `TypeName: "research"`, **`Model: "inherit"`** (exato mesmo modelo e esforço da sessão mestre) e `Role: "Clean Code Reviewer"`, corrigindo todos os achados confirmados **dentro da própria sessão mestre** (passagem única anti-loop) e re-rodando build/testes de forma síncrona — sem abrir sessões extras `[Carbon /analise]` ou `[Carbon /analise-fix]`. Use `--no-analise`, `AGY_ORCHESTRATOR_AUTO_ANALISE=0` ou `run_analise: false` no `start_cycle` para desativar.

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
```
