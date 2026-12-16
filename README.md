# AGY Gemini Orchestrator (Carbon Loop)

Ponte MCP oficial (Streamable HTTP + OAuth 2.1 PKCE) para automatizar o loop:

**Carbon (Gemini Web) planeja → Neon/Hydrogen (Antigravity `agy`) executa → Carbon revisa → Neon/Hydrogen corrige**

Sem engenharia reversa de cookies, sem dependências externas (Node.js 22+ puro) e integrado diretamente à aba **Carbon Loop** do **AGY Toolkit**.

## Como iniciar localmente

```powershell
# Descobre seus projetos do Antigravity automaticamente (~/.gemini/config/projects)
node .\src\cli.mjs serve

# Ou especificando repos explicitamente:
node .\src\cli.mjs serve --repos "C:\src\MeuProjeto,C:\src\Outro" --executor neon-high --max-iterations 3
```

## Fronteira de Pareto (3 combinações de modelos)

O Carbon escolhe estritamente entre as **3 combinações de Pareto** (aliases antigos são normalizados automaticamente):

- **`hydrogen-medium` (`Hydrogen Mid`)**: leituras, buscas, docs, CSS/UI simples e ajustes pequenos (1–2 arquivos). Supera `Neon Low` e `Hydrogen Low`.
- **`hydrogen-high` (`Hydrogen High`)**: features multi-arquivo, parsers/algoritmos, testes, scripts/CLI e refactors médios (mais rápido, barato e preciso que `Neon Mid`).
- **`neon-high` (`Neon High`)**: sistemas críticos (PS1/PS2 recomp, Vulkan/GS/SPU2, C++/Rust concorrente, segurança/OAuth, bugs difíceis de causa raiz e revisões `/analise`).

## Gate automático `/analise` pós-sessão

Por padrão (`autoAnalise: true`), após cada rodada concluída com alterações na worktree — e **antes** da avaliação do Carbon — o orquestrador executa automaticamente uma sessão limpa e somente-leitura da skill `/analise` em **`neon-high`**. Se houver achados, dispara **1 única passagem anti-loop** (`/analise-fix`) para corrigi-los e atualiza o diff entregue ao Carbon. Use `--no-analise`, `AGY_ORCHESTRATOR_AUTO_ANALISE=0` ou `run_analise: false` no `start_cycle` para desativar.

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
- **AGY Toolkit → aba `Carbon Loop`:** mostra o estado do servidor, Pairing Code, stepper visual do loop, plano completo do Carbon, revisão/veredito do Carbon, passos ao vivo do Neon/Hydrogen, `git diff` e botões **Pausar / Retomar / Parar**.
- **Markdown local:** cada ciclo é salvo em `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-toolkit\carbon-loop\latest-cycle.md`.
- **MCP local (`stdio`):** `node .\src\cli.mjs stdio` permite ler ciclos/planos do Carbon de qualquer sessão Antigravity.

## Testes

```powershell
npm test
```
