# Farmeo de directos

![Vista completa de Farmeo de Directos](https://raw.githubusercontent.com/SoletherPy/PokeIdleFieldStation/main/docs/images/full-stream-farm-es.png)

Stream Farm sigue canales oficiales de PokeIdle en Twitch y Kick y utiliza puntos de canal para bonos XP, Captura y Shiny.

## Modo Lite

Vincula la plataforma en PokeIdle y actívala en la cuenta correspondiente. Lite utiliza un proceso ligero por cuenta y plataforma. Las preferencias de Browser pasan a Lite y se conservan los accesos, límites, reservas y prioridades. Para cofres y canjes se abre como máximo una página temporal por cuenta a la vez.

## Estado y recuperación

Abre **Canales y recompensas** para ver puntos por hora, saldo y límites. El límite inicial es de dos canales por cuenta y plataforma y 12 en total. Para una verificación, elige **Iniciar sesión** y vuelve a Stream Farm. Tras fallos repetidos o 25 minutos sin ganar puntos en canales en directo, elige **Reintentar**. Los canjes pendientes y los tiempos de espera siguen vigentes.

## Recuperación de avisos y bloqueos

- **Superposiciones seguras en la página**: los banners de cookies, los avisos de contenido para adultos o edad y las ventanas de bienvenida o introducción se cierran automáticamente sin interrumpir el canje de puntos ni el cobro de cofres de bonificación.
- **Bloqueos no recuperables**: los desafíos de seguridad (como CAPTCHA o Cloudflare Turnstile), la verificación en dos pasos y las pantallas de inicio de sesión no se cierran automáticamente. Field Station los muestra en el estado y registro de actividad de **Farmeo de Directos**, envía una notificación de escritorio cuando está activada y aplica espera progresiva entre reintentos (de 5 minutos hasta 1 hora). Usa **Iniciar sesión** para resolver la verificación manualmente; una vez completada, el aviso desaparece automáticamente.

## Configuración

Puedes elegir prioridad XP, Captura o Shiny; mantener activo o acumular horas; reservar puntos; limitar canales; configurar el límite Lite y canjear manualmente.

> Twitch y Kick pueden detectar o restringir esta automatización.
