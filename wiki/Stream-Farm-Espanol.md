# Farmeo de directos

![Vista completa de Farmeo de Directos](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-stream-farm.png)

Stream Farm sigue canales oficiales de PokeIdle en Twitch y Kick y utiliza puntos de canal para bonos XP, Captura y Shiny.

## Modo Lite

Lite es el modo predeterminado. Un worker ligero verifica canales, envía heartbeat y registra puntos. Solo abre una página temporal para cofres o canjes.

## Modo Browser

Browser mantiene un reproductor completo oculto por canal y puede usar 180–380 MB por reproductor. Se recomienda para inicio de sesión manual o recuperación.

## Recuperación de avisos y bloqueos

- **Superposiciones seguras en la página**: los banners de cookies, los avisos de contenido para adultos o edad y las ventanas de bienvenida o introducción se cierran automáticamente sin interrumpir el canje de puntos ni el cobro de cofres de bonificación.
- **Bloqueos no recuperables**: los desafíos de seguridad (como CAPTCHA o Cloudflare Turnstile), la verificación en dos pasos y las pantallas de inicio de sesión no se cierran automáticamente. Field Station los muestra en el estado y registro de actividad de **Farmeo de Directos**, envía una notificación de escritorio cuando está activada y aplica espera progresiva entre reintentos (de 5 minutos hasta 1 hora). Usa **Mostrar directo** para resolver la verificación manualmente; una vez completada, el aviso desaparece automáticamente.

## Configuración

Puedes elegir prioridad XP, Captura o Shiny; mantener activo o acumular horas; reservar puntos; limitar canales; configurar el límite Lite y canjear manualmente.

> Twitch y Kick pueden detectar o restringir esta automatización.
