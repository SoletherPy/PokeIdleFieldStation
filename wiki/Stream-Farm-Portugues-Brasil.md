# Farm de lives

![Visualização completa do Farm de Lives](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-stream-farm.png)

O Stream Farm acompanha canais oficiais do PokeIdle na Twitch e Kick e usa pontos de canal para bônus XP, Captura e Shiny.

## Modo Lite

Lite é o modo padrão. Um worker leve verifica canais, envia heartbeat e registra pontos. Apenas abre uma página temporária para baús ou resgates.

## Modo Browser

Browser mantém um player completo oculto por canal e pode usar 180–380 MB por player. É útil para login manual ou recuperação.

## Recuperação de sobreposições e bloqueios

- **Sobreposições seguras na página**: banners de cookies, avisos de conteúdo adulto ou faixa etária e modais de boas-vindas ou introdução são dispensados automaticamente sem interromper o resgate de pontos de canal nem a coleta de baús de bônus.
- **Bloqueios não recuperáveis**: desafios de segurança (como CAPTCHA ou Cloudflare Turnstile), verificação em duas etapas e telas de login não são dispensados automaticamente. O Field Station exibe o alerta no status e no registro de atividade do **Farm de Lives**, envia uma notificação na área de trabalho quando ativada e aplica espera exponencial entre tentativas (de 5 minutos até 1 hora). Use **Mostrar live** para concluir a verificação manualmente; depois de resolvida, o alerta é limpo automaticamente.

## Configuração

Escolha prioridade XP, Captura ou Shiny; manter ativo ou acumular horas; reservar pontos; limitar canais; configurar o limite Lite e resgatar manualmente.

> Twitch e Kick podem detectar ou restringir esta automação.
