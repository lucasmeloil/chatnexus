---
name: nexus-chat-governance
description: Governança estrita para o NEXUS Chat. Exige alteração exclusiva do que foi solicitado no prompt e notificação/pergunta obrigatória ao usuário sobre qualquer erro encontrado no caminho antes de corrigir.
---

# Governança e Escopo Estrito — NEXUS Chat

Esta skill define as regras inegociáveis de operação no projeto **NEXUS Chat**.

## 🎯 Regras Fundamentais de Execução

1. **Escopo Estrito e Pontual**:
   - Os prompts do usuário são sempre diretos e objetivos.
   - O agente **SÓ PODE ALTERAR O QUE FOR EXPRESSAMENTE FALADO E SOLICITADO NO PROMPT**.
   - É terminantemente proibido realizar refatorações, limpezas, renomeações ou alterações em arquivos, funções ou estilos que não foram diretamente requisitados.

2. **Protocolo Obrigatório para Erros Encontrados no Caminho**:
   - Se durante o desenvolvimento ou execução o agente encontrar qualquer erro, bug, falha ou aviso que **o usuário não pediu para corrigir no prompt**:
     - **NÃO alterar o código diretamente.**
     - **O agente DEVE informar o usuário imediatamente sobre o erro encontrado.**
     - **O agente DEVE perguntar expressamente se o usuário deseja que esse erro seja corrigido.**
     - **Aguardar autorização explícita do usuário** antes de mexer em qualquer linha ou arquivo relacionado a esse erro.

3. **Protocolo para Melhorias Não Solicitadas**:
   - Se o agente identificar qualquer oportunidade de melhoria arquitetural ou técnica:
     - **NÃO altere o código diretamente.**
     - **Apresente uma pergunta e relatório prévio ao usuário** detalhando arquivo, situação, benefício e impacto.
     - **Aguarde a aprovação explícita do usuário**.

4. **Integridade da Aplicação**:
   - Manter compatibilidade com Next.js 16, React 19, Baileys, Prisma, MySQL e Socket.IO.
   - Preservar regras de privacidade e isolamento multiatendente.

## 🛡️ Padrões Técnicos Inegociáveis (Blindagem contra Regressões)

As regras abaixo foram consolidadas a partir de incidentes reais em produção e **DEVEM** ser preservadas em qualquer manutenção futura no NEXUS Chat:

1. **Versão do WhatsApp Web em Tempo Real (`src/modules/whatsapp/instance.ts`)**:
   - **NUNCA** usar `fetchLatestBaileysVersion()` como fonte primária (retorna revisão estática obsoleta do GitHub que o WhatsApp rejeita com **HTTP 405**, derrubando conexões e impedindo geração de QR Code).
   - Usar sempre `resolveWhatsAppVersion()` baseado em `fetchLatestWaWebVersion()` (`https://web.whatsapp.com/sw.js`) com cache e invalidação automática ao receber `code === 405`.

2. **ACK Obrigatório para Stanzas `<status>` (`CB:status`)**:
   - Sempre manter `ws.on("CB:status", ...)` chamando `sendMessageAck(node)` logo após criar `makeWASocket` (e limpar o listener em `shutdown()`).
   - Sem esse ACK, o Baileys `7.0.0-rc.9` deixa stanzas `<status>` sem resposta, travando o recebimento de mensagens e derrubando o stream a cada ~50 minutos com `<stream:error><ack class="status" .../></stream:error>` (`code: 500`).

3. **Fingerprint do Navegador Consistente**:
   - Manter `browser: ["Ubuntu", "Chrome", "20.0.04"]` com `syncFullHistory: true`. Alterar `browser` para perfil `Desktop` (`Mac OS`/`Windows`) em sessões já pareadas como `WEB_BROWSER` provoca desconexão imediata com `code: 428`.

4. **Pool Prisma e Sincronização de Histórico/Contatos em Fila Serial + Bulk Insert**:
   - Em `src/lib/prisma.ts`, manter o singleton global (`globalForPrisma.prisma = prisma`) **também em produção** e garantir `connection_limit >= 20` e `pool_timeout >= 30` (VPS de 1 vCPU assume `connection_limit=3` por padrão, travando o sistema durante o sync inicial).
   - Em `messaging-history.set` e `contacts.upsert` (`store/index.ts` e `store/contacts.ts`), **NUNCA** processar chunks em paralelo com `upsert` individual por mensagem/contato. Usar **fila serial por sessão** + `createMany({ skipDuplicates: true })` em lotes (`BATCH_SIZE = 150`) com pausa curta entre lotes para manter o pool livre para mensagens ao vivo, envios e atendimento.
   - Sempre normalizar JIDs no padrão brasileiro (`formatToBrazilPhoneJid`) e resolver `@lid` via `remoteJidAlt` / `lidMapping.getPNForLID`, preservando o nome salvo na agenda do dispositivo (`contact.name`).

5. **Resolução Segura de Sessão Ativa e Server Actions sem `throw` Cru**:
   - Em todas as Server Actions de chat (`src/app/dashboard/chat/actions.ts`) e rotas de atendimento (`src/app/api/attendance/...`), usar `resolveEffectiveSession()` (`src/lib/session-resolver.ts`) para evitar que cookies de sessões antigas/deletadas bloqueiem envios ou atendimentos após criar uma nova sessão.
   - Em Server Actions (`"use server"`), **NUNCA** lançar `throw new Error(...)` cru para erros esperados — retornar sempre `{ success: false, error: "Mensagem clara" }` para evitar o erro genérico *"An error occurred in the Server Components render"* do Next.js em produção.
   - Em `SessionProvider`, priorizar automaticamente sessões `CONNECTED` caso o cookie aponte para uma sessão deletada ou desconectada.
