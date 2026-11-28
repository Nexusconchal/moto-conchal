# MotoJa Conchal Backend

Backend para rodar no Render quando o MotoJa Conchal sair do teste e precisar de automacao real.

## O que ele resolve

- Expira corrida pendente depois de 10 minutos, mesmo se o app estiver fechado.
- Ao aceitar, manda pelo WhatsApp da MotoJa o motoboy e o link de pagamento ao cliente.
- Reabre corrida aceita quando o motoboy nao aperta Avisar cliente em 6 minutos (`ACCEPTED_NOTICE_MINUTES`) e guarda em `reaberturas` quem aceitou, para o painel do dono.
- Guarda autorizacao Mercado Pago dos motoboys via OAuth.
- Cria link de pagamento Mercado Pago com split: 70% motoboy e 30% app.
- Recebe webhook do Mercado Pago e marca pagamento confirmado na corrida.
- Envia notificacao push para os motoboys cadastrados quando chegar corrida nova.
- Envia aviso no grupo do Telegram dos motoboys quando chegar corrida nova.
- Bloqueia valor adulterado pelo navegador: o backend confere o valor com a tabela.
- Bloqueia finalizar corrida sem cliente avisado e sem pagamento aprovado.
- Limita excesso de chamadas na API para reduzir abuso simples.

## Modelo Mercado Pago

O Mercado Pago trabalha o split de marketplace com o `access_token` do vendedor/motoboy e cobra a comissao do app usando `marketplace_fee`.

Exemplo:

- Corrida: R$ 10,00
- Motoboy recebe 70% da corrida: R$ 7,00, descontadas as taxas do Mercado Pago conforme regra deles.
- Dono/app recebe 30% de comissao: R$ 3,00.
- No Checkout Pro isso vai como `marketplace_fee: 3`.

Nao inverter essa regra: **70% e sempre do motoboy; 30% e sempre do dono/app**.

Antes de usar em producao, cada motoboy precisa autorizar a propria conta Mercado Pago pelo botao autenticado dentro do painel do motoboy. A rota antiga com CPF na URL foi desativada por seguranca.

## Variaveis no Render

Copie `.env.example` e cadastre as variaveis no painel do Render.

Obrigatorias:

- `FIREBASE_SERVICE_ACCOUNT_JSON`
- `MP_CLIENT_ID`
- `MP_CLIENT_SECRET`
- `MP_REDIRECT_URI`
- `MP_OWNER_ACCESS_TOKEN`
- `ADMIN_API_KEY`
- `OWNER_PASSWORD` com a senha do painel do dono
- `DRIVER_PASSWORD` com uma senha forte e exclusiva dos motoboys. O fallback legado `moto123` so existe quando essa variavel nao foi configurada; ao defini-la no Render, o fallback e desativado.
- `DATA_ENCRYPTION_KEY` com uma chave longa e aleatoria, separada das senhas, para proteger tokens de integracao
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_CHAT_ID`
- `TELEGRAM_CHAT_ID_AGUAI` opcional, para avisar as corridas de Aguaí em um grupo separado
- `TELEGRAM_CHAT_ID_ENGENHEIRO_COELHO` opcional, para avisar as corridas de Engenheiro Coelho em um grupo separado
- `TELEGRAM_CHAT_ID_ARARAS` opcional, para avisar as corridas e entregas de Araras no grupo do Telegram de Araras
- `WHATSAPP_INVITE_ARARAS` opcional, troca o convite do grupo de WhatsApp dos motoboys de Araras (o que vem depois de chat.whatsapp.com/); sem ela vale o grupo atual
- `ALLOWED_ORIGINS` com os dominios autorizados, separados por virgula. Padrao: GitHub Pages do app e Render.

## Endpoints principais

```http
GET /health
POST /api/drivers/:cpf/mercadopago/oauth-link
POST /api/drivers/:cpf/mercadopago/status
GET /api/mercadopago/oauth/callback
POST /api/drivers/:cpf/push-token
POST /api/drivers/:cpf/cities/status
POST /api/drivers/:cpf/cities
POST /api/rides
POST /api/rides/:rideId/accept
POST /api/rides/:rideId/notify-client
POST /api/rides/:rideId/cancel
POST /api/rides/:rideId/finish
POST /api/rides/:rideId/payment/preference
GET /api/companies/me/active-deliveries
POST /api/deliveries/:deliveryId/pickup
POST /api/deliveries/:deliveryId/location
GET /api/companies/me/message-integration
POST /api/companies/me/message-integration
POST /api/companies/me/message-order/test
POST /api/integrations/message-orders/:companyId
POST /api/mercadopago/webhook
POST /api/jobs/cleanup
```

## Rastreamento de entregas empresariais

O rastreamento usa uma sala Socket.IO autenticada para cada empresa. O motoboy somente pode enviar GPS depois de confirmar a retirada e se o CPF, CNH, telefone e entrega forem dele. Corridas de passageiro continuam em `corridas` e nao usam essas rotas.

## Pedidos recebidos por mensagem

O painel da empresa gera uma URL e uma chave de webhook. A integracao autorizada deve enviar o texto em `text` e o cabecalho `x-motoja-webhook-secret`. O backend reconhece endereco, itens e total, calcula a taxa configurada pela empresa, impede mensagens duplicadas e envia o resumo ao grupo pela Evolution API. Configure `EVOLUTION_API_URL`, `EVOLUTION_API_KEY` e `EVOLUTION_INSTANCE` no Render.

## Captura de pedidos Anota AI e BeeFood

O painel da empresa tem configuracoes separadas por plataforma e uma fila de revisao. O valor dos produtos, a comissao da loja e o valor da entrega Nexus sao armazenados separadamente. Um pedido so chama motoboy automaticamente quando nome, WhatsApp, endereco, mapa, tipo de entrega e saldo estiverem validos.

- Anota AI usa uma instancia Evolution por empresa. Configure `EVOLUTION_API_URL`, `EVOLUTION_API_KEY` e `BACKEND_BASE_URL` no Render para gerar o QR Code e registrar o webhook.
- BeeFood por navegador usa `integrations/beefood-chrome-extension`.
- BeeFood por impressao usa `integrations/nexus-captura-windows`; a loja instala o programa e configura uma pasta de cupons.
- Extensao e programa usam o cabecalho `x-nexus-capture-key`. A chave aparece uma unica vez ao ser criada ou renovada no painel.
- iFood aparece como futuro e permanece bloqueado ate existir um meio de captura autorizado e confiavel.

Para chamar endpoints de dono/manual, envie:

```http
x-admin-key: sua_senha_admin
```

## Aviso importante

Esse backend ja deixa o caminho profissional pronto, mas o site atual ainda usa Firebase direto no frontend. Quando for ativar de verdade, o proximo passo e trocar as acoes criticas do frontend para chamar este backend.

## Notificacao para motoboys

Para notificar igual app, use Firebase Cloud Messaging:

1. Criar a chave Web Push/VAPID no Firebase.
2. Colocar o `firebase-messaging-sw.js` na raiz do site.
3. No painel do motoboy, pedir permissao de notificacao.
4. Enviar o token para `POST /api/drivers/:cpf/push-token`.
5. Quando `POST /api/rides` criar corrida nova, o backend chama FCM somente para os motoboys ativos.
